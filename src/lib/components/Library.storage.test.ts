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
import type * as ReaderSessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import { issue51VolumeDetail } from '../kavita/fixtures/issue-51-volume-detail';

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
  const backListeners = new Set<() => void>();
  const openedBookUrls: string[] = [];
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
  let httpHandler: (options: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    data?: unknown;
  }) => Promise<{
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
    backListeners,
    openedBookUrls,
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
      backListeners.clear();
      openedBookUrls.length = 0;
      networkConnected = true;
      readdirError = null;
      rmdirError = null;
      deleteFileError = null;
      statErrorForPath = null;
      readFileErrorForPath = null;
      markDownloadedHook = null;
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
        (options: {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          data?: unknown;
        }) => harness.httpHandler(options),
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
    addListener: vi.fn(
      async (event: string, listener: ((state: { isActive: boolean }) => void) | (() => void)) => {
        if (event === 'appStateChange') {
          const stateListener = listener as (state: { isActive: boolean }) => void;
          harness.appStateListeners.add(stateListener);
          return {
            remove: async () => {
              harness.appStateListeners.delete(stateListener);
            },
          };
        }
        if (event === 'backButton') {
          const backListener = listener as () => void;
          harness.backListeners.add(backListener);
          return {
            remove: async () => {
              harness.backListeners.delete(backListener);
            },
          };
        }
        return { remove: async () => {} };
      },
    ),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(),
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
    writeFile: vi.fn(async ({ path, data }: { path: string; data: string }) => {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      harness.files.set(path, bytes);
      return { uri: `file://${path}` };
    }),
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
      const bytes = harness.files.get(from);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      harness.files.set(to, bytes);
      harness.files.delete(from);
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

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof ReaderSessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      constructor(bookUrl: string) {
        harness.openedBookUrls.push(bookUrl);
      }

      open = vi.fn(async () => {});
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      destroy = vi.fn();
    },
  };
});

