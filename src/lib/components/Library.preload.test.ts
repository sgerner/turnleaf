// @vitest-environment jsdom

import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord, ServerConfig } from '../database/database';
import type { KavitaProgress } from '../kavita/types';
import type * as NativeDownloadModule from '../downloads/native-download';
import { returnStackPreferenceKey } from '../reader/bookmarks';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};

function createInlineSqliteAdapter(db: DatabaseSyncType) {
  let open = true;
  return {
    async open() {
      open = true;
    },
    async close() {
      if (open) db.close();
      open = false;
    },
    async isDBOpen() {
      return { result: open };
    },
    async getVersion() {
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    },
    async execute(statements: string, transaction = true) {
      if (!transaction) {
        db.exec(statements);
        return { changes: { changes: 0 } };
      }
      db.exec('BEGIN');
      try {
        for (const raw of statements.split(';\n')) {
          const stmt = raw.trim();
          if (stmt) db.exec(stmt.endsWith(';') ? stmt : `${stmt};`);
        }
        db.exec('COMMIT');
        return { changes: { changes: 0 } };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async run(statement: string, values: unknown[] = []) {
      const res = db.prepare(statement).run(...(values as SQLInputValue[]));
      return { changes: { changes: Number(res.changes ?? 0) } };
    },
    async query(statement: string, values: unknown[] = []) {
      const rows = db.prepare(statement).all(...(values as SQLInputValue[])) as Record<
        string,
        unknown
      >[];
      return { values: rows };
    },
    async executeSet(tasks: capSQLiteSet[], transaction = true) {
      let changes = 0;
      if (transaction) db.exec('BEGIN');
      try {
        for (const task of tasks) {
          const res = db.prepare(task.statement!).run(...((task.values ?? []) as SQLInputValue[]));
          changes += Number(res.changes ?? 0);
        }
        if (transaction) db.exec('COMMIT');
        return { changes: { changes } };
      } catch (err) {
        if (transaction) db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const hooks = vi.hoisted(() => ({
  nativeSqlite: false,
  sqliteDb: null as DatabaseSyncType | null,
  sqliteAdapter: null as ReturnType<typeof createInlineSqliteAdapter> | null,
  readerLoads: 0,
  readerGate: null as Promise<void> | null,
  verifyGate: null as Promise<{ webViewUrl: string; size: number }> | null,
  progressGate: null as Promise<KavitaProgress | null> | null,
  progressResponse: null as KavitaProgress | null,
  lastReaderProps: null as Record<string, unknown> | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => hooks.nativeSqlite,
    getPlatform: () => (hooks.nativeSqlite ? 'android' : 'web'),
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    isDatabase: async () => ({ result: hooks.sqliteDb !== null }),
  },
  SQLiteConnection: class MockSQLiteConnection {
    async checkConnectionsConsistency() {
      return { result: false };
    }
    async isConnection() {
      return { result: hooks.sqliteAdapter !== null };
    }
    async retrieveConnection() {
      return hooks.sqliteAdapter!;
    }
    async createConnection() {
      if (!hooks.sqliteDb) hooks.sqliteDb = new DatabaseSync(':memory:');
      hooks.sqliteAdapter = createInlineSqliteAdapter(hooks.sqliteDb);
      return hooks.sqliteAdapter;
    }
    async closeConnection() {
      if (hooks.sqliteAdapter) await hooks.sqliteAdapter.close();
      hooks.sqliteAdapter = null;
      hooks.sqliteDb = null;
    }
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Local Kavita',
  baseUrl: 'https://kavita.example.com',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const downloadedBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 10,
  chapterId: 10,
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
  descriptionHtml: null,
  format: 'epub',
  pages: 300,
  pagesRead: 30,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/server-1/10.epub',
  downloadStatus: 'downloaded',
  fileSize: 2048,
};

describe('Library parallel reader preload', () => {
  let target: HTMLDivElement;
  let cleanupMount: (() => Promise<void>) | null = null;
  let originalAnimate: typeof Element.prototype.animate | undefined;

  beforeEach(async () => {
    vi.resetModules();
    hooks.nativeSqlite = false;
    if (hooks.sqliteDb) {
      hooks.sqliteDb.close();
      hooks.sqliteDb = null;
    }
    hooks.sqliteAdapter = null;
    hooks.readerLoads = 0;
    hooks.readerGate = null;
    hooks.verifyGate = null;
    hooks.progressGate = null;
    hooks.progressResponse = null;
    hooks.lastReaderProps = null;
    window.localStorage.clear();

    originalAnimate = Element.prototype.animate;
    Element.prototype.animate = (() => {
      const animation = {
        onfinish: null as (() => void) | null,
        cancel() {},
        finish() {
          animation.onfinish?.();
        },
      };
      queueMicrotask(() => animation.onfinish?.());
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;

    vi.doMock('../kavita/client', () => ({
      KavitaError: class KavitaError extends Error {
        kind = 'network';
        status?: number;
      },
      KavitaClient: class MockKavitaClient {
        coverUrl = (seriesId: number) => `https://kavita.example.com/cover/${seriesId}`;
        coverUrls = (coverKey: string) => [`https://kavita.example.com/cover/${coverKey}`];
        getCover = async () => new Blob(['cover']);
        getBookLibraries = async () => [{ id: 1, name: 'Books', type: 2 }];
        getAllSeriesForLibrary = async () => [
          {
            id: 1,
            libraryId: 1,
            name: downloadedBook.title,
            format: 3,
            pages: downloadedBook.pages,
            pagesRead: downloadedBook.pagesRead,
            created: downloadedBook.createdAt,
            latestReadDate: downloadedBook.lastReadAt,
          },
        ];
        getSeriesDetail = async () => ({
          volumes: [
            {
              id: 10,
              number: 1,
              name: '1',
              pages: downloadedBook.pages,
              pagesRead: downloadedBook.pagesRead,
              chapters: [
                {
                  id: 10,
                  range: '1',
                  titleName: downloadedBook.title,
                  pages: downloadedBook.pages,
                  pagesRead: downloadedBook.pagesRead,
                  files: [{ id: 100, format: 3, bytes: 2048 }],
                },
              ],
            },
          ],
          storylineChapters: [],
          chapters: [],
        });
        getSeriesMetadata = async () => ({
          summary: '',
          writers: [{ name: downloadedBook.author }],
        });
        saveProgress = async () => undefined;
        getProgress = async () =>
          hooks.progressGate ??
          hooks.progressResponse ?? {
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 10,
            pageNum: 30,
            bookScrollId: null,
          };
      },
    }));

    vi.doMock('../downloads/native-download', async (importOriginal) => {
      const actual = await importOriginal<typeof NativeDownloadModule>();
      return {
        ...actual,
        listDownloadedEpubs: vi.fn(async () => [
          { relativePath: downloadedBook.downloadPath!, size: downloadedBook.fileSize! },
        ]),
        verifyDownloadedEpub: vi.fn(
          async () => hooks.verifyGate ?? { webViewUrl: 'blob:test-book', size: 1024 },
        ),
      };
    });

    vi.doMock('./Reader.svelte', async () => {
      hooks.readerLoads += 1;
      await hooks.readerGate;
      return {
        default: function MockReader(anchor: Comment, props: Record<string, unknown>) {
          hooks.lastReaderProps = props;
          const marker = document.createElement('div');
          marker.setAttribute('data-testid', 'mock-reader');
          marker.textContent = 'Mock Reader Ready';
          anchor.before(marker);
          return {};
        },
      };
    });

    vi.stubGlobal('scrollBy', () => {});
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const database = await import('../database/database');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [downloadedBook]);
    await database.markDownloaded(
      downloadedBook.id,
      downloadedBook.downloadPath!,
      downloadedBook.fileSize!,
    );

    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (cleanupMount) {
      await cleanupMount();
      cleanupMount = null;
    }
    if (hooks.sqliteDb) {
      hooks.sqliteDb.close();
      hooks.sqliteDb = null;
    }
    hooks.sqliteAdapter = null;
    hooks.nativeSqlite = false;
    if (originalAnimate) {
      Element.prototype.animate = originalAnimate;
    } else {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
    target.remove();
    vi.unstubAllGlobals();
  });

  async function mountLibrary(registerBackHandler?: (handler: () => boolean) => () => void) {
    const svelte = await import('svelte');
    const { default: Library } = await import('./Library.svelte');
    const instance = svelte.mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: () => {},
        onModeChange: () => {},
        onApiKeyChange: () => {},
        onServerChange: () => {},
        onServerDeleted: () => {},
        ...(registerBackHandler ? { registerBackHandler } : {}),
      },
    });
    cleanupMount = () => svelte.unmount(instance);
    return async function flushAsync(turns = 10): Promise<void> {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
      svelte.flushSync();
    };
  }

  it('starts Reader.svelte import before file verification and progress checks finish, without re-importing on render', async () => {
    const verifyDeferred = deferred<{ webViewUrl: string; size: number }>();
    const progressDeferred = deferred<null>();
    hooks.verifyGate = verifyDeferred.promise;
    hooks.progressGate = progressDeferred.promise;

    const flushAsync = await mountLibrary();
    await flushAsync(12);

    expect(hooks.readerLoads).toBe(0);

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    await flushAsync(6);

    // Reader chunk import must already be in flight while verifyDownloadedEpub and getProgress are still blocked.
    expect(hooks.readerLoads).toBe(1);
    expect(target.querySelector('[data-testid="mock-reader"]')).toBeNull();

    verifyDeferred.resolve({ webViewUrl: 'blob:verified-epub', size: 2048 });
    progressDeferred.resolve(null);
    await flushAsync(14);

    expect(hooks.readerLoads).toBe(1);
    expect(target.querySelector('[data-testid="mock-reader"]')).not.toBeNull();
  });

  it('resets the cached Reader.svelte promise on import failure so reopening retries the import', async () => {
    const readerDeferred = deferred<void>();
    hooks.readerGate = readerDeferred.promise;

    const flushAsync = await mountLibrary();
    await flushAsync(12);

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    await flushAsync(12);

    expect(hooks.readerLoads).toBe(1);
    expect(target.textContent).toContain('Opening reader…');

    readerDeferred.reject(new Error('simulated reader chunk load failure'));
    hooks.readerGate = null;
    await flushAsync(12);

    expect(hooks.readerLoads).toBe(1);
    expect(target.textContent).toContain('Turnleaf could not load the reader.');

    const backButton = Array.from(target.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Back to library'),
    );
    expect(backButton).toBeDefined();
    backButton!.click();
    await flushAsync(12);

    const retryOpenButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(retryOpenButton).not.toBeNull();
    retryOpenButton!.click();
    await flushAsync(16);

    expect(hooks.readerLoads).toBe(2);
    expect(target.querySelector('[data-testid="mock-reader"]')).not.toBeNull();
  });

  it('forwards BookRecord author, writers fallback, and distinct series into Reader', async () => {
    const flushAsync = await mountLibrary();
    await flushAsync(12);

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    await flushAsync(16);

    expect(hooks.lastReaderProps).not.toBeNull();
    expect(hooks.lastReaderProps?.title).toBe('The Left Hand of Darkness');
    expect(hooks.lastReaderProps?.author).toBe('Ursula K. Le Guin');
    expect(hooks.lastReaderProps?.series).toBe('Hainish Cycle');
  });

  it('leaves SQLite cfi, sync_queue, and readerReturnStack unchanged when pressing Back while preloadReader awaits', async () => {
    vi.resetModules();
    hooks.nativeSqlite = true;
    const readerDeferred = deferred<void>();
    hooks.readerGate = readerDeferred.promise;
    hooks.progressResponse = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 210,
      bookScrollId: '//body/DocFragment[7]/body/p[4]',
      lastModifiedUtc: '2026-01-05T12:00:00.000Z',
    };

    const database = await import('../database/database');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [downloadedBook]);
    await database.markDownloaded(
      downloadedBook.id,
      downloadedBook.downloadPath!,
      downloadedBook.fileSize!,
    );

    const savedCfi = 'epubcfi(/6/8!/4/2/1:0)';
    const savedReturnStackJson = JSON.stringify([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);

    const backHandlers: Array<() => boolean> = [];
    const flushAsync = await mountLibrary((handler) => {
      backHandlers.push(handler);
      return () => {
        const index = backHandlers.indexOf(handler);
        if (index >= 0) backHandlers.splice(index, 1);
      };
    });
    await flushAsync(16);

    await database.saveLocalProgress(
      downloadedBook,
      savedCfi,
      '//body/DocFragment[4]/body/p[2]',
      0.4,
      3,
    );
    await database.setPreference(returnStackPreferenceKey(downloadedBook.id), savedReturnStackJson);

    const initialSyncQueueRows = hooks
      .sqliteDb!.prepare(
        'SELECT book_id, payload_json, updated_at, revision FROM sync_queue WHERE book_id=?',
      )
      .all(downloadedBook.id);
    expect(initialSyncQueueRows).toHaveLength(1);

    // Open triggers conflict dialog (local unsent progress vs diverged Kavita position)
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    await flushAsync(16);

    expect(target.querySelector('#sync-conflict-title')).not.toBeNull();
    const continueKavitaButton = Array.from(target.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Continue from Kavita'),
    );
    expect(continueKavitaButton).toBeDefined();
    continueKavitaButton!.click();
    await flushAsync(12);

    // preloadReader() is now awaiting
    expect(target.querySelector('[data-reader-opening]')).not.toBeNull();
    expect(target.querySelector('[data-testid="mock-reader"]')).toBeNull();

    // Press Back while preloadReader awaits
    const handled = [...backHandlers].reverse().some((handler) => handler());
    expect(handled).toBe(true);
    await flushAsync(14);

    // Release the pending Reader.svelte import after Back has cancelled the open
    readerDeferred.resolve();
    await flushAsync(14);

    expect(target.querySelector('[data-testid="mock-reader"]')).toBeNull();
    expect(target.querySelector('[data-book-open]')).not.toBeNull();

    // Direct SQLite verification: cfi, sync_queue, and readerReturnStack are completely unchanged
    const readingRow = hooks
      .sqliteDb!.prepare('SELECT cfi, pending_sync FROM reading_state WHERE book_id=?')
      .get(downloadedBook.id) as { cfi: string; pending_sync: number } | undefined;
    expect(readingRow).toEqual({
      cfi: savedCfi,
      pending_sync: 1,
    });
    const afterSyncQueueRows = hooks
      .sqliteDb!.prepare(
        'SELECT book_id, payload_json, updated_at, revision FROM sync_queue WHERE book_id=?',
      )
      .all(downloadedBook.id);
    expect(afterSyncQueueRows).toEqual(initialSyncQueueRows);
    const returnStackRow = hooks
      .sqliteDb!.prepare('SELECT value FROM preferences WHERE key=?')
      .get(returnStackPreferenceKey(downloadedBook.id)) as { value: string } | undefined;
    expect(returnStackRow?.value).toBe(savedReturnStackJson);
  });
});
