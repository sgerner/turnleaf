// @vitest-environment jsdom

import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import type { capSQLiteChanges, capSQLiteSet, capTask } from '@capacitor-community/sqlite';
import { mount, onDestroy, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SyncModule from '../sync/sync';
import type * as ThemesModule from '../themes/themes';

const { DatabaseSync: NativeDatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};

const mocks = vi.hoisted(() => {
  let connected = true;
  let platform: 'web' | 'android' = 'web';
  let sqliteDb: DatabaseSyncType | null = null;
  const networkListeners = new Set<
    (status: { connected: boolean; connectionType?: string }) => void
  >();

  function ensureSqlite(): DatabaseSyncType {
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

  return {
    dbConnection,
    sqlite,
    closeSqlite,
    get connected() {
      return connected;
    },
    get platform() {
      return platform;
    },
    setPlatform(next: 'web' | 'android') {
      platform = next;
    },
    setConnected(next: boolean, notify = false) {
      connected = next;
      if (notify) {
        for (const listener of networkListeners) {
          listener({ connected: next, connectionType: next ? 'wifi' : 'none' });
        }
      }
    },
    emitNetworkEvent(connectedEvent: boolean) {
      for (const listener of networkListeners) {
        listener({ connected: connectedEvent });
      }
    },
    resetListeners() {
      networkListeners.clear();
    },
    networkListeners,
    downloadEpub: vi.fn(),
    verifyDownloadedEpub: vi.fn(),
    deleteDownloadedEpub: vi.fn(),
    cleanupInterruptedEpubDownloads: vi.fn(() => Promise.resolve()),
    cacheCover: vi.fn(() => Promise.reject(new Error('No cover in test'))),
    clearCoverCache: vi.fn(() => Promise.resolve()),
    getBookSeries: vi.fn(),
    getSeriesDetail: vi.fn(),
    getCover: vi.fn(() => Promise.reject(new Error('No cover in test'))),
    getProgress: vi.fn(),
    saveProgress: vi.fn(() => Promise.resolve()),
    flushProgress: vi.fn(),
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.platform !== 'web',
    getPlatform: () => mocks.platform,
    convertFileSrc: (uri: string) => uri,
  },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: vi.fn(async () => {
      await mocks.dbConnection.close();
    }),
  },
  SQLiteConnection: class {
    constructor() {
      return mocks.sqlite;
    }
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: mocks.connected,
      connectionType: mocks.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        _event: string,
        listener: (status: { connected: boolean; connectionType?: string }) => void,
      ) => {
        mocks.networkListeners.add(listener);
        return {
          remove: async () => {
            mocks.networkListeners.delete(listener);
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

vi.mock('../downloads/native-download', () => {
  class EpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
      readonly transportDenied = false,
      readonly timedOut = false,
    ) {
      super('The EPUB transfer failed.');
    }
  }
  return {
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError,
    bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    isServerBookDownloadPath: (path: string, serverId: string) =>
      path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
    resolveCoverCacheKey: (target: unknown) => ({
      fileName: `${String(target)}.img`,
      slotPrefix: null,
      seriesId: 0,
    }),
    listDownloadedEpubs: vi.fn(async () => null),
    clearDownloadedBooks: vi.fn(async () => {}),
    downloadEpub: mocks.downloadEpub,
    verifyDownloadedEpub: mocks.verifyDownloadedEpub,
    deleteDownloadedEpub: mocks.deleteDownloadedEpub,
    cleanupInterruptedEpubDownloads: mocks.cleanupInterruptedEpubDownloads,
    cacheCover: mocks.cacheCover,
    clearCoverCache: mocks.clearCoverCache,
  };
});

vi.mock('../kavita/client', () => {
  class KavitaError extends Error {
    constructor(
      message: string,
      readonly kind: 'network' | 'authentication' | 'server' | 'invalid-response',
      readonly status?: number,
      readonly transportDenied = false,
    ) {
      super(message);
    }
  }
  class KavitaClient {
    constructor(
      readonly baseUrl: string,
      readonly apiKey: string,
    ) {}
    downloadUrl(chapterId: number): string {
      return `${this.baseUrl}/api/Download/chapter?chapterId=${chapterId}`;
    }
    coverUrl(seriesId: number): string {
      return `${this.baseUrl}/api/Series/cover-image?seriesId=${seriesId}`;
    }
    coverUrls(target: unknown): string[] {
      return [`${this.baseUrl}/api/Image/chapter-cover?chapterId=${String(target)}`];
    }
    getBookSeries(signal?: AbortSignal) {
      return mocks.getBookSeries(signal);
    }
    getSeriesDetail(seriesId: number, signal?: AbortSignal) {
      return mocks.getSeriesDetail(seriesId, signal);
    }
    getCover() {
      return mocks.getCover();
    }
    getProgress(chapterId: number, signal?: AbortSignal) {
      return mocks.getProgress(chapterId, signal);
    }
    saveProgress() {
      return mocks.saveProgress();
    }
  }
  return { KavitaClient, KavitaError };
});

vi.mock('../sync/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof SyncModule>();
  return {
    ...actual,
    flushProgress: (...args: Parameters<typeof actual.flushProgress>) =>
      mocks.flushProgress(...args),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['vintage', 'fennec'],
    loadTheme: vi.fn(() => Promise.resolve(true)),
  };
});

let latestReaderProps: {
  readonly bookUrl: string;
  readonly onBack: () => void;
  readonly onRetryDownload?: (() => Promise<void>) | undefined;
} | null = null;

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(
    anchor: Comment,
    props: {
      bookUrl: string;
      onBack: () => void;
      onRetryDownload?: (() => Promise<void>) | undefined;
    },
  ) {
    latestReaderProps = props;
    const container = document.createElement('div');
    const backButton = document.createElement('button');
    backButton.type = 'button';
    backButton.textContent = 'Back to library';
    backButton.addEventListener('click', () => props.onBack());
    container.append(backButton);
    anchor.before(container);
    onDestroy(() => {
      container.remove();
      if (latestReaderProps === props) {
        latestReaderProps = null;
      }
    });
    return {};
  },
}));