import { App } from '@capacitor/app';
import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem } from '@capacitor/filesystem';
import { AppPrivateTransfer } from '../native/private-transfer';
import { clearCoverCache } from '../downloads/native-download';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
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
import { getServerShelves } from '../database/shelves';
import {
  createLibraryFingerprint,
  parsePendingCleanupJournal,
  parsePendingServerIdentityGate,
  parseServerIdentityBinding,
  serializePendingServerIdentityGate,
  serializeServerIdentityBinding,
} from '../kavita/connection';
import {
  bookmarksPreferenceKey,
  createReadingNotesServerFingerprint,
  READING_NOTES_BACKUP_PLACEHOLDER,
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
                  files: [
                    {
                      id: 1,
                      format: 3,
                      extension: '.epub',
                      bytes: book.remoteFileSize ?? book.fileSize ?? 4096,
                    },
                  ],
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
    initialVerifyServerIdentity?: boolean;
    onServerDeleted?: () => void;
    onServerChange?: (server: ServerConfig, apiKey: string) => void;
    registerBackHandler?: (handler: () => boolean) => () => void;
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
      initialVerifyServerIdentity: options.initialVerifyServerIdentity,
      registerBackHandler: options.registerBackHandler,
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
  vi.mocked(AppPrivateTransfer.downloadFile).mockReset().mockResolvedValue({});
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
      .mocked(AppPrivateTransfer.downloadFile)
      .mock.calls.filter(([opts]) => opts.url.includes('/api/Download/chapter'));
    expect(epubTransfers).toHaveLength(0);
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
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
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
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
    expect(Filesystem.readFile).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: activePath }),
    );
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
        downloadPath: expect.stringMatching(/^books\/server-1-1-10\.dl-[a-z0-9-]+\.epub$/i),
        downloadStatus: 'available',
      });
    });
  });

  it('offers retry when an offline file disappears without starting a remote transfer', async () => {
    const book = createCatalogBook(1, 'The Other Wind');
    const path = `books/${book.id.replaceAll(':', '-')}.epub`;
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, path, validEpubBytes.byteLength);
    harness.files.set(path, validEpubBytes);
    installCatalogHttp([book]);

    const { target } = await mountLibrary();
    await vi.waitFor(() => expect(target.querySelector('[data-book-open]')).not.toBeNull());
    harness.files.delete(path);
    harness.setNetworkStatusSilent(false);
    for (const listener of harness.networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await vi.waitFor(() => expect(target.textContent).toContain('No network connection'));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();

    await vi.waitFor(() => {
      const alert = target.querySelector('[data-banner="download-failure"]');
      expect(alert?.textContent).toContain('Connect to Kavita to download it again.');
      expect(alert?.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true);
    });
    expect((await getBooks(server.id))[0]?.downloadPath).toBeNull();
    expect(
      vi
        .mocked(AppPrivateTransfer.downloadFile)
        .mock.calls.some(([request]) => request.path.includes('books/')),
    ).toBe(false);
  });

  it('cancels a card download before finalization and cleans up a late transfer', async () => {
    const book = createCatalogBook(1, 'The Other Wind');
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    const transferGate = deferred<void>();
    let partialPath = '';
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (!relativePath.startsWith('books/')) return {};
      partialPath = relativePath;
      await transferGate.promise;
      harness.files.set(relativePath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => expect(target.querySelector('[data-book-actions]')).not.toBeNull());
    triggerOfflineDownload(target, book.id);
    await vi.waitFor(() => expect(partialPath).toMatch(/\.epub\.partial$/));
    target.querySelector<HTMLButtonElement>('[data-download-cancel]')!.click();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('Download cancelled for The Other Wind.');
      expect(target.querySelector('[data-download-cancel]')).toBeNull();
    });

    transferGate.resolve();
    await vi.waitFor(() =>
      expect(Filesystem.deleteFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: partialPath }),
      ),
    );
    expect(harness.files.has(partialPath)).toBe(false);
    expect((await getBooks(server.id))[0]?.downloadPath).toBeNull();
  });

  it('shows card and banner cancel controls across all five open triggers, aborts transfers, deletes partial files, and resets open progress', async () => {
    const book: BookRecord = {
      ...createCatalogBook(1, 'The Other Wind'),
      pagesRead: 24,
      lastReadAt: '2026-09-02T00:00:00.000Z',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    let activeGate = deferred<void>();
    let partialPath = '';
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (!relativePath.startsWith('books/')) return {};
      partialPath = relativePath;
      await activeGate.promise;
      harness.files.set(relativePath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => expect(target.querySelector('[data-book-open]')).not.toBeNull());

    const triggers: Array<{
      name: string;
      useBannerCancel: boolean;
      start: () => void;
    }> = [
      {
        name: 'grid card open',
        useBannerCancel: false,
        start: () => {
          target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
          flushSync();
        },
      },
      {
        name: 'list card open',
        useBannerCancel: true,
        start: () => {
          findButton(target, 'List')!.click();
          flushSync();
          target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
          flushSync();
        },
      },
      {
        name: 'continue reading card',
        useBannerCancel: false,
        start: () => {
          findButton(target, 'Grid')!.click();
          flushSync();
          const continueBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
            (btn) => btn.textContent?.includes('Continue reading'),
          );
          expect(continueBtn).toBeDefined();
          continueBtn!.click();
          flushSync();
        },
      },
      {
        name: 'action menu Download and open',
        useBannerCancel: true,
        start: () => {
          target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
          flushSync();
          findButton(target, 'Download and open')!.click();
          flushSync();
        },
      },
      {
        name: 'action menu Sync furthest read',
        useBannerCancel: false,
        start: () => {
          target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
          flushSync();
          findButton(target, 'Sync furthest read')!.click();
          flushSync();
        },
      },
    ];

    for (const trigger of triggers) {
      activeGate = deferred<void>();
      partialPath = '';
      vi.mocked(AppPrivateTransfer.cancelTransfer).mockClear();
      vi.mocked(Filesystem.deleteFile).mockClear();

      trigger.start();
      await vi.waitFor(() => expect(partialPath, trigger.name).toMatch(/\.epub\.partial$/));

      const cardCancel = target.querySelector<HTMLButtonElement>('[data-download-cancel]');
      const bannerCancel = target.querySelector<HTMLButtonElement>(
        '[data-banner="active-download"] button',
      );
      expect(cardCancel, trigger.name).not.toBeNull();
      expect(bannerCancel, trigger.name).not.toBeNull();
      expect(cardCancel?.className).toContain('h-11');
      expect(cardCancel?.className).toContain('w-11');
      expect(bannerCancel?.className).toContain('min-h-11');

      const currentPartial = partialPath;
      if (trigger.useBannerCancel) {
        bannerCancel!.click();
      } else {
        cardCancel!.click();
      }
      flushSync();

      await vi.waitFor(() => {
        expect(AppPrivateTransfer.cancelTransfer, trigger.name).toHaveBeenCalledOnce();
        expect(target.textContent, trigger.name).toContain(
          'Download cancelled for The Other Wind.',
        );
        expect(target.querySelector('[data-download-cancel]'), trigger.name).toBeNull();
        expect(target.querySelector('[data-banner="active-download"]'), trigger.name).toBeNull();
      });

      activeGate.resolve();
      await vi.waitFor(() =>
        expect(Filesystem.deleteFile, trigger.name).toHaveBeenCalledWith(
          expect.objectContaining({ path: currentPartial }),
        ),
      );
      expect(harness.files.has(currentPartial), trigger.name).toBe(false);
      expect((await getBooks(server.id))[0]?.downloadPath, trigger.name).toBeNull();
    }

    // Pressing Android Back after open cancellation exits cleanly instead of wedging on resolvingOpenProgress.
    for (const listener of harness.backListeners) listener();
    await vi.waitFor(() => expect(App.exitApp).toHaveBeenCalledOnce());
  });

  it('closes Settings, comboboxes, and More filters on Android Back before cancelling open downloads, and still cancels open during downloadCommitting', async () => {
    const book: BookRecord = {
      ...createCatalogBook(1, 'Tehanu'),
      series: 'Earthsea',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    const pressBack = () => {
      for (const listener of harness.backListeners) listener();
      flushSync();
    };

    const transferGate = deferred<void>();
    let partialPath = '';
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (!relativePath.startsWith('books/')) return {};
      partialPath = relativePath;
      await transferGate.promise;
      harness.files.set(relativePath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => expect(target.querySelector('[data-book-open]')).not.toBeNull());

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await vi.waitFor(() => expect(partialPath).toMatch(/\.epub\.partial$/));
    expect(target.querySelector('[data-download-cancel]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('[aria-controls="library-filter-panel"]')!.click();
    flushSync();
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();

    openSettings(target);
    expect(target.querySelector('#library-settings-title')).not.toBeNull();

    // 1st Back: closes Settings without cancelling the open download.
    pressBack();
    await vi.waitFor(() => expect(target.querySelector('#library-settings-title')).toBeNull());
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();
    expect(target.querySelector('[data-download-cancel]')).not.toBeNull();
    expect(AppPrivateTransfer.cancelTransfer).not.toHaveBeenCalled();
    expect(App.exitApp).not.toHaveBeenCalled();

    // Open Author FilterCombobox inside More filters.
    const authorInput = target.querySelector<HTMLInputElement>('#library-author-filter');
    expect(authorInput).not.toBeNull();
    authorInput!.click();
    flushSync();
    expect(target.querySelector<HTMLElement>('#library-author-filter-listbox')?.hidden).toBe(false);

    // 2nd Back: closes open FilterCombobox listbox while keeping More filters and download open.
    pressBack();
    expect(target.querySelector<HTMLElement>('#library-author-filter-listbox')?.hidden).toBe(true);
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();
    expect(target.querySelector('[data-download-cancel]')).not.toBeNull();
    expect(AppPrivateTransfer.cancelTransfer).not.toHaveBeenCalled();

    // 3rd Back: hides More filters while keeping the open download active.
    pressBack();
    await vi.waitFor(() => expect(target.querySelector('#library-filter-panel')).toBeNull());
    expect(target.querySelector('[data-download-cancel]')).not.toBeNull();
    expect(AppPrivateTransfer.cancelTransfer).not.toHaveBeenCalled();

    // 4th Back: cancels the active uncommitted open download.
    pressBack();
    await vi.waitFor(() => {
      expect(AppPrivateTransfer.cancelTransfer).toHaveBeenCalledOnce();
      expect(target.textContent).toContain('Download cancelled for Tehanu.');
      expect(target.querySelector('[data-download-cancel]')).toBeNull();
    });
    expect(App.exitApp).not.toHaveBeenCalled();

    // 5th Back: calls App.exitApp() on the bare library.
    pressBack();
    await vi.waitFor(() => expect(App.exitApp).toHaveBeenCalledTimes(1));

    transferGate.resolve();
    await vi.waitFor(() => expect(harness.files.has(partialPath)).toBe(false));

    // Verify downloadCommitting hides cancel buttons while Android Back still cancels open progress.
    const renameEntered = deferred<void>();
    const renameGate = deferred<void>();
    const baseRename = vi.mocked(Filesystem.rename).getMockImplementation()!;
    vi.mocked(Filesystem.rename).mockImplementationOnce(async (opts) => {
      renameEntered.resolve();
      await renameGate.promise;
      return baseRename(opts);
    });
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (relativePath.startsWith('books/')) {
        harness.files.set(relativePath, validEpubBytes);
      }
      return {};
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await renameEntered.promise;
    flushSync();

    expect(target.querySelector('[data-banner="active-download"]')).not.toBeNull();
    expect(target.querySelector('[data-download-cancel]')).toBeNull();
    expect(target.querySelector('[data-banner="active-download"] button')).toBeNull();

    // Android Back during downloadCommitting cancels active open, and the next Back exits.
    pressBack();
    expect(App.exitApp).not.toHaveBeenCalledTimes(2);
    pressBack();
    await vi.waitFor(() => expect(App.exitApp).toHaveBeenCalledTimes(2));

    renameGate.resolve();
    await vi.waitFor(() =>
      expect(target.querySelector('[data-banner="active-download"]')).toBeNull(),
    );
    expect(harness.openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.downloadPath).toBeNull();
  });

  it('preempts another book uncommitted open transfer when opening a saved offline book and preserves deferred sync conflict gating', async () => {
    const slowBook = createCatalogBook(1, 'Always Coming Home');
    const offlineBook = createCatalogBook(2, 'The Left Hand of Darkness');
    const offlinePath = `books/${offlineBook.id.replaceAll(':', '-')}.epub`;
    await saveServer(server);
    await reconcileBooks(server.id, [slowBook, offlineBook]);
    await markDownloaded(offlineBook.id, offlinePath, validEpubBytes.byteLength);
    await saveLocalProgress(offlineBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.2, 1);
    harness.files.set(offlinePath, validEpubBytes);

    let uploadedProgressCount = 0;
    let offlineServerPageNum = 0;
    let offlineServerScrollId: string | null = null;
    harness.httpHandler = async ({ url, data }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress') {
        uploadedProgressCount += 1;
        const payload =
          typeof data === 'string'
            ? (JSON.parse(data) as {
                chapterId?: number;
                pageNum?: number;
                bookScrollId?: string | null;
              })
            : ((data ?? {}) as {
                chapterId?: number;
                pageNum?: number;
                bookScrollId?: string | null;
              });
        if (payload.chapterId === offlineBook.chapterId) {
          offlineServerPageNum = payload.pageNum ?? offlineServerPageNum;
          offlineServerScrollId = payload.bookScrollId ?? offlineServerScrollId;
        }
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Reader/get-progress') {
        const chapterId = Number(parsed.searchParams.get('chapterId'));
        return {
          status: 200,
          headers: {},
          data: {
            libraryId: 1,
            seriesId:
              chapterId === offlineBook.chapterId ? offlineBook.seriesId : slowBook.seriesId,
            volumeId:
              chapterId === offlineBook.chapterId ? offlineBook.volumeId : slowBook.volumeId,
            chapterId,
            pageNum: chapterId === offlineBook.chapterId ? offlineServerPageNum : 0,
            bookScrollId: chapterId === offlineBook.chapterId ? offlineServerScrollId : null,
          },
        };
      }
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: [{ id: 1, name: 'Books', type: 2 }] };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [slowBook, offlineBook].map((entry) => ({
            id: entry.seriesId,
            libraryId: entry.libraryId,
            name: entry.title,
            format: 3,
            pages: entry.pages,
            pagesRead: entry.pagesRead,
          })),
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        const seriesId = Number(parsed.searchParams.get('seriesId'));
        const entry = [slowBook, offlineBook].find((item) => item.seriesId === seriesId);
        if (!entry) return { status: 404, headers: {}, data: {} };
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: entry.volumeId,
                chapters: [
                  {
                    id: entry.chapterId,
                    volumeId: entry.volumeId,
                    title: entry.title,
                    titleName: entry.title,
                    pages: entry.pages,
                    pagesRead: entry.pagesRead,
                    format: 3,
                    files: [{ id: entry.seriesId, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const slowTransferGate = deferred<void>();
    let slowPartialPath = '';
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (!relativePath.startsWith('books/')) return {};
      slowPartialPath = relativePath;
      await slowTransferGate.promise;
      harness.files.set(relativePath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(
        target.querySelector(`article[data-book-id="${slowBook.id}"] [data-book-open]`),
      ).not.toBeNull();
      expect(
        target.querySelector(`article[data-book-id="${offlineBook.id}"] [data-book-open]`),
      ).not.toBeNull();
    });

    // Queue pending local progress after initial mount sync so deferredSync is exercised during open.
    uploadedProgressCount = 0;
    await saveLocalProgress(offlineBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.35, 2);

    // Start slow open transfer on slowBook.
    target
      .querySelector<HTMLButtonElement>(`article[data-book-id="${slowBook.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(slowPartialPath).toMatch(/\.epub\.partial$/));

    // Trigger deferred sync while slowBook open is active -> blocked by isOpenBlockingSync.
    for (const listener of harness.appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploadedProgressCount).toBe(0);

    // Tap offlineBook while slowBook's uncommitted open transfer is in flight.
    target
      .querySelector<HTMLButtonElement>(
        `article[data-book-id="${offlineBook.id}"] [data-book-open]`,
      )!
      .click();
    flushSync();

    await vi.waitFor(
      () => {
        expect(AppPrivateTransfer.cancelTransfer).toHaveBeenCalledOnce();
        expect(target.querySelector('.reader-shell')).not.toBeNull();
      },
      { timeout: 4_000 },
    );
    expect(harness.openedBookUrls).toEqual([`web://file://${offlinePath}`]);
    await vi.waitFor(() => expect(uploadedProgressCount).toBe(1));

    slowTransferGate.resolve();
    await vi.waitFor(() =>
      expect(Filesystem.deleteFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: slowPartialPath }),
      ),
    );
    expect(harness.files.has(slowPartialPath)).toBe(false);
    const savedBooks = await getBooks(server.id);
    expect(savedBooks.find((item) => item.id === slowBook.id)?.downloadPath).toBeNull();
    expect(savedBooks.find((item) => item.id === offlineBook.id)?.downloadPath).toBe(offlinePath);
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
        expect(Filesystem.deleteFile).toHaveBeenCalledWith({
          path: 'books/orphan-server-99-990.epub',
          directory: 'DATA',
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
        expect(Filesystem.deleteFile).toHaveBeenCalledWith(
          expect.objectContaining({ path: adoptedPath }),
        );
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
        expect(Filesystem.deleteFile).toHaveBeenCalledWith(
          expect.objectContaining({ path: adoptedPath }),
        );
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

  it('clears only successfully removed rows when one EPUB deletion fails', async () => {
    const retained = createCatalogBook(1, 'Locked book');
    const removed = createCatalogBook(2, 'Removable book');
    const retainedPath = `books/${retained.id.replaceAll(':', '-')}.epub`;
    const removedPath = `books/${removed.id.replaceAll(':', '-')}.epub`;
    await saveServer(server);
    await reconcileBooks(server.id, [retained, removed]);
    await markDownloaded(retained.id, retainedPath, validEpubBytes.byteLength);
    await markDownloaded(removed.id, removedPath, validEpubBytes.byteLength);
    harness.files.set(retainedPath, validEpubBytes);
    harness.files.set(removedPath, validEpubBytes);
    installCatalogHttp([retained, removed]);

    const { target } = await mountLibrary();
    openSettings(target);
    await vi.waitFor(() =>
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(false),
    );
    const deleteFile = vi.mocked(Filesystem.deleteFile);
    const originalDelete = deleteFile.getMockImplementation()!;
    deleteFile.mockImplementation(async (options) => {
      if (options.path === retainedPath) throw new Error('Storage locked');
      return originalDelete(options);
    });
    try {
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      findButton(target, 'Remove downloads')?.click();
      await vi.waitFor(async () => {
        const byId = new Map((await getBooks(server.id)).map((book) => [book.id, book]));
        expect(byId.get(removed.id)?.downloadPath).toBeNull();
      });
      expect(harness.files.has(removedPath)).toBe(false);
      expect(harness.files.has(retainedPath)).toBe(true);
      expect(
        (await getBooks(server.id)).find((book) => book.id === retained.id)?.downloadPath,
      ).toBe(retainedPath);
    } finally {
      deleteFile.mockImplementation(originalDelete);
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
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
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

    const deleteGate = deferred<void>();
    vi.mocked(Filesystem.deleteFile).mockImplementationOnce(async ({ path }) => {
      await deleteGate.promise;
      harness.files.delete(path);
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      expect(confirmSpy).not.toHaveBeenCalled();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(Filesystem.deleteFile).toHaveBeenCalled();
      });
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
      expect(findButton(target, 'Delete server')?.disabled).toBe(true);
      expect(findButton(target, 'Remove downloads')?.disabled).toBe(true);

      deleteGate.resolve();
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
      if (parsed.pathname === '/api/Library/libraries') {
        return {
          status: 200,
          headers: {},
          data: [{ id: book.libraryId, name: 'Books', type: 2 }],
        };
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

    await vi.waitFor(() => {
      const dialog = target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Reset local library for this account?');
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(harness.files.has(oldEpubPath)).toBe(true);

    findButton(target, 'Reset local data')!.click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    findButton(target, 'Reset local data')!.click();
    flushSync();

    await enteredOldDelete.promise;
    // Cleanup is awaited via enqueueLocalReconcileWork BEFORE confirmSettingsContinuity activates onServerChange / syncAndRefresh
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
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: [{ id: 1, name: 'Books', type: 2 }] };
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
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: [{ id: 1, name: 'Books', type: 2 }] };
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
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: libraries };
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
    expect(target.textContent).toContain('A Wizard of Earthsea');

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

    // 1. Unavailable /api/Account/refresh-account (HTTP 501 -> null): retains data, keeps book readable, and offers Keep-or-Reset confirmation
    const onServerChange = vi.fn();
    const first = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      const dialog = first.target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Keep your saved library or reset local data?');
    });
    expect(first.target.textContent).toContain('The Tombs of Atuan');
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

    // 3. Restart when confirmed different account (2:bob vs 1:alice) responds: requires confirmation before rotating & purging old namespace only
    accountMode = 'bob';
    const third = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      const dialog = third.target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Reset local library for this account?');
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(harness.files.has(oldEpubPath)).toBe(true);

    findButton(third.target, 'Reset local data')!.click();
    flushSync();
    expect(third.target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    findButton(third.target, 'Reset local data')!.click();
    flushSync();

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

  it('automatically backfills serverIdentityBinding on upgraded v0.4.1 libraries when account probe succeeds and fails closed on corrupt gates or failed preference reads', async () => {
    const book = createCatalogBook(1, 'Tehanu');
    installCatalogHttp([book]);

    // 1a. Unbound legacy namespace when /api/Account/refresh-account lacks identity: skips backfill without blocking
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

    // 1b. Upgraded v0.4.1 library (serverIdentityBinding === null) with valid /api/Account/refresh-account and matching libraries/chapters: automatically backfills binding
    const prevHandler = harness.httpHandler;
    harness.httpHandler = async (req) => {
      const parsed = new URL(req.url);
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { id: 1, username: 'alice' } };
      }
      return prevHandler(req);
    };
    const backfillMount = await mountLibrary();
    await vi.waitFor(async () => {
      const prefs = await getPreferences(['serverIdentityBinding']);
      const binding = parseServerIdentityBinding(prefs.get('serverIdentityBinding'), server.id);
      expect(binding?.accountKey).toBe('1:alice');
      expect(binding?.libraries).toEqual([{ id: 1, name: 'Books', type: 2 }]);
    });
    expect(backfillMount.target.textContent).toContain('Tehanu');
    await unmount(mountedInstances.pop()!);

    // 2. Persisted corrupt gate ('null' or wrong serverId) keeps local books visible and prompts Keep-or-Reset without rotating or destroying saved books
    await saveServer(server, {
      pendingIdentityGate: 'null',
    });
    const onServerChange = vi.fn();
    const corruptMount = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      const dialog = corruptMount.target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Keep your saved library or reset local data?');
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(corruptMount.target.textContent).toContain('Tehanu');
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
      const dialog = target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Reset local library for this account?');
    });
    findButton(target, 'Reset local data')!.click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    findButton(target, 'Reset local data')!.click();
    flushSync();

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

  it('prompts Keep-or-Reset when refresh-account returns 403, keeps downloaded storage accurate while pending, and reconciles before uploading when kept', async () => {
    const book = createCatalogBook(1, 'Planet of Exile');
    const secondBook = createCatalogBook(2, 'City of Illusions');
    const epubBytes = padBytes(validEpubBytes, 1_572_864); // 1.5 MB
    const epubPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(epubPath, epubBytes);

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
    await markDownloaded(book.id, epubPath, epubBytes.byteLength);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.5, 1);

    const callOrder: string[] = [];
    harness.httpHandler = async ({ url, headers }) => {
      const parsed = new URL(url);
      const requestKey = headers?.['x-api-key'] ?? headers?.['X-Api-Key'] ?? '';
      if (parsed.pathname === '/api/Reader/progress') {
        if (requestKey !== 'proxy-restricted-key') {
          return { status: 401, headers: {}, data: {} };
        }
        callOrder.push('progress');
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Library/libraries') {
        if (requestKey !== 'proxy-restricted-key') {
          return { status: 401, headers: {}, data: {} };
        }
        return { status: 200, headers: {}, data: libraries };
      }
      if (parsed.pathname === '/api/Health') {
        return { status: 200, headers: {}, data: { version: '0.8.8' } };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 403, headers: {}, data: {} };
      }
      if (parsed.pathname === '/api/Series/v2') {
        callOrder.push('series-v2');
        return {
          status: 200,
          headers: {},
          data: [book, secondBook].map((entry) => ({
            id: entry.seriesId,
            libraryId: entry.libraryId,
            name: entry.title,
            format: 3,
            pages: entry.pages,
            pagesRead: entry.pagesRead,
          })),
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        const seriesId = Number(parsed.searchParams.get('seriesId'));
        const entry = [book, secondBook].find((candidate) => candidate.seriesId === seriesId)!;
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: entry.volumeId,
                chapters: [
                  {
                    id: entry.chapterId,
                    volumeId: entry.volumeId,
                    title: entry.title,
                    titleName: entry.title,
                    pages: entry.pages,
                    pagesRead: entry.pagesRead,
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
      expect(target.textContent).toContain('Planet of Exile');
    });

    openSettings(target);
    expect(target.textContent).toContain('Downloaded storage');
    expect(target.textContent).toContain('1.5 MB');
    expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(false);

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'proxy-restricted-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    // Keep-or-Reset confirmation appears; downloaded book and storage count remain intact and no progress uploaded yet
    await vi.waitFor(() => {
      const dialog = target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Keep your saved library or reset local data?');
    });
    expect(target.textContent).toContain('Downloaded storage');
    expect(target.textContent).toContain('1.5 MB');
    expect(callOrder.filter((entry) => entry === 'progress')).toEqual([]);
    expect(harness.files.has(epubPath)).toBe(true);

    // Choose Keep saved library -> writes binding, clears the gate, and reconciles before uploading
    callOrder.length = 0;
    findButton(target, 'Keep saved library')!.click();
    flushSync();

    await vi.waitFor(async () => {
      expect(await getPendingSync(server.id)).toEqual([]);
      expect((await getBooks(server.id)).length).toBe(2);
    });
    expect(onServerChange).toHaveBeenCalledTimes(1);
    expect(onServerChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: server.id }),
      'proxy-restricted-key',
    );
    expect((await getServer())?.id).toBe(server.id);
    expect(callOrder[0]).toBe('series-v2');
    expect(callOrder).toContain('progress');
    const prefsAfterKeep = await getPreferences([
      'serverIdentityBinding',
      'pendingServerIdentityGate',
    ]);
    expect(prefsAfterKeep.has('pendingServerIdentityGate')).toBe(false);
    expect(
      parseServerIdentityBinding(prefsAfterKeep.get('serverIdentityBinding'), server.id)?.libraries,
    ).toEqual(libraries);
    expect(harness.files.has(epubPath)).toBe(true);
  });

  it('shows a persistent Review connection banner when gate-continuity is dismissed via Cancel, Escape, or backdrop, keeps downloaded books readable while blocking remote actions, and syncs shelves + preserves multi-file EPUBs on confirmation', async () => {
    const downloadedBook = createCatalogBook(1, 'Downloaded Edition');
    const remoteBook = createCatalogBook(2, 'Online Edition');
    const dlPath = `books/${downloadedBook.id.replaceAll(':', '-')}.epub`;
    harness.files.set(dlPath, validEpubBytes);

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
    await reconcileBooks(server.id, [
      { ...downloadedBook, coverKey: 'series:1' },
      { ...remoteBook, coverKey: 'series:2' },
    ]);
    await markDownloaded(downloadedBook.id, dlPath, validEpubBytes.byteLength);
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    let accountMode: 'indeterminate' | 'different' = 'indeterminate';
    let multiFileCatalog = false;
    const coverRequests: string[] = [];
    const progressUploads: string[] = [];

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
      coverRequests.push(url);
      harness.files.set(path.replace(/^file:\/\//, ''), pngHeader);
      return { path };
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
      coverRequests.push(url);
      harness.files.set(path.replace(/^file:\/\//, ''), pngHeader);
      return { path };
    });

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: libraries };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        if (accountMode === 'different') {
          return { status: 200, headers: {}, data: { id: 2, username: 'bob' } };
        }
        return { status: 403, headers: {}, data: {} };
      }
      if (parsed.pathname === '/api/Reader/progress') {
        progressUploads.push(parsed.pathname);
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/want-to-read/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: multiFileCatalog ? 7 : 2,
              libraryId: 1,
              name: multiFileCatalog ? 'Multi-Edition Anthology' : 'Online Edition',
            },
          ],
        };
      }
      if (parsed.pathname === '/api/ReadingList/lists') {
        return {
          status: 200,
          headers: {},
          data: [{ id: 11, title: 'Semester Syllabus', promoted: false }],
        };
      }
      if (parsed.pathname === '/api/ReadingList/items') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: 1,
              order: 0,
              seriesId: multiFileCatalog ? 7 : 1,
              chapterId: multiFileCatalog ? 70 : 10,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Collection') {
        return {
          status: 200,
          headers: {},
          data: [{ id: 21, title: 'Core Seminar', promoted: true }],
        };
      }
      if (parsed.pathname === '/api/Series/series-by-collection') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: multiFileCatalog ? 7 : 1,
              libraryId: 1,
              name: multiFileCatalog ? 'Multi-Edition Anthology' : 'Downloaded Edition',
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/v2') {
        if (multiFileCatalog) {
          return {
            status: 200,
            headers: {},
            data: [
              {
                id: 7,
                libraryId: 1,
                name: 'Multi-Edition Anthology',
                format: 3,
                pages: 480,
                pagesRead: 0,
              },
            ],
          };
        }
        return {
          status: 200,
          headers: {},
          data: [downloadedBook, remoteBook].map((entry) => ({
            id: entry.seriesId,
            libraryId: entry.libraryId,
            name: entry.title,
            format: 3,
            pages: entry.pages,
            pagesRead: entry.pagesRead,
            coverImage: 'cover.png',
          })),
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        const seriesId = Number(parsed.searchParams.get('seriesId'));
        if (multiFileCatalog && seriesId === 7) {
          return {
            status: 200,
            headers: {},
            data: {
              volumes: [
                {
                  id: 7,
                  minNumber: 1,
                  chapters: [
                    {
                      id: 70,
                      volumeId: 7,
                      title: 'Multi-Edition Anthology',
                      titleName: 'Multi-Edition Anthology',
                      pages: 480,
                      pagesRead: 0,
                      format: 3,
                      files: [
                        {
                          id: 101,
                          format: 3,
                          extension: '.epub',
                          bytes: 4096,
                          filePath: '/books/anthology-annotated.epub',
                        },
                        {
                          id: 102,
                          format: 3,
                          extension: '.epub',
                          bytes: 4096,
                          filePath: '/books/anthology-bilingual.epub',
                        },
                        {
                          id: 103,
                          format: 3,
                          extension: '.epub',
                          bytes: 4096,
                          filePath: '/books/anthology-facsimile.epub',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          };
        }
        const entry = [downloadedBook, remoteBook].find(
          (candidate) => candidate.seriesId === seriesId,
        )!;
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: entry.volumeId,
                chapters: [
                  {
                    id: entry.chapterId,
                    volumeId: entry.volumeId,
                    title: entry.title,
                    titleName: entry.title,
                    pages: entry.pages,
                    pagesRead: entry.pagesRead,
                    format: 3,
                    coverImage: 'cover.png',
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

    const first = await mountLibrary({ initialVerifyServerIdentity: true });
    await vi.waitFor(() => {
      const dialog = first.target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Keep your saved library or reset local data?');
    });
    // Safe primary action is focused first
    expect(document.activeElement?.textContent?.trim()).toBe('Keep saved library');

    // 1. Dismiss via Cancel -> 1 inline warning banner with Review connection; downloaded book stays enabled while online book, covers, and Retry sync stay blocked
    findButton(first.target, 'Cancel')!.click();
    flushSync();

    const gateBanners = first.target.querySelectorAll(
      '[data-banner="continuity-gate"][role="alert"]',
    );
    expect(gateBanners.length).toBe(1);
    const reviewBtn = findButton(first.target, 'Review connection')!;
    expect(reviewBtn).not.toBeNull();
    expect(reviewBtn.className).toContain('min-h-11');

    const openDownloadedBtn = first.target.querySelector<HTMLButtonElement>(
      'button[aria-label*="Downloaded Edition"]',
    )!;
    const openRemoteBtn = first.target.querySelector<HTMLButtonElement>(
      'button[aria-label*="Online Edition"]',
    )!;
    expect(openDownloadedBtn.disabled).toBe(false);
    expect(openRemoteBtn.disabled).toBe(true);
    expect(findButton(first.target, 'Retry sync')?.disabled).toBe(true);
    expect(coverRequests).toEqual([]);

    // 2. Reopen via Review connection, then dismiss via Escape -> banner returns
    reviewBtn.click();
    flushSync();
    expect(first.target.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(first.target.querySelector('[data-banner="continuity-gate"]')).toBeNull();

    first.target
      .querySelector('[role="alertdialog"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(first.target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(first.target.querySelectorAll('[data-banner="continuity-gate"]').length).toBe(1);

    // 3. Reopen via Review connection, then dismiss via backdrop click -> banner returns
    findButton(first.target, 'Review connection')!.click();
    flushSync();
    const backdrop = first.target.querySelector<HTMLElement>('.confirm-dialog-backdrop')!;
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(first.target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(first.target.querySelectorAll('[data-banner="continuity-gate"]').length).toBe(1);

    // 4. Reopen via Review connection and confirm Keep saved library -> restores remote book opens, cover loads, Retry sync/progress flush, and shelves
    findButton(first.target, 'Review connection')!.click();
    flushSync();
    findButton(first.target, 'Keep saved library')!.click();
    flushSync();

    await vi.waitFor(async () => {
      expect(first.target.querySelector('[data-banner="continuity-gate"]')).toBeNull();
      const refreshedRemoteBtn = first.target.querySelector<HTMLButtonElement>(
        'button[aria-label*="Online Edition"]',
      )!;
      expect(refreshedRemoteBtn.disabled).toBe(false);
      expect(coverRequests.length).toBeGreaterThan(0);
      expect(progressUploads.length).toBeGreaterThan(0);
      const shelves = await getServerShelves(server.id);
      expect(shelves.wantToReadSeriesIds).toEqual([2]);
      expect(shelves.readingLists.map((list) => list.title)).toEqual(['Semester Syllabus']);
      expect(shelves.collections.map((col) => col.title)).toEqual(['Core Seminar']);
    });
    await unmount(mountedInstances.pop()!);

    // 5. Gate-continuity Reset local data (two-step) preserves all 3 multi-file sibling EPUB rows and syncs shelves
    accountMode = 'different';
    multiFileCatalog = true;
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
        createdAt: '2026-09-03T00:00:00.000Z',
      }),
    });

    const onServerChange = vi.fn();
    const second = await mountLibrary({ initialVerifyServerIdentity: true, onServerChange });
    await vi.waitFor(() => {
      const dialog = second.target.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain('Reset local library for this account?');
    });
    // Destructive dialog focuses Cancel first
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');

    // Step 1 -> Step 2
    findButton(second.target, 'Reset local data')!.click();
    flushSync();
    const confirmStep = second.target.querySelector('[role="alertdialog"]');
    expect(confirmStep?.textContent).toContain('Confirm local data reset?');
    expect(confirmStep?.textContent).toContain(
      'local books, downloads, bookmarks, highlights, notes, and unsynced progress',
    );
    expect(onServerChange).not.toHaveBeenCalled();

    // Confirm Step 2 -> rotates server, retains all 3 multi-file sibling EPUB rows, and syncs shelves
    findButton(second.target, 'Reset local data')!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(onServerChange).toHaveBeenCalledOnce();
    });
    const [rotatedServer] = onServerChange.mock.calls[0] as [ServerConfig, string];
    await vi.waitFor(async () => {
      const rotatedBooks = await getBooks(rotatedServer.id);
      expect(rotatedBooks.map((item) => item.id).sort()).toEqual([
        `${rotatedServer.id}:7:70:101`,
        `${rotatedServer.id}:7:70:102`,
        `${rotatedServer.id}:7:70:103`,
      ]);
      const rotatedShelves = await getServerShelves(rotatedServer.id);
      expect(rotatedShelves.wantToReadSeriesIds).toEqual([7]);
      expect(rotatedShelves.readingLists.map((list) => list.title)).toEqual(['Semester Syllabus']);
      expect(rotatedShelves.collections.map((col) => col.title)).toEqual(['Core Seminar']);
    });
  });

  it('hides and labels the notes backup file input and exposes accessible paste restore disclosure and version 2 schema instructions', async () => {
    const book = createCatalogBook(1, 'A Wizard of Earthsea');
    installCatalogHttp([book]);
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    const libraryFingerprint = createLibraryFingerprint(libraries);
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint,
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    await reconcileBooks(server.id, [book]);

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('A Wizard of Earthsea');
    });

    openSettings(target);
    const notesSection = target.querySelector<HTMLElement>(
      'section[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    expect(notesSection).not.toBeNull();

    // 1. File input is hidden (not .sr-only), has an aria-label, and opens via Restore JSON backup button
    const fileInput = notesSection.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    expect(fileInput.hidden).toBe(true);
    expect(fileInput.classList.contains('sr-only')).toBe(false);
    expect(fileInput.getAttribute('aria-label')).toBe('Restore JSON backup');

    const fileClickSpy = vi.spyOn(fileInput, 'click');
    findButton(notesSection, 'Restore JSON backup')!.click();
    expect(fileClickSpy).toHaveBeenCalledOnce();
    fileClickSpy.mockRestore();

    // 2. Paste toggle controls a mounted hidden #settings-notes-paste-panel when collapsed
    const pasteToggle = findButton(notesSection, 'Paste JSON backup')!;
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('false');
    expect(pasteToggle.getAttribute('aria-controls')).toBe('settings-notes-paste-panel');

    const pastePanel = notesSection.querySelector<HTMLElement>('#settings-notes-paste-panel')!;
    expect(pastePanel).not.toBeNull();
    expect(pastePanel.hidden).toBe(true);
    expect(pastePanel.className).toBe('hidden');
    expect(pastePanel.querySelector('textarea')).toBeNull();

    // 3. Expanding toggle reveals labelled textarea with v2 placeholder and aria-describedby hint
    pasteToggle.click();
    flushSync();

    expect(pasteToggle.textContent?.trim()).toBe('Hide JSON paste restore');
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('true');
    expect(pasteToggle.getAttribute('aria-controls')).toBe('settings-notes-paste-panel');
    expect(pastePanel.hidden).toBe(false);
    expect(pastePanel.className).toBe('mt-3 grid gap-2');

    const label = pastePanel.querySelector<HTMLLabelElement>(
      'label[for="settings-notes-paste-input"]',
    )!;
    const hint = pastePanel.querySelector<HTMLElement>('#settings-notes-paste-hint')!;
    const textarea = pastePanel.querySelector<HTMLTextAreaElement>('#settings-notes-paste-input')!;
    expect(label?.textContent?.trim()).toBe('Paste Turnleaf reading notes JSON');
    expect(textarea.placeholder).toBe(READING_NOTES_BACKUP_PLACEHOLDER);
    expect(textarea.getAttribute('aria-describedby')).toBe('settings-notes-paste-hint');
    expect(hint?.textContent).toContain('version 2');
    expect(hint?.textContent).toContain('serverFingerprint');

    // 4. Pasting READING_NOTES_BACKUP_PLACEHOLDER parses cleanly without role="alert" format rejection
    textarea.value = READING_NOTES_BACKUP_PLACEHOLDER;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const restorePastedBtn = findButton(pastePanel, 'Restore pasted JSON')!;
    expect(restorePastedBtn.disabled).toBe(false);
    restorePastedBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(notesSection.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        'The backup file did not contain any bookmarks or highlights.',
      );
    });
    expect(notesSection.querySelector('[role="alert"]')?.textContent?.trim() ?? '').toBe('');

    // 5. Restoring a valid v2 backup collapses #settings-notes-paste-panel while keeping it mounted
    const serverFingerprint = await createReadingNotesServerFingerprint(server.baseUrl, {
      accountKey: '1:alice',
      libraryFingerprint,
    });
    const validBackupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'epubcfi(/6/4!/4/2)|ch1.xhtml',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.25,
              label: 'Chapter 1',
              savedAt: '2026-09-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      serverFingerprint,
      '2026-09-02T00:00:00.000Z',
    );

    textarea.value = validBackupJson;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    restorePastedBtn.click();
    flushSync();

    await vi.waitFor(async () => {
      expect(notesSection.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        'Restored bookmarks and notes for 1 book.',
      );
      const saved = await getPreferences([bookmarksPreferenceKey(book.id)]);
      expect(saved.get(bookmarksPreferenceKey(book.id))).toContain('Chapter 1');
    });
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('false');
    expect(pastePanel.hidden).toBe(true);
    expect(pastePanel.querySelector('textarea')).toBeNull();

    // 6. Reopening and closing Settings resets expanded disclosure back to hidden
    pasteToggle.click();
    flushSync();
    expect(pastePanel.hidden).toBe(false);
    closeSettingsDialog(target);
    openSettings(target);
    const reopenedPanel = target.querySelector<HTMLElement>('#settings-notes-paste-panel')!;
    expect(reopenedPanel.hidden).toBe(true);
  });

  it('preserves all five rows including multi-EPUB sibling fileIds when confirmGateContinuityReset rotates serverId', async () => {
    const oldBook = createCatalogBook(1, 'A Wizard of Earthsea');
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
    await reconcileBooks(server.id, [oldBook]);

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
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: 82,
              libraryId: 1,
              name: 'The Seven Great Monarchies Of The Ancient Eastern World',
              format: 3,
              pages: 44,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return { status: 200, headers: {}, data: issue51VolumeDetail };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ initialVerifyServerIdentity: true, onServerChange });
    await vi.waitFor(
      () => {
        const dialog = target.querySelector('[role="alertdialog"]');
        expect(dialog?.textContent).toContain('Reset local data');
      },
      { timeout: 5_000 },
    );

    findButton(target, 'Reset local data')!.click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    findButton(target, 'Reset local data')!.click();
    flushSync();

    await vi.waitFor(
      () => {
        expect(onServerChange).toHaveBeenCalledOnce();
      },
      { timeout: 5_000 },
    );

    const rotatedServer = (await getServer())!;
    expect(rotatedServer.id).not.toBe(server.id);

    await vi.waitFor(
      async () => {
        const rotatedBooks = await getBooks(rotatedServer.id);
        expect(rotatedBooks).toHaveLength(5);
        expect(rotatedBooks.map((item) => item.id).sort()).toEqual(
          [
            `${rotatedServer.id}:82:1406:2114`,
            `${rotatedServer.id}:82:1406:2115`,
            `${rotatedServer.id}:82:1407`,
            `${rotatedServer.id}:82:1408`,
            `${rotatedServer.id}:82:1409`,
          ].sort(),
        );
      },
      { timeout: 5_000 },
    );
  }, 15_000);

  it('hides and labels the notes backup file input and exposes accessible paste restore disclosure and version 2 schema instructions', async () => {
    const book = createCatalogBook(1, 'A Wizard of Earthsea');
    installCatalogHttp([book]);
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    const libraryFingerprint = createLibraryFingerprint(libraries);
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint,
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    await reconcileBooks(server.id, [book]);

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('A Wizard of Earthsea');
    });

    openSettings(target);
    const notesSection = target.querySelector<HTMLElement>(
      'section[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    expect(notesSection).not.toBeNull();

    // 1. File input is hidden (not .sr-only), has an aria-label, and opens via Restore JSON backup button
    const fileInput = notesSection.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    expect(fileInput.hidden).toBe(true);
    expect(fileInput.classList.contains('sr-only')).toBe(false);
    expect(fileInput.getAttribute('aria-label')).toBe('Restore JSON backup');

    const fileClickSpy = vi.spyOn(fileInput, 'click');
    findButton(notesSection, 'Restore JSON backup')!.click();
    expect(fileClickSpy).toHaveBeenCalledOnce();
    fileClickSpy.mockRestore();

    // 2. Paste toggle controls a mounted hidden #settings-notes-paste-panel when collapsed
    const pasteToggle = findButton(notesSection, 'Paste JSON backup')!;
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('false');
    expect(pasteToggle.getAttribute('aria-controls')).toBe('settings-notes-paste-panel');

    const pastePanel = notesSection.querySelector<HTMLElement>('#settings-notes-paste-panel')!;
    expect(pastePanel).not.toBeNull();
    expect(pastePanel.hidden).toBe(true);
    expect(pastePanel.className).toBe('hidden');
    expect(pastePanel.querySelector('textarea')).toBeNull();

    // 3. Expanding toggle reveals labelled textarea with v2 placeholder and aria-describedby hint
    pasteToggle.click();
    flushSync();

    expect(pasteToggle.textContent?.trim()).toBe('Hide JSON paste restore');
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('true');
    expect(pasteToggle.getAttribute('aria-controls')).toBe('settings-notes-paste-panel');
    expect(pastePanel.hidden).toBe(false);
    expect(pastePanel.className).toBe('mt-3 grid gap-2');

    const label = pastePanel.querySelector<HTMLLabelElement>(
      'label[for="settings-notes-paste-input"]',
    )!;
    const hint = pastePanel.querySelector<HTMLElement>('#settings-notes-paste-hint')!;
    const textarea = pastePanel.querySelector<HTMLTextAreaElement>('#settings-notes-paste-input')!;
    expect(label?.textContent?.trim()).toBe('Paste Turnleaf reading notes JSON');
    expect(textarea.placeholder).toBe(READING_NOTES_BACKUP_PLACEHOLDER);
    expect(textarea.getAttribute('aria-describedby')).toBe('settings-notes-paste-hint');
    expect(hint?.textContent).toContain('version 2');
    expect(hint?.textContent).toContain('serverFingerprint');

    // 4. Pasting READING_NOTES_BACKUP_PLACEHOLDER parses cleanly without role="alert" format rejection
    textarea.value = READING_NOTES_BACKUP_PLACEHOLDER;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const restorePastedBtn = findButton(pastePanel, 'Restore pasted JSON')!;
    expect(restorePastedBtn.disabled).toBe(false);
    restorePastedBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(notesSection.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        'The backup file did not contain any bookmarks or highlights.',
      );
    });
    expect(notesSection.querySelector('[role="alert"]')?.textContent?.trim() ?? '').toBe('');

    // 5. Restoring a valid v2 backup collapses #settings-notes-paste-panel while keeping it mounted
    const serverFingerprint = await createReadingNotesServerFingerprint(server.baseUrl, {
      accountKey: '1:alice',
      libraryFingerprint,
    });
    const validBackupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'epubcfi(/6/4!/4/2)|ch1.xhtml',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.25,
              label: 'Chapter 1',
              savedAt: '2026-09-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      serverFingerprint,
      '2026-09-02T00:00:00.000Z',
    );

    textarea.value = validBackupJson;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    restorePastedBtn.click();
    flushSync();

    await vi.waitFor(async () => {
      expect(notesSection.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        'Restored bookmarks and notes for 1 book.',
      );
      const saved = await getPreferences([bookmarksPreferenceKey(book.id)]);
      expect(saved.get(bookmarksPreferenceKey(book.id))).toContain('Chapter 1');
    });
    expect(pasteToggle.getAttribute('aria-expanded')).toBe('false');
    expect(pastePanel.hidden).toBe(true);
    expect(pastePanel.querySelector('textarea')).toBeNull();

    // 6. Reopening and closing Settings resets expanded disclosure back to hidden
    pasteToggle.click();
    flushSync();
    expect(pastePanel.hidden).toBe(false);
    closeSettingsDialog(target);
    openSettings(target);
    const reopenedPanel = target.querySelector<HTMLElement>('#settings-notes-paste-panel')!;
    expect(reopenedPanel.hidden).toBe(true);
  });

  it('restores focus to [data-continue-reading] on reader close without scrolling .app-stage to the catalog card', async () => {
    const books = Array.from({ length: 12 }, (_, idx) => {
      const book = createCatalogBook(idx + 1, `Novel ${String(idx + 1).padStart(2, '0')}`);
      if (idx === 11) {
        return {
          ...book,
          pages: 100,
          pagesRead: 35,
          lastReadAt: '2026-09-01T00:00:00.000Z',
        };
      }
      return book;
    });
    const continueTarget = books[11]!;
    const path = `books/${continueTarget.id.replaceAll(':', '-')}.epub`;
    await saveServer(server);
    await reconcileBooks(server.id, books);
    await markDownloaded(continueTarget.id, path, validEpubBytes.byteLength);
    harness.files.set(path, validEpubBytes);
    installCatalogHttp(books);

    const backHandlers: Array<() => boolean> = [];
    const { target } = await mountLibrary({
      registerBackHandler: (handler) => {
        backHandlers.push(handler);
        return () => {
          const index = backHandlers.indexOf(handler);
          if (index >= 0) backHandlers.splice(index, 1);
        };
      },
    });
    await vi.waitFor(() => expect(target.querySelector('[data-continue-reading]')).not.toBeNull());
    target.scrollTop = 0;

    const continueButton = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    continueButton.focus();
    continueButton.click();

    await vi.waitFor(
      () => {
        expect(target.querySelector('.reader-shell')).not.toBeNull();
        expect(backHandlers.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4_000 },
    );
    flushSync(() => {
      backHandlers.at(-1)!();
    });

    await vi.waitFor(() => expect(target.querySelector('.reader-shell')).toBeNull());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(target.querySelector('[data-continue-reading]'));
    });
    expect(target.scrollTop).toBe(0);
  });

  it('renders download controls in a wrapping transfer bar before [data-book-actions] and preserves Shift+Tab to [data-download-cancel]', async () => {
    const books = Array.from({ length: 30 }, (_, idx) =>
      createCatalogBook(idx + 1, `Catalog Book ${String(idx + 1).padStart(2, '0')}`),
    );
    await saveServer(server);
    await reconcileBooks(server.id, books);
    installCatalogHttp(books);

    const transferGate = deferred<void>();
    let partialPath = '';
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relativePath = path.replace(/^file:\/\//, '');
      if (!relativePath.startsWith('books/')) return {};
      partialPath = relativePath;
      await transferGate.promise;
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => expect(target.querySelector('[data-book-index="1"]')).not.toBeNull());

    const secondCard = target.querySelector<HTMLElement>('[data-book-index="1"]')!;
    secondCard.querySelector<HTMLButtonElement>('[data-book-open]')!.click();

    await vi.waitFor(() => {
      expect(secondCard.querySelector('[data-download-cancel]')).not.toBeNull();
    });

    const transferBar = secondCard.querySelector<HTMLElement>('[data-card-transfer-bar]')!;
    const cancelBtn = secondCard.querySelector<HTMLButtonElement>('[data-download-cancel]')!;
    const actionsBtn = secondCard.querySelector<HTMLButtonElement>('[data-book-actions]')!;
    expect(transferBar).not.toBeNull();
    expect(transferBar.contains(cancelBtn)).toBe(true);
    expect(transferBar.contains(actionsBtn)).toBe(false);
    // [data-download-cancel] precedes [data-book-actions] in DOM order so Shift+Tab visits it first
    expect(
      Boolean(cancelBtn.compareDocumentPosition(actionsBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Shift+Tab from [data-book-actions] must NOT preventDefault (lets focus move to [data-download-cancel])
    const actionsShiftTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    actionsBtn.dispatchEvent(actionsShiftTab);
    expect(actionsShiftTab.defaultPrevented).toBe(false);

    // Clean up pending download
    cancelBtn.click();
    transferGate.resolve();
    await vi.waitFor(() => expect(target.querySelector('[data-download-cancel]')).toBeNull());
    if (partialPath) {
      await vi.waitFor(() => expect(harness.files.has(partialPath)).toBe(false));
    }
  });

  it('keeps Kavita reachable, skips retries, records download-storage diagnostic, and shows localized disk-full message on OS-PLUG-FLTR-0012', async () => {
    clearDiagnostics();
    const book = {
      ...createCatalogBook(1, 'Heavy Tome'),
      fileSize: 8 * 1_048_576,
      remoteFileSize: 8 * 1_048_576,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValue({
      code: 'OS-PLUG-FLTR-0012',
      message: 'Insufficient storage space on device.',
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('Heavy Tome');
    });

    const actionsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label*="Book actions for Heavy Tome"]',
    );
    expect(actionsBtn).toBeTruthy();
    actionsBtn!.click();
    flushSync();

    const downloadBtn = findButton(target, 'Download for offline');
    expect(downloadBtn).toBeTruthy();
    downloadBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(target.textContent).toContain(
        'Not enough storage space on this device to save this book. Free up space and try again.',
      );
    });

    // Only a single transfer attempt was made (no retry loop).
    expect(
      vi
        .mocked(AppPrivateTransfer.downloadFile)
        .mock.calls.filter(([request]) => request.path.includes('books/')),
    ).toHaveLength(1);
    // Kavita remains reachable (no unreachable/connection failure banner).
    expect(target.textContent).not.toContain(
      'Turnleaf could not connect to Kavita to download this book.',
    );
    expect(target.textContent).not.toContain('Kavita could not be reached.');

    const diagnosticsText = exportDiagnostics({
      appVersion: '0.9.0',
      platform: 'android',
      kavitaVersion: null,
    });
    expect(diagnosticsText).toContain('download-storage');

    // Storage-full failure banner exposes Manage storage, Retry download, and Dismiss actions.
    const failureBanner = target.querySelector<HTMLElement>('[data-banner="download-failure"]');
    expect(failureBanner).toBeTruthy();
    const manageStorageBtn = findButton(failureBanner!, 'Manage storage');
    expect(manageStorageBtn).toBeTruthy();
    expect(findButton(failureBanner!, 'Retry download')).toBeTruthy();
    expect(findButton(failureBanner!, 'Dismiss')).toBeTruthy();

    // Activating Manage storage opens Settings scrolled and focused on #library-settings-storage-title.
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      manageStorageBtn!.focus();
      manageStorageBtn!.click();
      flushSync();

      await vi.waitFor(() => {
        const storageHeading = target.querySelector<HTMLElement>('#library-settings-storage-title');
        expect(storageHeading).toBeTruthy();
        expect(scrollIntoViewSpy).toHaveBeenCalled();
        expect(document.activeElement).toBe(storageHeading);
      });

      const closeSettingsBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Close settings"]',
      );
      expect(closeSettingsBtn).toBeTruthy();
      closeSettingsBtn!.click();
      flushSync();

      await vi.waitFor(() => {
        expect(document.activeElement).toBe(manageStorageBtn);
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }

    // Non-storage failure does not render Manage storage.
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0011',
      message: 'Could not write private target file.',
    });
    const retryBtn = findButton(failureBanner!, 'Retry download');
    retryBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      const updatedBanner = target.querySelector<HTMLElement>('[data-banner="download-failure"]');
      expect(updatedBanner?.textContent).toContain('The file transfer failed.');
      expect(findButton(updatedBanner!, 'Manage storage')).toBeNull();
      expect(findButton(updatedBanner!, 'Retry download')).toBeTruthy();
      expect(findButton(updatedBanner!, 'Dismiss')).toBeTruthy();
    });
  });

  it('displays persisted book sizes on cards, list rows, and BookActions, sorts by File size, and reports Downloaded storage, Cover cache, and Total local storage in Settings', async () => {
    const smallRemote = {
      ...createCatalogBook(1, 'Alpha Novella'),
      series: null,
      fileSize: 512 * 1024,
      remoteFileSize: 512 * 1024,
    };
    const largeDownloaded = {
      ...createCatalogBook(2, 'Beta Omnibus'),
      series: 'Chronicles',
      fileSize: Math.round(5.0 * 1_048_576),
      remoteFileSize: Math.round(5.0 * 1_048_576),
    };
    const mediumRemote = {
      ...createCatalogBook(3, 'Gamma Novel'),
      series: null,
      fileSize: Math.round(2.4 * 1_048_576),
      remoteFileSize: Math.round(2.4 * 1_048_576),
    };

    const epubPath = `books/${largeDownloaded.id.replaceAll(':', '-')}.epub`;
    const downloadedBytes = new Uint8Array(Math.round(5.0 * 1_048_576));
    await clearCoverCache(server.id);
    harness.files.set(epubPath, downloadedBytes);
    harness.files.set(
      `covers/${server.id}/series-1.img`,
      new Uint8Array(Math.round(1.5 * 1_048_576)),
    );
    harness.files.set(
      `covers/${server.id}/series-2.img`,
      new Uint8Array(Math.round(0.5 * 1_048_576)),
    );

    await saveServer(server);
    await reconcileBooks(server.id, [smallRemote, largeDownloaded, mediumRemote]);
    await markDownloaded(largeDownloaded.id, epubPath, downloadedBytes.byteLength);
    installCatalogHttp([smallRemote, largeDownloaded, mediumRemote]);

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('Alpha Novella');
      expect(target.textContent).toContain('Beta Omnibus');
      expect(target.textContent).toContain('Gamma Novel');
    });

    // Grid cards display formatted MB and KB sizes.
    const gridSizes = [...target.querySelectorAll('[data-book-size]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(gridSizes).toContain('512 KB');
    expect(gridSizes).toContain('5.0 MB');
    expect(gridSizes).toContain('2.4 MB');

    // Open More filters and select File size sort -> orders largest to smallest.
    const filtersToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Show library filters"]',
    );
    expect(filtersToggle).toBeTruthy();
    filtersToggle!.click();
    flushSync();

    const sortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    expect(sortSelect).toBeTruthy();
    expect([...sortSelect.options].some((option) => option.value === 'size')).toBe(true);
    sortSelect.value = 'size';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const orderedTitles = [...target.querySelectorAll('article[data-book-id] h2')].map((el) =>
      el.textContent?.trim(),
    );
    expect(orderedTitles).toEqual(['Beta Omnibus', 'Gamma Novel', 'Alpha Novella']);

    // Switch to List view and confirm list rows also display formatted sizes.
    const listButton = findButton(target, 'List');
    expect(listButton).toBeTruthy();
    listButton!.click();
    flushSync();
    const listSizes = [...target.querySelectorAll('[data-book-size]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(listSizes).toEqual(['5.0 MB', '2.4 MB', '512 KB']);

    // Open BookActions for Beta Omnibus and verify size is displayed.
    const actionsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label*="Book actions for Beta Omnibus"]',
    );
    expect(actionsBtn).toBeTruthy();
    actionsBtn!.click();
    flushSync();
    expect(target.querySelector('[data-book-actions-size]')?.textContent?.trim()).toBe('5.0 MB');
    target.querySelector<HTMLButtonElement>('button[aria-label="Close book actions"]')?.click();
    flushSync();

    // Open Settings and verify Downloaded storage (5.0 MB), Cover cache (2.0 MB), and Total local storage (7.0 MB).
    openSettings(target);
    await vi.waitFor(() => {
      const storageSection = target.querySelector(
        'section[aria-labelledby="library-settings-storage-title"]',
      );
      expect(storageSection?.textContent).toContain('Downloaded storage');
      expect(storageSection?.textContent).toContain('Cover cache');
      expect(storageSection?.textContent).toContain('Total local storage');
      expect(storageSection?.textContent).toContain('5.0 MB');
      expect(storageSection?.textContent).toContain('2.0 MB');
      expect(storageSection?.textContent).toContain('7.0 MB');
    });

    // Clear cover cache and reopen Settings -> Cover cache updates to 0.0 MB and Total to 5.0 MB.
    const clearCoversBtn = findButton(target, 'Clear cover cache');
    expect(clearCoversBtn).toBeTruthy();
    clearCoversBtn!.click();
    flushSync();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('Cover cache cleared.');
    });

    openSettings(target);
    await vi.waitFor(() => {
      const dds = [
        ...target.querySelectorAll(
          'section[aria-labelledby="library-settings-storage-title"] dl dd',
        ),
      ].map((el) => el.textContent?.trim());
      expect(dds).toEqual(['5.0 MB', '0.0 MB', '5.0 MB']);
    });
  });

  it('refreshes persisted serverIdentityBinding on complete catalog sync after a library rename for an already-bound server', async () => {
    const book = createCatalogBook(1, 'Tehanu');
    const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(initialLibraries),
        libraries: initialLibraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    await reconcileBooks(server.id, [book]);

    installCatalogHttp([book]);
    const baseHandler = harness.httpHandler;
    harness.httpHandler = async (req) => {
      const parsed = new URL(req.url);
      if (parsed.pathname === '/api/Library/libraries') {
        return {
          status: 200,
          headers: {},
          data: [
            { id: 1, name: 'Novels', type: 2 },
            { id: 2, name: 'Light Novels', type: 4 },
          ],
        };
      }
      return baseHandler(req);
    };

    const { target } = await mountLibrary();
    await vi.waitFor(async () => {
      expect(target.textContent).toContain('Tehanu');
      const prefs = await getPreferences(['serverIdentityBinding']);
      const binding = parseServerIdentityBinding(prefs.get('serverIdentityBinding'), server.id);
      expect(binding?.corrupted).toBeUndefined();
      expect(binding?.accountKey).toBe('1:alice');
      expect(binding?.libraries).toEqual([
        { id: 1, name: 'Novels', type: 2 },
        { id: 2, name: 'Light Novels', type: 4 },
      ]);
      expect(binding?.libraryFingerprint).toBe('1:2:novels|2:4:light novels');
    });
  });
});
