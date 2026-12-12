// @vitest-environment jsdom

import { flushSync, mount, onDestroy, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as databaseModule from '../database/database';
import {
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { createBackButtonStack } from '../native/back-button';
import {
  LAST_OPEN_BOOK_PREFERENCE_KEY,
  resetLaunchReopenForTests,
} from '../library/reopen-last-book';
import type * as ThemesModule from '../themes/themes';
import Library from './Library.svelte';

let networkConnected = false;

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: networkConnected,
      connectionType: networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

const exitAppMock = vi.fn(async () => undefined);
let backStack = createBackButtonStack({ exitApp: () => void exitAppMock() });

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: () => exitAppMock(),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => undefined),
  clearDownloadedBooks: vi.fn(async () => undefined),
  cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
  deleteDownloadedEpub: vi.fn(async () => undefined),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book.epub', size: 1024 })),
  getCoverCacheStorageBytes: vi.fn(async () => 0),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

const readerLaunchLog: Array<{ bookId: string; initialCfi: string | null }> = [];

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(
    anchor: Comment,
    props: { bookId: string; initialCfi: string | null; onBack: () => void },
  ) {
    readerLaunchLog.push({ bookId: props.bookId, initialCfi: props.initialCfi });
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.readerBack = 'true';
    button.dataset.readerCfi = props.initialCfi ?? '';
    button.textContent = 'Close reader';
    button.addEventListener('click', () => props.onBack());
    anchor.before(button);
    onDestroy(() => button.remove());
  },
}));

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function makeBook(
  overrides: Partial<BookRecord> & Pick<BookRecord, 'id' | 'seriesId' | 'chapterId' | 'title'>,
): BookRecord {
  return {
    serverId: server.id,
    libraryId: 1,
    volumeId: 1,
    author: 'Author',
    series: 'Series',
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: 'books/book.epub',
    downloadStatus: 'available',
    fileSize: 2048,
    ...overrides,
  };
}

describe('Library reopen last book on launch', () => {
  let stage: HTMLDivElement;
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    readerLaunchLog.length = 0;
    resetLaunchReopenForTests();
    exitAppMock.mockClear();
    backStack = createBackButtonStack({ exitApp: () => void exitAppMock() });
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn(() => ({
          matches: false,
          media: '',
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    if (!Element.prototype.animate) {
      Element.prototype.animate = vi.fn(() => ({
        cancel: vi.fn(),
        finish: vi.fn(),
        onfinish: null,
        oncancel: null,
        finished: Promise.resolve(),
      })) as unknown as typeof Element.prototype.animate;
    }

    stage = document.createElement('div');
    stage.className = 'app-stage';
    target = document.createElement('div');
    stage.appendChild(target);
    document.body.appendChild(stage);

    await saveServer(server);
  });

  afterEach(() => {
    if (instance) {
      void unmount(instance);
      instance = null;
    }
    stage.remove();
    vi.restoreAllMocks();
  });

  async function mountLibrary(): Promise<void> {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'api-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: () => {},
        onModeChange: () => {},
        onApiKeyChange: () => {},
        onServerChange: () => {},
        onServerDeleted: () => {},
        registerBackHandler: backStack.register,
      },
    });
    flushSync();
    await vi.waitFor(
      () => {
        // A reopened book can replace the library view before the shelves render.
        expect(
          target.querySelector('[role="group"][aria-label="Library shelves"], [data-reader-back]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );
  }

  const book = makeBook({
    id: 'server-1:1:10',
    seriesId: 10,
    chapterId: 10,
    title: 'Thinking in Systems',
    downloadPath: 'books/systems.epub',
  });

  async function storedLastOpenBook(): Promise<string | undefined> {
    return (await databaseModule.getPreferences([LAST_OPEN_BOOK_PREFERENCE_KEY])).get(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
    );
  }

  it('reopens a book left open when the app was closed, and forgets it after a normal close', async () => {
    await reconcileBooks(server.id, [book]);
    await setPreference(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
      JSON.stringify({ v: 1, serverId: server.id, bookId: book.id }),
    );

    await mountLibrary();
    await vi.waitFor(() => expect(readerLaunchLog.map((entry) => entry.bookId)).toEqual([book.id]));

    target.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    flushSync();
    await vi.waitFor(async () => expect(await storedLastOpenBook()).toBe(''));

    // A later mount in the same launch never reopens.
    await setPreference(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
      JSON.stringify({ v: 1, serverId: server.id, bookId: book.id }),
    );
    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readerLaunchLog).toHaveLength(1);
  }, 20_000);

  it('preserves the resume target when its remote book is unavailable offline', async () => {
    const remoteBook = makeBook({
      id: 'server-1:1:11',
      seriesId: 11,
      chapterId: 11,
      title: 'Remote book',
      downloadPath: null,
      downloadStatus: 'none',
    });
    await reconcileBooks(server.id, [remoteBook]);
    const record = JSON.stringify({ v: 1, serverId: server.id, bookId: remoteBook.id });
    await setPreference(LAST_OPEN_BOOK_PREFERENCE_KEY, record);
    await mountLibrary();
    expect(readerLaunchLog).toEqual([]);
    expect(await storedLastOpenBook()).toBe(record);
  });

  it('stays in the library when the setting is off or the book is gone', async () => {
    await reconcileBooks(server.id, [book]);
    await setPreference(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
      JSON.stringify({ v: 1, serverId: server.id, bookId: 'server-1:1:999' }),
    );
    await mountLibrary();
    await vi.waitFor(async () => expect(await storedLastOpenBook()).toBe(''));
    expect(readerLaunchLog).toEqual([]);

    resetLaunchReopenForTests();
    await setPreference(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
      JSON.stringify({ v: 1, serverId: server.id, bookId: book.id }),
    );
    await setPreference('reopenLastBook', 'false');
    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readerLaunchLog).toEqual([]);
  }, 20_000);
  it('clears the last open book at a launch with reopen off so a later launch does not reopen it', async () => {
    await reconcileBooks(server.id, [book]);
    // Launch 1: the app was killed mid-book while "Reopen the last book" was off.
    await setPreference(
      LAST_OPEN_BOOK_PREFERENCE_KEY,
      JSON.stringify({ v: 1, serverId: server.id, bookId: book.id }),
    );
    await setPreference('reopenLastBook', 'false');
    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readerLaunchLog).toEqual([]);

    // The reader stays in the library (never opens a book), turns the setting on...
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const toggle = await vi.waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>(
        '[data-setting="reopen-last-book"]',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    toggle.click();
    flushSync();
    await vi.waitFor(async () =>
      expect((await databaseModule.getPreferences(['reopenLastBook'])).get('reopenLastBook')).toBe(
        'true',
      ),
    );

    // ...and closes the app from the library. Launch 2 must not jump into a book that was not
    // open when the app last closed.
    resetLaunchReopenForTests();
    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readerLaunchLog).toEqual([]);
  }, 20_000);
});