import {
  getBooks,
  markDownloaded,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { EpubTransferError } from '../downloads/native-download';
import { KavitaError } from '../kavita/client';
import Library from './Library.svelte';

const server: ServerConfig = {
  id: 'srv-1',
  displayName: 'Home Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

function makeBook(
  overrides: Partial<BookRecord> & { chapterId: number; title: string },
): BookRecord {
  const seriesId = overrides.seriesId ?? overrides.chapterId;
  return {
    id: `${server.id}:${seriesId}:${overrides.chapterId}`,
    serverId: server.id,
    libraryId: 1,
    seriesId,
    volumeId: overrides.chapterId,
    author: 'Author Name',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
    ...overrides,
  };
}

if (typeof Element !== 'undefined' && typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function () {
    const animation = {
      onfinish: null as (() => void) | null,
      cancel: () => {},
      finish: () => {},
      play: () => {},
      pause: () => {},
      reverse: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      finished: Promise.resolve(),
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  };
}

function setupCatalogFromBooks(catalogBooks: BookRecord[]): void {
  mocks.getBookSeries.mockImplementation(async () =>
    catalogBooks.map((book) => ({
      id: book.seriesId,
      libraryId: book.libraryId,
      name: book.title,
      format: 3,
      pages: book.pages,
      pagesRead: book.pagesRead,
      created: book.createdAt,
      latestReadDate: book.lastReadAt ?? '',
      coverImage: null,
    })),
  );
  mocks.getSeriesDetail.mockImplementation(async (seriesId: number) => {
    const book = catalogBooks.find((item) => item.seriesId === seriesId);
    if (!book) {
      return { volumes: [], chapters: [], specials: [], storylineChapters: [], incomplete: false };
    }
    return {
      incomplete: false,
      storylineChapters: [],
      chapters: [],
      specials: [],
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
              summary: '',
              format: 3,
              writers: book.author ? [{ name: book.author }] : [],
              lastReadingProgressUtc: book.lastReadAt,
              files: [{ id: book.chapterId, format: 3, bytes: 4096, extension: '.epub' }],
            },
          ],
        },
      ],
    };
  });
}

let mountedComponent: Record<string, unknown> | null = null;
let host: HTMLDivElement | null = null;

async function flushUi(): Promise<void> {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}

function buttonByText(label: string, root: ParentNode = document): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll('button'));
  return (buttons.find((btn) => btn.textContent?.trim() === label) as HTMLButtonElement) ?? null;
}

async function mountLibrary(
  props: { onServerChange?: (server: ServerConfig, apiKey: string) => void } = {},
) {
  host = document.createElement('div');
  host.className = 'app-stage';
  document.body.appendChild(host);
  mountedComponent = mount(Library, {
    target: host,
    props: {
      server,
      apiKey: 'secret-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: vi.fn(),
      onServerChange: props.onServerChange ?? vi.fn(),
      onServerDeleted: vi.fn(),
    },
  });
  await vi.waitFor(() => {
    expect(host?.textContent).not.toContain('Opening your saved library...');
  });
  await flushUi();
}

beforeEach(async () => {
  const actualSync = await vi.importActual<typeof SyncModule>('../sync/sync');
  if (mocks.platform !== 'web') {
    await resetLocalDatabase();
  }
  mocks.closeSqlite();
  mocks.setPlatform('web');
  window.localStorage.clear();
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: true,
  });
  await resetLocalDatabase();
  await saveServer(server);
  mocks.resetListeners();
  mocks.setConnected(true, false);
  mocks.downloadEpub.mockReset();
  mocks.verifyDownloadedEpub.mockReset();
  mocks.deleteDownloadedEpub.mockReset().mockResolvedValue(undefined);
  mocks.getBookSeries.mockReset();
  mocks.getSeriesDetail.mockReset();
  mocks.getProgress.mockReset().mockResolvedValue({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 0,
  });
  mocks.saveProgress.mockReset().mockResolvedValue(undefined);
  mocks.flushProgress
    .mockReset()
    .mockImplementation((...args: Parameters<typeof actualSync.flushProgress>) =>
      actualSync.flushProgress(...args),
    );
});

afterEach(async () => {
  if (mountedComponent) {
    await unmount(mountedComponent);
    mountedComponent = null;
  }
  host?.remove();
  host = null;
  mocks.closeSqlite();
});

describe('Library download banners, cancellation, and offline guards', () => {
  it('cancels a stalled download on tap and immediately unlocks server and cleanup actions', async () => {
    const stalledBook = makeBook({ chapterId: 1, title: 'Alpha Book' });
    const downloadedBook = makeBook({
      chapterId: 2,
      title: 'Beta Downloaded',
      downloadPath: 'books/srv-1-2-2.epub',
      downloadStatus: 'available',
      fileSize: 8192,
    });
    const thirdBook = makeBook({ chapterId: 3, title: 'Gamma Book' });

    await reconcileBooks(server.id, [stalledBook, downloadedBook, thirdBook]);
    await markDownloaded(downloadedBook.id, 'books/srv-1-2-2.epub', 8192);
    setupCatalogFromBooks([stalledBook, downloadedBook, thirdBook]);

    let capturedSignal: AbortSignal | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          capturedSignal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    const onServerChange = vi.fn();
    await mountLibrary({ onServerChange });

    // Start stalled download of Alpha Book.
    const alphaOpen = document.querySelector<HTMLButtonElement>(
      `[data-book-id="${stalledBook.id}"] [data-book-open]`,
    );
    expect(alphaOpen).not.toBeNull();
    alphaOpen!.click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    const activeBanner = document.querySelector('[data-banner="active-download"]');
    expect(activeBanner?.textContent).toContain('Downloading Alpha Book...');
    const cancelBtn = buttonByText('Cancel', activeBanner!);
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn!.className).toContain('min-h-[44px]');

    // Verify actions are locked while download is active.
    document.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    expect(buttonByText('Change server address')?.disabled).toBe(true);
    expect(buttonByText('Remove all downloaded books')?.disabled).toBe(true);
    document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await flushUi();

    document
      .querySelector<HTMLButtonElement>(
        `[data-book-id="${downloadedBook.id}"] [data-book-actions]`,
      )!
      .click();
    await flushUi();
    buttonByText('Remove download')!.click();
    await flushUi();
    expect(mocks.deleteDownloadedEpub).not.toHaveBeenCalled();
    expect(document.querySelector('#book-actions-error')?.textContent).toContain(
      'Wait for the current download or cleanup to finish before removing a book.',
    );
    document.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
    await flushUi();

    // Tap Cancel.
    cancelBtn!.click();
    await flushUi();

    expect(capturedSignal?.aborted).toBe(true);
    expect(document.querySelector('[data-banner="active-download"]')).toBeNull();
    expect(document.querySelector('[data-banner="status-message"]')?.textContent).toContain(
      'Cancelled download for Alpha Book.',
    );

    // Change server address and Remove all downloaded books are unlocked immediately.
    document.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    expect(buttonByText('Change server address')?.disabled).toBe(false);
    expect(buttonByText('Remove all downloaded books')?.disabled).toBe(false);
    document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await flushUi();

    // Remove download is unlocked immediately.
    document
      .querySelector<HTMLButtonElement>(
        `[data-book-id="${downloadedBook.id}"] [data-book-actions]`,
      )!
      .click();
    await flushUi();
    buttonByText('Remove download')!.click();
    await vi.waitFor(() =>
      expect(mocks.deleteDownloadedEpub).toHaveBeenCalledWith('books/srv-1-2-2.epub'),
    );
    await flushUi();

    // New downloads are unlocked immediately.
    mocks.downloadEpub.mockResolvedValueOnce({
      relativePath: 'books/srv-1-3-3.epub',
      nativeUri: 'file://books/srv-1-3-3.epub',
      webViewUrl: 'web://books/srv-1-3-3.epub',
      size: 4096,
    });
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${thirdBook.id}"] [data-book-actions]`)!
      .click();
    await flushUi();
    const downloadThirdBtn = buttonByText('Download for offline');
    expect(downloadThirdBtn?.disabled).toBe(false);
    downloadThirdBtn!.click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(2));
  });

  it('cancels an active download on disconnect, surfaces Retry download, and keeps it across reconnect', async () => {
    const book = makeBook({ chapterId: 1, title: 'Offline Recovery Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    let capturedSignal: AbortSignal | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          capturedSignal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    await mountLibrary();

    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    const refreshCallsBeforeReconnect = mocks.getBookSeries.mock.calls.length;

    // Drop network connectivity mid-download.
    mocks.setConnected(false, true);
    await flushUi();

    expect(capturedSignal?.aborted).toBe(true);
    expect(document.querySelector('[data-banner="active-download"]')).toBeNull();
    const failureBanner = document.querySelector('[data-banner="download-failure"]');
    expect(failureBanner?.getAttribute('role')).toBe('alert');
    expect(failureBanner?.textContent).toContain('Offline Recovery Book');
    const retryBtnOffline = buttonByText('Retry download', failureBanner!);
    expect(retryBtnOffline).not.toBeNull();
    expect(retryBtnOffline!.disabled).toBe(true);

    // Reconnect to network -> catalog refreshes, but Retry download alert stays visible and enabled.
    mocks.setConnected(true, true);
    await vi.waitFor(() =>
      expect(mocks.getBookSeries.mock.calls.length).toBeGreaterThan(refreshCallsBeforeReconnect),
    );
    await flushUi();

    const failureBannerAfterReconnect = document.querySelector('[data-banner="download-failure"]');
    expect(failureBannerAfterReconnect).not.toBeNull();
    const retryBtnOnline = buttonByText('Retry download', failureBannerAfterReconnect!);
    expect(retryBtnOnline?.disabled).toBe(false);

    // Dismissing clears the alert.
    const dismissBtn = buttonByText('Dismiss', failureBannerAfterReconnect!);
    expect(dismissBtn?.className).toContain('min-h-[44px]');
    dismissBtn!.click();
    await flushUi();
    expect(document.querySelector('[data-banner="download-failure"]')).toBeNull();
  });

  it('clears a failed download alert if the book disappears from Kavita on refresh', async () => {
    const book = makeBook({ chapterId: 1, title: 'Removed Remote Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);
    mocks.downloadEpub.mockRejectedValueOnce(new EpubTransferError(undefined, true, false));

    await mountLibrary();

    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();
    expect(document.querySelector('[data-banner="download-failure"]')).not.toBeNull();

    // Now the book disappears from Kavita and the user refreshes the catalog.
    setupCatalogFromBooks([]);
    document.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-banner="download-failure"]')).toBeNull(),
    );
  });

  it('shows accurate alerts offline for undownloaded and missing-file books without calling downloadEpub', async () => {
    const undownloaded = makeBook({ chapterId: 1, title: 'Remote Only Book' });
    const missingLocal = makeBook({
      chapterId: 2,
      title: 'Missing File Book',
      downloadPath: 'books/srv-1-2-2.epub',
      downloadStatus: 'available',
      fileSize: 4096,
    });
    await reconcileBooks(server.id, [undownloaded, missingLocal]);
    await markDownloaded(missingLocal.id, 'books/srv-1-2-2.epub', 4096);
    setupCatalogFromBooks([undownloaded, missingLocal]);
    mocks.verifyDownloadedEpub.mockResolvedValue(null);

    await mountLibrary();

    // 1. Connectivity drops right before tapping an undownloaded book.
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    mocks.setConnected(false, false);

    const undownloadedOpen = document.querySelector<HTMLButtonElement>(
      `[data-book-id="${undownloaded.id}"] [data-book-open]`,
    )!;
    undownloadedOpen.click();
    await flushUi();

    expect(mocks.downloadEpub).not.toHaveBeenCalled();
    expect(undownloadedOpen.disabled).toBe(true);
    expect(document.querySelector('[data-banner="download-failure"]')?.textContent).toContain(
      'No network connection. Connect to Kavita to download this book.',
    );

    // 2. Tap downloaded book whose local EPUB file is missing while offline.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${missingLocal.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() =>
      expect(mocks.verifyDownloadedEpub).toHaveBeenCalledWith('books/srv-1-2-2.epub'),
    );
    await flushUi();

    expect(mocks.downloadEpub).not.toHaveBeenCalled();
    const alertText = document.querySelector('[data-banner="download-failure"]')?.textContent ?? '';
    expect(alertText).toContain('The downloaded file is missing.');

    const savedBooks = await getBooks(server.id);
    expect(savedBooks.find((item) => item.id === missingLocal.id)?.downloadPath).toBeNull();
  });

  it('renders Mark as read and Retry sync status messages without a stale Retry download button', async () => {
    const book = makeBook({ chapterId: 1, title: 'Sync Check Book' });
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/2!/4/2)', '/body/p[1]', 0.25, 0);
    setupCatalogFromBooks([book]);
    mocks.saveProgress
      .mockRejectedValueOnce(new KavitaError('Offline', 'network'))
      .mockRejectedValueOnce(new KavitaError('Offline', 'network'));

    await mountLibrary();

    // Trigger a download failure.
    mocks.downloadEpub.mockRejectedValueOnce(new EpubTransferError(undefined, true));
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    expect(document.querySelector('[data-banner="download-failure"]')).not.toBeNull();

    // Trigger Retry sync from the pending sync banner.
    const retrySyncBtn = buttonByText('Retry sync');
    expect(retrySyncBtn).not.toBeNull();
    retrySyncBtn!.click();
    await vi.waitFor(() => expect(mocks.flushProgress).toHaveBeenCalled());
    await flushUi();

    const statusBanner = document.querySelector('[data-banner="status-message"]');
    expect(statusBanner?.textContent).toContain('Reading progress synced.');
    expect(buttonByText('Retry download', statusBanner!)).toBeNull();

    // Dismiss the failed download alert, then trigger Mark as read.
    buttonByText('Dismiss', document.querySelector('[data-banner="download-failure"]')!)!.click();
    await flushUi();

    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-actions]`)!
      .click();
    await flushUi();
    buttonByText('Mark as read')!.click();
    await flushUi();
    buttonByText('Mark as read', document.querySelector('[role="alertdialog"]')!)!.click();
    await flushUi();

    const markReadBanner = document.querySelector('[data-banner="status-message"]');
    expect(markReadBanner?.textContent).toContain('Sync Check Book marked as read.');
    expect(buttonByText('Retry download')).toBeNull();
  });

  it('cancels an active download and records a recoverable failure when exiting library into reader', async () => {
    const downloadingBook = makeBook({ chapterId: 1, title: 'In-Flight Book' });
    const readyBook = makeBook({
      chapterId: 2,
      title: 'Ready Local Book',
      downloadPath: 'books/srv-1-2-2.epub',
      downloadStatus: 'available',
      fileSize: 4096,
    });
    await reconcileBooks(server.id, [downloadingBook, readyBook]);
    await markDownloaded(readyBook.id, 'books/srv-1-2-2.epub', 4096);
    setupCatalogFromBooks([downloadingBook, readyBook]);
    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/srv-1-2-2.epub',
      nativeUri: 'file://books/srv-1-2-2.epub',
      webViewUrl: 'web://books/srv-1-2-2.epub',
      size: 4096,
    });

    let capturedSignal: AbortSignal | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          capturedSignal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    await mountLibrary();

    // Start downloading Book 1.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${downloadingBook.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    // Open already-downloaded Book 2 -> exits library view into Reader.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${readyBook.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(buttonByText('Back to library')).not.toBeNull());
    expect(capturedSignal?.aborted).toBe(true);

    // Return to library -> recoverable failure alert for Book 1 is surfaced.
    buttonByText('Back to library')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-banner="download-failure"]')).not.toBeNull(),
    );
    const failureBanner = document.querySelector('[data-banner="download-failure"]')!;
    expect(failureBanner.textContent).toContain('In-Flight Book');
    expect(buttonByText('Retry download', failureBanner)).not.toBeNull();
  });

  it('cancels an active download when the library view unmounts', async () => {
    const book = makeBook({ chapterId: 1, title: 'Unmount Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    let capturedSignal: AbortSignal | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          capturedSignal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));

    await unmount(mountedComponent!);
    mountedComponent = null;
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('confirms networkStatusChange disconnects with Network.getStatus before cancelling an active download or latching offline', async () => {
    mocks.setPlatform('android');
    await resetLocalDatabase();
    await saveServer(server);
    const book = makeBook({ chapterId: 1, title: 'Dual Radio Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    let capturedSignal: AbortSignal | undefined;
    let resolveDownload: ((value: unknown) => void) | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((resolve, reject) => {
          capturedSignal = options?.signal;
          resolveDownload = resolve;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    // Android NetworkPlugin.onLost(cellular) emits connected=false while Wi-Fi remains connected in getStatus().
    mocks.setConnected(true, false);
    mocks.emitNetworkEvent(false);
    await flushUi();

    expect(capturedSignal?.aborted).toBe(false);
    expect(document.querySelector('[data-banner="active-download"]')).not.toBeNull();
    expect(document.querySelector('[data-banner="download-failure"]')).toBeNull();

    resolveDownload?.({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
    });
    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
    });
    await vi.waitFor(() => expect(buttonByText('Back to library')).not.toBeNull());
  });

  it('flushes queued reading progress concurrently with catalog refresh on reconnect while keeping a disconnect failure banner actionable', async () => {
    mocks.setPlatform('android');
    await resetLocalDatabase();
    await saveServer(server);
    const book = makeBook({ chapterId: 1, title: 'Queued Sync Book' });
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '//body/h1[1]', 0.5, 1);
    setupCatalogFromBooks([book]);

    mocks.downloadEpub.mockImplementationOnce(
      (
        _url: string,
        _key: string,
        _bookId: string,
        _onProgress?: unknown,
        _serverOrigin?: string,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));

    // Confirm real disconnect -> download cancels into failure alert while device goes offline.
    mocks.setConnected(false, true);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-banner="download-failure"]')?.textContent).toContain(
        'Connection lost while downloading Queued Sync Book.',
      ),
    );
    expect(buttonByText('Retry download')?.disabled).toBe(true);

    const callOrder: string[] = [];
    let resolveCatalog: ((value: unknown[]) => void) | undefined;
    mocks.flushProgress.mockClear().mockImplementation(async () => {
      callOrder.push('flushProgress');
    });
    mocks.getBookSeries.mockClear().mockImplementation(
      () =>
        new Promise((resolve) => {
          callOrder.push('getBookSeries:start');
          resolveCatalog = resolve;
        }),
    );

    // Reconnect with a trailing false cellular onLost event while Wi-Fi is connected.
    mocks.setConnected(true, false);
    mocks.emitNetworkEvent(false);

    // flushProgress must start and finish without waiting for getBookSeries to resolve.
    await vi.waitFor(() => {
      expect(mocks.flushProgress).toHaveBeenCalledTimes(1);
      expect(mocks.getBookSeries).toHaveBeenCalledTimes(1);
    });
    expect(callOrder).toContain('flushProgress');
    expect(callOrder).toContain('getBookSeries:start');
    expect(document.querySelector('[data-banner="download-failure"]')?.textContent).toContain(
      'Connection lost while downloading Queued Sync Book.',
    );
    expect(buttonByText('Retry download')?.disabled).toBe(false);

    resolveCatalog?.([
      {
        id: book.seriesId,
        libraryId: book.libraryId,
        name: book.title,
        format: 3,
        pages: book.pages,
        pagesRead: book.pagesRead,
        created: book.createdAt,
        latestReadDate: book.lastReadAt ?? '',
        coverImage: null,
      },
    ]);
    await flushUi();
    expect(document.querySelector('[data-banner="download-failure"]')?.textContent).toContain(
      'Connection lost while downloading Queued Sync Book.',
    );
  });

  it('does not delete a replacement download or show ready-offline when cancelled as downloadEpub settles', async () => {
    const book = makeBook({ chapterId: 1, title: 'Late Settlement Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    let resolveFirstDownload: ((value: unknown) => void) | undefined;
    let resolveSecondDownload: ((value: unknown) => void) | undefined;
    mocks.downloadEpub
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstDownload = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondDownload = resolve;
          }),
      );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    const activeBanner = document.querySelector('[data-banner="active-download"]');
    buttonByText('Cancel', activeBanner!)!.click();
    await flushUi();
    expect(document.querySelector('[data-banner="status-message"]')?.textContent).toContain(
      'Cancelled download for Late Settlement Book.',
    );

    // Immediately start a replacement download for the same book before the first promise settles.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(2));

    // Late resolution of the cancelled first attempt passes its ownerToken to deleteDownloadedEpub
    // (which only deletes uncommitted predecessors) and never emits ready offline.
    resolveFirstDownload?.({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
      ownerToken: 1,
    });
    await flushUi();
    expect(mocks.deleteDownloadedEpub).toHaveBeenCalledExactlyOnceWith('books/srv-1-1-1.epub', 1);
    expect(document.body.textContent).not.toContain('Late Settlement Book is ready offline.');

    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
    });
    resolveSecondDownload?.({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
      ownerToken: 2,
    });
    await vi.waitFor(() => expect(buttonByText('Back to library')).not.toBeNull());
  });

  it('passes serverOrigin to downloadEpub and surfaces redirect KavitaError on the decoupled failure alert', async () => {
    const book = makeBook({ chapterId: 1, title: 'Redirect Guard Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    mocks.downloadEpub.mockRejectedValueOnce(
      new KavitaError(
        'Kavita redirected to a different server. Update the saved address to its final address.',
        'server',
        302,
      ),
    );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    expect(mocks.downloadEpub.mock.calls[0]?.[4]).toBe('https://kavita.example');
    expect(mocks.downloadEpub.mock.calls[0]?.[5]).toMatchObject({
      signal: expect.any(AbortSignal),
      preserveExistingOnAbort: false,
    });
    const failureBanner = document.querySelector('[data-banner="download-failure"]');
    expect(failureBanner?.getAttribute('role')).toBe('alert');
    expect(failureBanner?.textContent).toContain('Kavita redirected to a different server.');
    expect(document.querySelector('[data-banner="status-message"]')).toBeNull();
  });

  it('claims download ownership synchronously before async network checks settle to prevent concurrent transfers', async () => {
    const firstBook = makeBook({ chapterId: 1, title: 'First Tap Book' });
    const secondBook = makeBook({ chapterId: 2, title: 'Second Tap Book' });
    await reconcileBooks(server.id, [firstBook, secondBook]);
    setupCatalogFromBooks([firstBook, secondBook]);

    await mountLibrary();

    let resolveTransfer: ((value: unknown) => void) | undefined;
    mocks.downloadEpub.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTransfer = resolve;
        }),
    );
    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
    });

    // Tap both books synchronously in the same tick before await networkAvailable() settles.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${firstBook.id}"] [data-book-open]`)!
      .click();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${secondBook.id}"] [data-book-open]`)!
      .click();
    await flushUi();

    expect(mocks.downloadEpub).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-banner="active-download"]')?.textContent).toContain(
      'Downloading First Tap Book...',
    );
    expect(document.querySelector('[data-banner="status-message"]')?.textContent).toContain(
      'A book is already downloading or being cleaned up.',
    );

    resolveTransfer?.({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
      ownerToken: 1,
    });
    await vi.waitFor(() => expect(buttonByText('Back to library')).not.toBeNull());
    expect(mocks.downloadEpub).toHaveBeenCalledTimes(1);
  });

  it('rolls back file and database state when cancelled after downloadEpub even if a replacement download fails', async () => {
    const book = makeBook({ chapterId: 1, title: 'Rollback Race Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    let resolveFirstDownload: ((value: unknown) => void) | undefined;
    let rejectSecondDownload: ((reason: unknown) => void) | undefined;
    mocks.downloadEpub
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstDownload = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSecondDownload = reject;
          }),
      );

    await mountLibrary();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(1));
    await flushUi();

    // Cancel first download, then immediately start a second download that later fails.
    buttonByText('Cancel', document.querySelector('[data-banner="active-download"]')!)!.click();
    await flushUi();
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(mocks.downloadEpub).toHaveBeenCalledTimes(2));

    resolveFirstDownload?.({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'web://books/srv-1-1-1.epub',
      size: 4096,
      ownerToken: 1,
    });
    await flushUi();
    expect(mocks.deleteDownloadedEpub).toHaveBeenCalledExactlyOnceWith('books/srv-1-1-1.epub', 1);

    rejectSecondDownload?.(new EpubTransferError(503, false, false));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-banner="download-failure"]')?.textContent).toContain(
        'HTTP 503',
      ),
    );
    const savedBooks = await getBooks(server.id);
    expect(savedBooks.find((item) => item.id === book.id)?.downloadPath).toBeNull();
  });

  it('surfaces decoupled download failure details from Reader onRetryDownload instead of stale status messages', async () => {
    mocks.setPlatform('android');
    await resetLocalDatabase();
    await saveServer(server);
    const book = makeBook({ chapterId: 1, title: 'Reader Retry Book' });
    await reconcileBooks(server.id, [book]);
    setupCatalogFromBooks([book]);

    mocks.downloadEpub.mockResolvedValueOnce({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/srv-1-1-1.epub',
      size: 4096,
      ownerToken: 1,
    });
    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/srv-1-1-1.epub',
      size: 4096,
    });

    await mountLibrary();
    // Initial download populates transient status `message` ("Reader Retry Book is ready offline.").
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-actions]`)!
      .click();
    await flushUi();
    buttonByText('Download for offline', document.querySelector('[role="dialog"]')!)!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-banner="status-message"]')?.textContent).toContain(
        'Reader Retry Book is ready offline.',
      ),
    );

    // Open into Reader; retry download fails with HTTP 503 and must not surface the stale status message.
    document
      .querySelector<HTMLButtonElement>(`[data-book-id="${book.id}"] [data-book-open]`)!
      .click();
    await vi.waitFor(() => expect(latestReaderProps).not.toBeNull());
    expect(latestReaderProps?.onRetryDownload).toBeDefined();

    mocks.downloadEpub.mockRejectedValueOnce(new EpubTransferError(503, false, false));
    await expect(latestReaderProps!.onRetryDownload!()).rejects.toThrow(/HTTP 503/);

    mocks.downloadEpub.mockResolvedValueOnce({
      relativePath: 'books/srv-1-1-1.epub',
      nativeUri: 'file://books/srv-1-1-1.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/srv-1-1-1.epub',
      size: 5120,
      ownerToken: 2,
    });
    await latestReaderProps!.onRetryDownload!();
    await flushUi();
    expect(latestReaderProps?.bookUrl).toBe(
      'https://localhost/_capacitor_file_/books/srv-1-1-1.epub?retry=1',
    );
  });
});
