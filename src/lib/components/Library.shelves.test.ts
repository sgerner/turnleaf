// @vitest-environment jsdom

import { flushSync, mount, onDestroy, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Network } from '@capacitor/network';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import * as databaseModule from '../database/database';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import * as shelvesModule from '../database/shelves';
import {
  getServerShelves,
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
  saveWantToReadShelf,
} from '../database/shelves';
import {
  createLibraryFingerprint,
  formatAccountIdentityKey,
  serializePendingServerIdentityGate,
  serializeServerIdentityBinding,
} from '../kavita/connection';
import { createBackButtonStack } from '../native/back-button';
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

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(anchor: Comment, props: { onBack: () => void }) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.readerBack = 'true';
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Library offline shelves, filter chips, comboboxes, co-authors, and scroll reset', () => {
  let stage: HTMLDivElement;
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    clearDiagnostics();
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
      Element.prototype.animate = vi.fn(() => {
        let cancelled = false;
        const animation = {
          currentTime: 0,
          effect: null,
          playState: 'finished' as AnimationPlayState,
          onfinish: null as ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null,
          cancel: () => {
            cancelled = true;
            animation.playState = 'idle';
          },
          finish: () => undefined,
        };
        queueMicrotask(() => {
          if (!cancelled) {
            animation.onfinish?.call(
              animation as unknown as Animation,
              new Event('finish') as AnimationPlaybackEvent,
            );
          }
        });
        return animation as unknown as Animation;
      });
    }
    stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 800 });
    target = document.createElement('div');
    stage.appendChild(target);
    document.body.appendChild(stage);
    await saveServer(server);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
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
    target.innerHTML = '';
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-api-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
        registerBackHandler: backStack.register,
      },
    });
    await vi.waitFor(() => {
      expect(target.textContent).not.toContain('Opening your saved library...');
    });
    flushSync();
  }

  function renderedTitles(): string[] {
    return [...target.querySelectorAll('article h2')].map((el) => el.textContent?.trim() ?? '');
  }

  function clickShelf(label: string): void {
    const group = target.querySelector('[role="group"][aria-label="Library shelves"]');
    expect(group).not.toBeNull();
    const inlineButtons = [...group!.querySelectorAll('button')];
    expect(inlineButtons.length).toBeLessThanOrEqual(5);
    const btn = inlineButtons.find((b) => b.textContent?.trim() === label);
    if (btn) {
      btn.click();
      flushSync();
      return;
    }
    const picker = group!.querySelector<HTMLSelectElement>('select[data-shelf-picker]');
    expect(picker).not.toBeNull();
    const option = [...picker!.options].find((opt) => opt.textContent?.trim() === label);
    expect(option).toBeDefined();
    picker!.value = option!.value;
    picker!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
  }

  it('syncs libraries, Want to Read, Reading Lists, and Collections for offline switching, and tolerates optional endpoint errors on older Kavita versions', async () => {
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/Series/v2')) {
        return jsonResponse([
          {
            id: 10,
            libraryId: 1,
            name: 'Dune',
            format: 3,
            pages: 400,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
          },
          {
            id: 20,
            libraryId: 2,
            name: 'Spice Chronicles',
            format: 3,
            pages: 300,
            pagesRead: 0,
            created: '2026-02-01T00:00:00Z',
          },
        ]);
      }
      if (url.includes('/api/Series/series-detail?seriesId=10')) {
        return jsonResponse({
          chapters: [
            {
              id: 100,
              volumeId: 10,
              title: 'Dune',
              titleName: 'Dune',
              pages: 400,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'Frank Herbert' }],
              files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/Series/series-detail?seriesId=20')) {
        return jsonResponse({
          chapters: [
            {
              id: 200,
              volumeId: 20,
              title: 'Neuromancer',
              titleName: 'Neuromancer',
              pages: 300,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'William Gibson' }],
              files: [{ id: 200, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/Library/libraries')) {
        return jsonResponse([
          { id: 1, name: 'Space Opera', type: 2 },
          { id: 2, name: 'Cyberpunk', type: 2 },
        ]);
      }
      if (url.includes('/api/want-to-read/v2')) {
        return jsonResponse([{ id: 20, libraryId: 2, format: 3 }]);
      }
      if (url.includes('/api/ReadingList/lists')) {
        return jsonResponse([{ id: 5, title: 'Starter Pack' }]);
      }
      if (url.includes('/api/ReadingList/items?readingListId=5')) {
        return jsonResponse([
          { order: 0, seriesId: 20, chapterId: 200, seriesFormat: 3 },
          { order: 1, seriesId: 10, chapterId: 100, seriesFormat: 3 },
        ]);
      }
      if (url.includes('/api/Collection')) {
        return jsonResponse([{ id: 8, title: 'Hugo Winners' }]);
      }
      if (url.includes('/api/Series/series-by-collection?collectionId=8')) {
        return jsonResponse([{ id: 10, libraryId: 1, format: 3 }]);
      }
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    await vi.waitFor(async () => {
      const shelves = await getServerShelves(server.id);
      expect(shelves.readingLists).toHaveLength(1);
      expect(shelves.collections).toHaveLength(1);
    });
    flushSync();

    // Go offline and verify switching across every synced shelf works from local data
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    clickShelf('Want to Read (1)');
    expect(renderedTitles()).toEqual(['Neuromancer']);

    clickShelf('Space Opera (1)');
    expect(renderedTitles()).toEqual(['Dune']);

    clickShelf('Cyberpunk (1)');
    expect(renderedTitles()).toEqual(['Neuromancer']);

    clickShelf('List: Starter Pack (2)');
    expect(renderedTitles()).toEqual(['Neuromancer', 'Dune']);

    clickShelf('Collection: Hugo Winners (1)');
    expect(renderedTitles()).toEqual(['Dune']);

    // Now simulate an older Kavita server returning 404/500 on optional shelf endpoints during refresh
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    clearDiagnostics();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/Library/libraries')) {
          return jsonResponse([
            { id: 1, name: 'Space Opera', type: 2 },
            { id: 2, name: 'Cyberpunk', type: 2 },
          ]);
        }
        if (url.includes('/api/Series/v2')) {
          return jsonResponse([
            { id: 10, libraryId: 1, name: 'Dune', format: 3, pages: 400, pagesRead: 0 },
            { id: 20, libraryId: 2, name: 'Spice Chronicles', format: 3, pages: 300, pagesRead: 0 },
          ]);
        }
        if (url.includes('/api/Series/series-detail?seriesId=10')) {
          return jsonResponse({
            chapters: [
              {
                id: 100,
                volumeId: 10,
                title: 'Dune Updated',
                titleName: 'Dune Updated',
                pages: 400,
                pagesRead: 0,
                format: 3,
                writers: [{ name: 'Frank Herbert' }],
                files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/Series/series-detail?seriesId=20')) {
          return jsonResponse({
            chapters: [
              {
                id: 200,
                volumeId: 20,
                title: 'Neuromancer',
                titleName: 'Neuromancer',
                pages: 300,
                pagesRead: 0,
                format: 3,
                writers: [{ name: 'William Gibson' }],
                files: [{ id: 200, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch,
    );

    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    refreshBtn.click();

    await vi.waitFor(() => {
      expect(renderedTitles()).toEqual(['Dune Updated']);
    });

    // Previously synced shelves were preserved despite 404s, and redacted diagnostics were recorded
    const shelvesAfterFallback = await getServerShelves(server.id);
    expect(shelvesAfterFallback.readingLists[0]?.title).toBe('Starter Pack');
    expect(shelvesAfterFallback.collections[0]?.title).toBe('Hugo Winners');

    const log = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(log).toContain('endpoint=/api/want-to-read/v2');
    expect(log).toContain('status=404');
    expect(log).not.toContain('secret-api-key');
    expect(log).not.toContain('kavita.example');
  });

  it('orders Reading List shelves by curated sequence by default, allows manual sort overrides, and sorts Recently added newest-first', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:1:1',
        seriesId: 1,
        chapterId: 1,
        title: 'Zeta First In List',
        author: 'Charlie',
        createdAt: '2026-01-10T00:00:00.000Z',
        lastReadAt: null,
      }),
      makeBook({
        id: 'server-1:2:2',
        seriesId: 2,
        chapterId: 2,
        title: 'Alpha Second In List',
        author: 'Alice',
        createdAt: '2026-05-20T00:00:00.000Z',
        lastReadAt: null,
      }),
      makeBook({
        id: 'server-1:3:3',
        seriesId: 3,
        chapterId: 3,
        title: 'Middle Read Earlier',
        author: 'Bob',
        createdAt: '2026-02-15T00:00:00.000Z',
        lastReadAt: '2026-04-01T00:00:00.000Z',
      }),
    ]);
    await saveReadingListShelves(server.id, [
      {
        id: 7,
        title: 'Chronological Saga',
        promoted: false,
        items: [
          { order: 0, seriesId: 1, chapterId: 1 },
          { order: 1, seriesId: 2, chapterId: 2 },
        ],
      },
    ]);

    await mountLibrary();

    // Selecting the Reading List defaults to curated Reading list order (Zeta before Alpha)
    clickShelf('List: Chronological Saga (2)');
    expect(renderedTitles()).toEqual(['Zeta First In List', 'Alpha Second In List']);

    // Open More filters and override sort order manually within the Reading List
    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();

    const sortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    expect(sortSelect.value).toBe('sequence');

    sortSelect.value = 'title';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(renderedTitles()).toEqual(['Alpha Second In List', 'Zeta First In List']);

    // Switch back to All books and verify Recently added puts unread newest arrivals first
    clickShelf('All books');
    const allSortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    allSortSelect.value = 'added';
    allSortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(renderedTitles()).toEqual([
      'Alpha Second In List',
      'Middle Read Earlier',
      'Zeta First In List',
    ]);
  });

  it('caps mounted combobox items below 50 on a 10,000-book catalog and dismisses open combobox first on Android Back', async () => {
    const largeCatalog: BookRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `server-1:${i + 1}:${i + 1}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: i + 1,
      volumeId: 1,
      chapterId: i + 1,
      title: `Book ${String(i + 1).padStart(5, '0')}`,
      author: `Writer ${String(i + 1).padStart(5, '0')}`,
      writers: [`Writer ${String(i + 1).padStart(5, '0')}`],
      series: `Series ${String(i + 1).padStart(5, '0')}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 1024,
    }));
    await reconcileBooks(server.id, largeCatalog);
    await mountLibrary();

    // Open More filters panel
    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();

    // Even before opening a combobox, only the sort <option> nodes exist
    expect(
      target.querySelectorAll('#library-filter-panel option, #library-filter-panel [role="option"]')
        .length,
    ).toBeLessThanOrEqual(50);

    // Focus/open the Author combobox
    const authorInput = target.querySelector<HTMLInputElement>('#library-author-filter')!;
    expect(authorInput.getAttribute('role')).toBe('combobox');
    authorInput.focus();
    authorInput.click();
    flushSync();

    expect(authorInput.getAttribute('aria-expanded')).toBe('true');
    const mountedAuthorOptions = target.querySelectorAll(
      '#library-author-filter-listbox [role="option"]',
    ).length;
    expect(mountedAuthorOptions).toBe(50);
    const totalMountedOptions = target.querySelectorAll(
      '#library-filter-panel option, #library-filter-panel [role="option"]',
    ).length;
    expect(totalMountedOptions).toBeGreaterThan(5);
    // 50 combobox options plus the 6 sort <option> nodes.
    expect(totalMountedOptions).toBeLessThanOrEqual(56);

    // Type to search for Writer 09999 and select via keyboard ArrowDown / Enter
    authorInput.value = 'Writer 09999';
    authorInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(authorInput.getAttribute('aria-activedescendant')).toBe(
      'library-author-filter-listbox-option-0',
    );
    authorInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    expect(authorInput.getAttribute('aria-expanded')).toBe('false');
    expect(renderedTitles()).toEqual(['Book 09999']);

    // Re-open the Series combobox and verify Android Back closes combobox first without exiting app or closing panel
    const seriesInput = target.querySelector<HTMLInputElement>('#library-series-filter')!;
    seriesInput.focus();
    seriesInput.click();
    flushSync();
    expect(seriesInput.getAttribute('aria-expanded')).toBe('true');

    expect(backStack.dispatch()).toBe(true);
    flushSync();

    expect(seriesInput.getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();
    expect(exitAppMock).not.toHaveBeenCalled();
  });

  it('indexes and matches every co-author individually and filters by writer or series from Book actions', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:10:100',
        seriesId: 10,
        chapterId: 100,
        title: 'Leviathan Wakes',
        author: 'Daniel Abraham, Ty Franck',
        writers: ['Daniel Abraham', 'Ty Franck'],
        series: 'The Expanse',
      }),
      makeBook({
        id: 'server-1:20:200',
        seriesId: 20,
        chapterId: 200,
        title: 'The Long Price',
        author: 'Daniel Abraham',
        writers: ['Daniel Abraham'],
        series: 'Long Price Quartet',
      }),
      makeBook({
        id: 'server-1:30:300',
        seriesId: 30,
        chapterId: 300,
        title: 'Solo Novel',
        author: 'Ursula K. Le Guin',
        writers: ['Ursula K. Le Guin'],
        series: 'Hainish Cycle',
      }),
    ]);

    await mountLibrary();

    // Open Book actions on Leviathan Wakes and tap "Filter by author: Ty Franck"
    const leviathanCard = target.querySelector('article[data-book-id="server-1:10:100"]')!;
    leviathanCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();

    const dialog = document.querySelector('[role="dialog"][aria-labelledby="book-actions-title"]')!;
    const writerButtons = [...dialog.querySelectorAll('button')].map((b) => b.textContent?.trim());
    expect(writerButtons).toContain('Filter by author: Daniel Abraham');
    expect(writerButtons).toContain('Filter by author: Ty Franck');
    expect(writerButtons).toContain('Filter by series: The Expanse');

    const filterTyBtn = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Filter by author: Ty Franck'),
    )!;
    filterTyBtn.click();
    flushSync();

    expect(renderedTitles()).toEqual(['Leviathan Wakes']);

    // Now open Book actions again and tap "Filter by author: Daniel Abraham" -> matches both solo and co-authored books
    target
      .querySelector('article[data-book-id="server-1:10:100"] [data-book-actions]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();

    const dialog2 = document.querySelector(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    [...dialog2.querySelectorAll('button')]
      .find((b) => b.textContent?.includes('Filter by author: Daniel Abraham'))!
      .click();
    flushSync();

    // Clear Ty Franck replacement -> Daniel Abraham matches both The Long Price (Long Price Quartet) and Leviathan Wakes (The Expanse)
    expect(renderedTitles()).toEqual(['The Long Price', 'Leviathan Wakes']);

    // Filter by series from Book actions
    target
      .querySelector('article[data-book-id="server-1:20:200"] [data-book-actions]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();

    const dialog3 = document.querySelector(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    [...dialog3.querySelectorAll('button')]
      .find((b) => b.textContent?.includes('Filter by series: Long Price Quartet'))!
      .click();
    flushSync();

    expect(renderedTitles()).toEqual(['The Long Price']);
  });

  it('lists other books from the same Reading List in Book actions, switches books in place, and pivots to the list shelf', async () => {
    await reconcileBooks(server.id, [
      makeBook({ id: 'server-1:1:1', seriesId: 1, chapterId: 1, title: 'Second Part' }),
      makeBook({ id: 'server-1:2:2', seriesId: 2, chapterId: 2, title: 'First Part' }),
      makeBook({
        id: 'server-1:3:3',
        seriesId: 3,
        chapterId: 3,
        title: 'Third Part',
        pagesRead: 200,
      }),
      makeBook({ id: 'server-1:4:4', seriesId: 4, chapterId: 4, title: 'Standalone' }),
    ]);
    await saveReadingListShelves(server.id, [
      {
        id: 7,
        title: 'Chronological Saga',
        promoted: false,
        items: [
          { order: 0, seriesId: 2, chapterId: 2 },
          { order: 1, seriesId: 1, chapterId: 1 },
          { order: 2, seriesId: 3, chapterId: 3 },
        ],
      },
    ]);

    await mountLibrary();

    const openActions = (bookId: string): Element => {
      const actionsButton = target.querySelector<HTMLButtonElement>(
        `article[data-book-id="${bookId}"] [data-book-actions]`,
      )!;
      actionsButton.focus();
      actionsButton.click();
      flushSync();
      return document.querySelector('[role="dialog"][aria-labelledby="book-actions-title"]')!;
    };

    // A book outside every Reading List has no section.
    let dialog = openActions('server-1:4:4');
    expect(dialog.querySelector('[data-book-actions-reading-lists]')).toBeNull();
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Close book actions"]')!.click();
    flushSync();

    dialog = openActions('server-1:1:1');
    const section = dialog.querySelector('[data-book-actions-reading-list="7"]')!;
    expect(section).not.toBeNull();
    const heading = section.querySelector('h3')!;
    expect(heading.textContent?.trim()).toBe('In reading list: Chronological Saga');
    expect(section.getAttribute('aria-labelledby')).toBe(heading.id);
    expect(section.textContent).toContain('2 of 3');

    const current = section.querySelector('[aria-current="true"]')!;
    expect(current.getAttribute('data-book-actions-reading-list-current')).toBe('server-1:1:1');
    expect(current.textContent).toContain('Second Part');
    const others = [
      ...section.querySelectorAll<HTMLButtonElement>('[data-book-actions-reading-list-book]'),
    ];
    expect(others.map((button) => button.getAttribute('aria-label'))).toEqual([
      'First Part, 1 of 3',
      'Third Part, 3 of 3, completed',
    ]);

    // Tapping a neighbor swaps the sheet to that book without closing it.
    others[1]!.click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.querySelector('#book-actions-title')?.textContent?.trim()).toBe('Third Part');
    });
    dialog = document.querySelector('[role="dialog"][aria-labelledby="book-actions-title"]')!;
    expect(
      dialog
        .querySelector('[aria-current="true"]')
        ?.getAttribute('data-book-actions-reading-list-current'),
    ).toBe('server-1:3:3');
    expect(dialog.textContent).toContain('3 of 3');
    // The tapped button is replaced by the current-book row, so focus must stay in the dialog.
    await vi.waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    // Showing the list closes the sheet and selects the Reading List shelf in curated order.
    const showList = dialog.querySelector<HTMLButtonElement>(
      '[data-book-actions-show-reading-list="7"]',
    )!;
    expect(showList.textContent?.trim()).toBe('Show this list in library');
    expect(showList.getAttribute('aria-describedby')).toBe(
      dialog.querySelector('[data-book-actions-reading-list="7"] h3')!.id,
    );
    showList.click();
    flushSync();
    await vi.waitFor(() => {
      expect(
        document.querySelector('[role="dialog"][aria-labelledby="book-actions-title"]'),
      ).toBeNull();
    });
    await vi.waitFor(() => {
      expect(document.activeElement?.getAttribute('data-filter-chip')).toBe('shelf');
    });
    // The default reading status filter still hides the completed third part.
    expect(renderedTitles()).toEqual(['First Part', 'Second Part']);
    await vi.waitFor(async () => {
      expect((await getPreferences(['libraryShelf'])).get('libraryShelf')).toBe('reading-list:7');
    });
  });

  it('persists shelf, sort, author, and series across remounts, renders removable chips when collapsed, and distinguishes empty states', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:1:1',
        libraryId: 1,
        seriesId: 1,
        chapterId: 1,
        title: 'Foundation',
        author: 'Isaac Asimov',
        writers: ['Isaac Asimov'],
        series: 'Foundation',
        downloadPath: null,
        downloadStatus: 'none',
      }),
      makeBook({
        id: 'server-1:2:2',
        libraryId: 2,
        seriesId: 2,
        chapterId: 2,
        title: 'Parable of the Sower',
        author: 'Octavia E. Butler',
        writers: ['Octavia E. Butler'],
        series: 'Earthseed',
        downloadPath: null,
        downloadStatus: 'none',
      }),
    ]);
    await saveServerLibraries(server.id, [
      { id: 1, name: 'Classics', type: 2 },
      { id: 2, name: 'Modern', type: 2 },
      { id: 3, name: 'Archive', type: 2 },
    ]);
    await saveWantToReadShelf(server.id, []);
    await saveCollectionShelves(server.id, [
      { id: 9, title: 'Award Finalists', promoted: false, seriesIds: [2] },
    ]);

    await mountLibrary();

    // Select shelf, sort, author, and series, then collapse #library-filter-panel
    clickShelf('Modern (1)');
    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();

    const sortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    sortSelect.value = 'added';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const authorInput = target.querySelector<HTMLInputElement>('#library-author-filter')!;
    authorInput.focus();
    authorInput.value = 'Octavia E. Butler';
    authorInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    authorInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    const seriesInput = target.querySelector<HTMLInputElement>('#library-series-filter')!;
    seriesInput.focus();
    seriesInput.value = 'Earthseed';
    seriesInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    seriesInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    // While #library-filter-panel is still open, [data-active-filters-status] announces the true active count
    // (shelf Modern + sort Recently added + author Octavia E. Butler + series Earthseed + Hide completed toggle = 5)
    expect(target.querySelector('[data-active-filters-status]')?.textContent).toContain(
      '5 active filters',
    );

    // Collapse More filters panel -> removable chips appear and announce active count
    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();

    const chipRegion = target.querySelector('[role="region"][aria-label="Active filters"]');
    expect(chipRegion).not.toBeNull();
    expect(chipRegion!.textContent).toContain('Shelf: Modern');
    expect(chipRegion!.textContent).toContain('Sort: Recently added');
    expect(chipRegion!.textContent).toContain('Author: Octavia E. Butler');
    expect(chipRegion!.textContent).toContain('Series: Earthseed');
    expect(target.querySelector('[data-active-filters-status]')?.textContent).toContain(
      '5 active filters',
    );

    // Remount Library.svelte (simulating App.svelte server address edit flow / app restart)
    await mountLibrary();

    const preferences = await getPreferences([
      'libraryShelf',
      'librarySort',
      'libraryAuthor',
      'librarySeries',
    ]);
    expect(Object.fromEntries(preferences)).toMatchObject({
      libraryShelf: 'library:2',
      librarySort: 'added',
      libraryAuthor: 'Octavia E. Butler',
      librarySeries: 'Earthseed',
    });
    expect(renderedTitles()).toEqual(['Parable of the Sower']);

    const remountedChips = target.querySelector('[role="region"][aria-label="Active filters"]')!;
    expect(remountedChips.textContent).toContain('Shelf: Modern');
    expect(remountedChips.textContent).toContain('Sort: Recently added');
    expect(remountedChips.textContent).toContain('Author: Octavia E. Butler');
    expect(remountedChips.textContent).toContain('Series: Earthseed');

    // Toggle Downloaded Only while search is blank -> empty state names active filters instead of claiming search miss
    const filterGroup = target.querySelector('[role="group"][aria-label="Library filters"]')!;
    const downloadedBtn = [...filterGroup.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Downloaded Only'),
    )!;
    downloadedBtn.click();
    flushSync();

    const resultsText = target.querySelector('#library-results')!.textContent ?? '';
    expect(resultsText).not.toContain('No books match your search.');
    expect(resultsText).toContain('No books match active filters:');
    expect(resultsText).toContain('Modern');
    expect(resultsText).toContain('Downloaded Only');
    expect(resultsText).toContain('Author: Octavia E. Butler');

    // Targeted Clear filters keeps shelf Modern and restores Parable of the Sower
    const clearNarrowingBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('#library-results button'),
    ].find((b) => b.textContent?.includes('Clear filters'))!;
    clearNarrowingBtn.click();
    flushSync();
    expect(renderedTitles()).toEqual(['Parable of the Sower']);

    // Empty Want to Read shelf is hidden when zero EPUBs match; Show all books / Clear filters still distinguish empty states
    expect(
      [...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button')].map((b) =>
        b.textContent?.trim(),
      ),
    ).not.toContain('Want to Read');
    clickShelf('All books');
    expect(renderedTitles()).toEqual(['Parable of the Sower', 'Foundation']);

    // Non-empty search miss still shows "No books match your search."
    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'nonexistent-book-xyz';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(target.querySelector('#library-results')?.textContent).toContain(
      'No books match your search.',
    );
  });

  it('resets .app-stage scrollTop to 0 when changing sort, shelf, search, or filters from deep scroll', async () => {
    const manyBooks: BookRecord[] = Array.from({ length: 1_200 }, (_, i) =>
      makeBook({
        id: `server-1:1:${i + 1}`,
        libraryId: i % 2 === 0 ? 1 : 2,
        seriesId: i + 1,
        chapterId: i + 1,
        title: `Book ${String(i + 1).padStart(4, '0')}`,
        author: i % 2 === 0 ? 'Author A' : 'Author B',
        writers: [i % 2 === 0 ? 'Author A' : 'Author B'],
        createdAt: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
      }),
    );
    await reconcileBooks(server.id, manyBooks);
    await saveServerLibraries(server.id, [
      { id: 1, name: 'Shelf One', type: 2 },
      { id: 2, name: 'Shelf Two', type: 2 },
    ]);

    await mountLibrary();

    // Simulate scrolling down to row 1,000 inside .app-stage
    stage.scrollTop = 389_000;
    stage.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(stage.scrollTop).toBe(389_000);

    // Changing sort order to Recently added resets scrollTop to 0
    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();
    const sortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    sortSelect.value = 'added';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(stage.scrollTop).toBe(0);

    // Scroll deep again and switch shelf -> resets scrollTop to 0
    stage.scrollTop = 250_000;
    clickShelf('Shelf One (600)');
    expect(stage.scrollTop).toBe(0);

    // Scroll deep again and apply search -> resets scrollTop to 0
    stage.scrollTop = 180_000;
    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'Book 05';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(stage.scrollTop).toBe(0);

    // Clear search, scroll to row 20, open a downloaded book in Reader, and close Reader -> return scroll position is preserved rather than reset to 0
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    stage.scrollTop = 4_000;
    stage.dispatchEvent(new Event('scroll'));
    flushSync();

    const visibleOpenBtn = target.querySelector<HTMLButtonElement>('article [data-book-open]')!;
    visibleOpenBtn.click();

    await vi.waitFor(() => {
      expect(target.querySelector('[data-reader-back]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();

    await vi.waitFor(() => {
      expect(target.querySelector('#library-results')).not.toBeNull();
    });
    expect(stage.scrollTop).toBeGreaterThan(0);
  });

  it('hides zero-EPUB custom shelves, renders #library-search above a 5-pill bounded shelf switcher, reaches #library-search via skip link, and counts active toggles', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:1:1',
        libraryId: 1,
        seriesId: 1,
        chapterId: 101,
        title: 'Book One',
        author: 'Author One',
        writers: ['Author One'],
      }),
      makeBook({
        id: 'server-1:2:2',
        libraryId: 2,
        seriesId: 2,
        chapterId: 202,
        title: 'Book Two',
        author: 'Author Two',
        writers: ['Author Two'],
      }),
    ]);
    await saveServerLibraries(server.id, [
      { id: 1, name: 'Sci-Fi', type: 2 },
      { id: 2, name: 'Fantasy', type: 2 },
      { id: 3, name: 'Zero EPUB Library', type: 2 },
    ]);
    await saveWantToReadShelf(server.id, [999]); // zero matching EPUB books; Want to Read is hidden
    await saveReadingListShelves(server.id, [
      {
        id: 1,
        title: 'Manga Only List',
        promoted: false,
        items: [{ order: 0, seriesId: 888, chapterId: 888 }],
      },
      {
        id: 2,
        title: 'EPUB List A',
        promoted: false,
        items: [{ order: 0, seriesId: 1, chapterId: 101 }],
      },
      {
        id: 3,
        title: 'EPUB List B',
        promoted: false,
        items: [{ order: 0, seriesId: 2, chapterId: 202 }],
      },
      {
        id: 4,
        title: 'EPUB List C',
        promoted: false,
        items: [{ order: 0, seriesId: 1, chapterId: 101 }],
      },
    ]);
    await saveCollectionShelves(server.id, [
      { id: 10, title: 'Comics Only Collection', promoted: false, seriesIds: [777] },
      { id: 11, title: 'EPUB Collection D', promoted: false, seriesIds: [2] },
    ]);

    await mountLibrary();

    // Skip link reaches #library-search directly
    const skipToSearch = target.querySelector<HTMLAnchorElement>('a[href="#library-search"]');
    expect(skipToSearch).not.toBeNull();
    skipToSearch!.click();
    flushSync();
    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    expect(document.activeElement).toBe(searchInput);

    // #library-search renders above the shelf switcher
    const shelfGroup = target.querySelector<HTMLElement>(
      '[role="group"][aria-label="Library shelves"]',
    )!;
    expect(shelfGroup).not.toBeNull();
    expect(
      Boolean(searchInput.compareDocumentPosition(shelfGroup) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // All books stays count-free; populated shelves show counts; zero-EPUB Want to Read and custom shelves are hidden
    const inlineButtons = [...shelfGroup.querySelectorAll('button')];
    expect(inlineButtons).toHaveLength(5);
    expect(inlineButtons.map((b) => b.textContent?.trim())).toEqual([
      'All books',
      'Sci-Fi (1)',
      'Fantasy (1)',
      'List: EPUB List A (1)',
      'List: EPUB List B (1)',
    ]);

    const shelfPicker = shelfGroup.querySelector<HTMLSelectElement>('select[data-shelf-picker]')!;
    expect(shelfPicker).not.toBeNull();
    const pickerLabels = [...shelfPicker.options].map((opt) => opt.textContent?.trim());
    expect(pickerLabels).toEqual([
      'More shelves (2)',
      'List: EPUB List C (1)',
      'Collection: EPUB Collection D (1)',
    ]);
    expect(shelfGroup.textContent).not.toContain('Want to Read');
    expect(shelfGroup.textContent).not.toContain('Zero EPUB Library');
    expect(shelfGroup.textContent).not.toContain('Manga Only List');
    expect(shelfGroup.textContent).not.toContain('Comics Only Collection');

    // Selecting an overflow shelf from the inline picker filters books and updates active filter count even with panel open
    clickShelf('Collection: EPUB Collection D (1)');
    expect(renderedTitles()).toEqual(['Book Two']);
    expect(shelfPicker.value).toBe('collection:11');

    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();
    // Active shelf (1) + Hide completed toggle (1) = 2 active filters while #library-filter-panel is open
    expect(target.querySelector('[data-active-filters-status]')?.textContent).toContain(
      '2 active filters',
    );

    // Clearing all filters resets active count to No active filters
    target.querySelector<HTMLButtonElement>('button[aria-label="Clear library filters"]')!.click();
    flushSync();
    expect(target.querySelector('[data-active-filters-status]')?.textContent).toContain(
      'No active filters.',
    );

    // Stale Want to Read preference resets to All books when zero EPUBs match
    await setPreference('libraryShelf', 'want-to-read');
    await mountLibrary();
    expect(renderedTitles()).toEqual(['Book One', 'Book Two']);
    expect(
      [...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button')].map((b) =>
        b.textContent?.trim(),
      ),
    ).not.toContain('Want to Read');
    expect((await getPreferences(['libraryShelf'])).get('libraryShelf')).toBe('all');

    // When Want to Read has matching EPUBs, it appears with its EPUB count
    await saveWantToReadShelf(server.id, [1]);
    await mountLibrary();
    expect(
      [...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button')].map((b) =>
        b.textContent?.trim(),
      ),
    ).toContain('Want to Read (1)');
  });

  it('hides zero-EPUB custom shelves, shows compact EPUB counts, ignores non-EPUB/deleted chapters, and skips unchanged or zero-item detail fetches', async () => {
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    let mixedListItemCount = 2;
    let mixedListItems = [
      { order: 0, seriesId: 10, chapterId: 101, seriesFormat: 3 },
      // Positive chapterId referencing a PDF special or deleted chapter in series 10:
      // must NOT pull unlisted EPUB chapter 102 via series fallback.
      { order: 1, seriesId: 10, chapterId: 999, seriesFormat: 3 },
    ];
    const requestedUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/api/Library/libraries')) {
        return jsonResponse([
          { id: 1, name: 'Novels', type: 2 },
          { id: 2, name: 'Light Novels', type: 4 },
          { id: 3, name: 'Empty PDFs', type: 2 },
          { id: 9, name: 'Manga', type: 0 },
        ]);
      }
      if (url.includes('/api/Series/v2')) {
        return jsonResponse([
          {
            id: 10,
            libraryId: 1,
            name: 'Dune Chronicles',
            format: 3,
            pages: 800,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            lastFolderScanned: '2026-01-05T00:00:00Z',
          },
          {
            id: 20,
            libraryId: 2,
            name: 'Ascendance',
            format: 3,
            pages: 300,
            pagesRead: 0,
            created: '2026-01-02T00:00:00Z',
            lastFolderScanned: '2026-01-05T00:00:00Z',
          },
        ]);
      }
      if (url.includes('/api/Series/series-detail?seriesId=10')) {
        return jsonResponse({
          chapters: [
            {
              id: 101,
              volumeId: 10,
              title: 'Dune',
              titleName: 'Dune',
              pages: 400,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'Frank Herbert' }],
              files: [{ id: 101, format: 3, extension: '.epub', bytes: 2048 }],
            },
            {
              id: 102,
              volumeId: 11,
              title: 'Dune Messiah',
              titleName: 'Dune Messiah',
              pages: 400,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'Frank Herbert' }],
              files: [{ id: 102, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/Series/series-detail?seriesId=20')) {
        return jsonResponse({
          chapters: [
            {
              id: 201,
              volumeId: 20,
              title: 'Bookworm Vol. 1',
              titleName: 'Bookworm Vol. 1',
              pages: 300,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'Miya Kazuki' }],
              files: [{ id: 201, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/want-to-read/v2')) {
        return jsonResponse([
          { id: 20, libraryId: 2, format: 3 },
          { id: 99, libraryId: 9, format: 3 },
        ]);
      }
      if (url.includes('/api/ReadingList/lists')) {
        return jsonResponse([
          { id: 5, title: 'Mixed Crossover', promoted: false, itemCount: mixedListItemCount },
          { id: 6, title: 'Manga Only', promoted: true, itemCount: 4 },
          { id: 7, title: 'Empty List', promoted: false, itemCount: 0 },
        ]);
      }
      if (url.includes('/api/ReadingList/items?readingListId=5')) {
        return jsonResponse(mixedListItems);
      }
      if (url.includes('/api/ReadingList/items?readingListId=6')) {
        return jsonResponse([{ order: 0, seriesId: 99, chapterId: 990, seriesFormat: 1 }]);
      }
      if (url.includes('/api/Collection')) {
        return jsonResponse([
          { id: 8, title: 'Hugo Picks', promoted: false, itemCount: 1 },
          { id: 9, title: 'Manga Collection', promoted: false, itemCount: 3 },
          { id: 10, title: 'Empty Collection', promoted: false, itemCount: 0 },
        ]);
      }
      if (url.includes('/api/Series/series-by-collection?collectionId=8')) {
        return jsonResponse([{ id: 10, libraryId: 1, format: 3 }]);
      }
      if (url.includes('/api/Series/series-by-collection?collectionId=9')) {
        return jsonResponse([{ id: 99, libraryId: 9, format: 3 }]);
      }
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    await vi.waitFor(async () => {
      const shelves = await getServerShelves(server.id);
      expect(shelves.readingLists).toHaveLength(3);
      expect(shelves.collections).toHaveLength(3);
    });
    flushSync();

    // Zero-item shelves never issue detail requests
    expect(
      requestedUrls.some((url) => url.includes('/api/ReadingList/items?readingListId=7')),
    ).toBe(false);
    expect(
      requestedUrls.some((url) => url.includes('/api/Series/series-by-collection?collectionId=10')),
    ).toBe(false);

    // Shelf bar keeps All books and Want to Read count-free, shows populated EPUB counts, caps inline pills at 5, and places the 6th shelf in the overflow picker while hiding zero-EPUB custom shelves
    const shelfGroup = target.querySelector('[role="group"][aria-label="Library shelves"]')!;
    const shelfButtons = [...shelfGroup.querySelectorAll('button')];
    const shelfLabels = shelfButtons.map((btn) => btn.textContent?.trim());
    expect(shelfLabels).toEqual([
      'All books',
      'Want to Read (1)',
      'Novels (2)',
      'Light Novels (1)',
      'List: Mixed Crossover (1)',
    ]);
    for (const btn of shelfButtons) {
      expect(btn.className).toContain('min-h-11');
      expect(btn.getAttribute('aria-pressed')).toMatch(/^(true|false)$/);
    }
    const overflowPicker = shelfGroup.querySelector<HTMLSelectElement>(
      'select[data-shelf-picker]',
    )!;
    expect(overflowPicker).not.toBeNull();
    expect([...overflowPicker.options].map((opt) => opt.textContent?.trim())).toEqual([
      'More shelves (1)',
      'Collection: Hugo Picks (2)',
    ]);

    // Selecting List: Mixed Crossover (1) shows only Dune and zero unlisted EPUB volumes (Dune Messiah)
    clickShelf('List: Mixed Crossover (1)');
    expect(renderedTitles()).toEqual(['Dune']);

    // Refresh with unchanged catalog and unchanged shelf summaries -> zero detail requests
    requestedUrls.length = 0;
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();

    await vi.waitFor(() => {
      expect(requestedUrls.some((url) => url.includes('/api/ReadingList/lists'))).toBe(true);
      expect(requestedUrls.some((url) => url.includes('/api/Collection'))).toBe(true);
    });
    await vi.waitFor(() => {
      expect(
        target
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.hasAttribute('disabled'),
      ).toBe(false);
    });
    expect(requestedUrls.some((url) => url.includes('/api/ReadingList/items'))).toBe(false);
    expect(requestedUrls.some((url) => url.includes('/api/Series/series-by-collection'))).toBe(
      false,
    );

    // Updating Mixed Crossover's itemCount from 2 -> 3 re-fetches only readingListId=5 and updates count
    mixedListItemCount = 3;
    mixedListItems = [
      ...mixedListItems,
      { order: 2, seriesId: 10, chapterId: 102, seriesFormat: 3 },
    ];
    requestedUrls.length = 0;
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();

    await vi.waitFor(() => {
      expect(renderedTitles()).toEqual(['Dune', 'Dune Messiah']);
    });
    expect(requestedUrls.filter((url) => url.includes('/api/ReadingList/items')).length).toBe(1);
    expect(
      requestedUrls.some((url) => url.includes('/api/ReadingList/items?readingListId=5')),
    ).toBe(true);
    expect(requestedUrls.some((url) => url.includes('/api/Series/series-by-collection'))).toBe(
      false,
    );
  });

  it('resets stale active shelves and sequence sort on Kavita deletion and reopen while preserving shelves during incomplete sweeps', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:10:101',
        libraryId: 1,
        seriesId: 10,
        volumeId: 10,
        chapterId: 101,
        title: 'Zeta First',
        series: 'Zeta Series',
        createdAt: '2026-01-01T00:00:00Z',
        downloadPath: null,
        downloadStatus: 'none',
      }),
      makeBook({
        id: 'server-1:20:201',
        libraryId: 1,
        seriesId: 20,
        volumeId: 20,
        chapterId: 201,
        title: 'Alpha Second',
        series: 'Alpha Series',
        createdAt: '2026-01-02T00:00:00Z',
        downloadPath: null,
        downloadStatus: 'none',
      }),
    ]);
    await saveServerLibraries(server.id, [{ id: 1, name: 'Novels', type: 2 }]);
    await saveReadingListShelves(server.id, [
      {
        id: 5,
        title: 'Curated Order',
        promoted: false,
        remoteItemCount: 2,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 20, chapterId: 201 },
        ],
      },
    ]);
    await setPreference('libraryShelf', 'reading-list:5');
    await setPreference('librarySort', 'sequence');

    // 1) Incomplete online catalog sweep must NOT clear saved reading-list:5 preference
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    let failSeriesDetail = true;
    let remoteReadingLists = [{ id: 5, title: 'Curated Order', promoted: false, itemCount: 2 }];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/Library/libraries')) {
          return jsonResponse([{ id: 1, name: 'Novels', type: 2 }]);
        }
        if (url.includes('/api/Series/v2')) {
          return jsonResponse([
            { id: 10, libraryId: 1, name: 'Zeta Series', format: 3, pages: 200, pagesRead: 0 },
            { id: 20, libraryId: 1, name: 'Alpha Series', format: 3, pages: 200, pagesRead: 0 },
          ]);
        }
        if (url.includes('/api/Series/series-detail?seriesId=10')) {
          return jsonResponse({
            chapters: [
              {
                id: 101,
                volumeId: 10,
                title: 'Zeta First',
                titleName: 'Zeta First',
                pages: 200,
                pagesRead: 0,
                format: 3,
                files: [{ id: 101, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/Series/series-detail?seriesId=20')) {
          if (failSeriesDetail) {
            return new Response('Server Error', { status: 500 });
          }
          return jsonResponse({
            chapters: [
              {
                id: 201,
                volumeId: 20,
                title: 'Alpha Second',
                titleName: 'Alpha Second',
                pages: 200,
                pagesRead: 0,
                format: 3,
                files: [{ id: 201, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/ReadingList/lists')) {
          return jsonResponse(remoteReadingLists);
        }
        if (url.includes('/api/ReadingList/items?readingListId=5')) {
          return jsonResponse([
            { order: 0, seriesId: 10, chapterId: 101, seriesFormat: 3 },
            { order: 1, seriesId: 20, chapterId: 201, seriesFormat: 3 },
          ]);
        }
        return jsonResponse([]);
      }) as unknown as typeof fetch,
    );

    await mountLibrary();

    await vi.waitFor(() => {
      expect(
        target
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.hasAttribute('disabled'),
      ).toBe(false);
    });
    flushSync();

    const prefsDuringIncomplete = await getPreferences(['libraryShelf', 'librarySort']);
    expect(Object.fromEntries(prefsDuringIncomplete)).toEqual({
      libraryShelf: 'reading-list:5',
      librarySort: 'sequence',
    });
    expect(renderedTitles()).toEqual(['Zeta First', 'Alpha Second']);

    // 2) Deleting Reading List 5 on Kavita and refreshing resets shelf -> all and sequence -> title without #5 pill
    failSeriesDetail = false;
    remoteReadingLists = [];
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();

    await vi.waitFor(async () => {
      const prefsAfterDelete = await getPreferences(['libraryShelf', 'librarySort']);
      expect(Object.fromEntries(prefsAfterDelete)).toEqual({
        libraryShelf: 'all',
        librarySort: 'title',
      });
    });
    flushSync();

    const shelfButtons = [
      ...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button'),
    ];
    expect(shelfButtons.map((b) => b.textContent?.trim())).toEqual(['All books', 'Novels (2)']);
    expect(shelfButtons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(shelfButtons.some((b) => b.textContent?.includes('#'))).toBe(false);
    expect(renderedTitles()).toEqual(['Alpha Second', 'Zeta First']);

    // 3) Reopening offline with a stale deleted Collection preference resets immediately to All books with no #99 pill
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await setPreference('libraryShelf', 'collection:99');
    await mountLibrary();

    await vi.waitFor(async () => {
      const prefsAfterReopen = await getPreferences(['libraryShelf']);
      expect(prefsAfterReopen.get('libraryShelf')).toBe('all');
    });
    const offlineShelfLabels = [
      ...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button'),
    ].map((b) => b.textContent?.trim());
    expect(offlineShelfLabels).toEqual(['All books', 'Novels (2)']);
  });

  it('surfaces Continue reading · Next in list across series boundaries in active Reading List order online and offline', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:10:101',
        seriesId: 10,
        chapterId: 101,
        volumeNumber: 1,
        title: 'Saga Part One',
        series: 'Alpha Series',
        pages: 200,
        pagesRead: 200,
        lastReadAt: '2026-06-01T10:00:00.000Z',
        downloadPath: 'books/part-1.epub',
        downloadStatus: 'available',
      }),
      makeBook({
        id: 'server-1:20:201',
        seriesId: 20,
        chapterId: 201,
        volumeNumber: 1,
        title: 'Bridge Novella',
        series: 'Beta Series',
        pages: 180,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
      }),
      makeBook({
        id: 'server-1:30:301',
        seriesId: 30,
        chapterId: 301,
        volumeNumber: 1,
        title: 'Final Reckoning',
        series: 'Gamma Series',
        pages: 320,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: 'books/part-3.epub',
        downloadStatus: 'available',
      }),
    ]);
    await saveServerLibraries(server.id, [{ id: 1, name: 'Novels', type: 2 }]);
    await saveReadingListShelves(server.id, [
      {
        id: 12,
        title: 'Cross-Series Reading Order',
        promoted: false,
        remoteItemCount: 3,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 20, chapterId: 201 },
          { order: 2, seriesId: 30, chapterId: 301 },
        ],
      },
    ]);

    // Mount offline first: on All books, Alpha Series has no next volume in Series 10 so Continue reading is absent
    await mountLibrary();
    expect(target.textContent).not.toContain('Continue reading');

    // Switch to active Reading List offline: surfaces immediate successor Bridge Novella as Unavailable offline without skipping ahead to Final Reckoning
    clickShelf('List: Cross-Series Reading Order (3)');
    const continueOfflineBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]');
    expect(continueOfflineBtn).not.toBeNull();
    expect(continueOfflineBtn?.textContent).toContain('Continue reading · Next in list');
    expect(continueOfflineBtn?.textContent).toContain('Bridge Novella');
    expect(continueOfflineBtn?.textContent).not.toContain('Final Reckoning');
    expect(continueOfflineBtn?.textContent).toContain('Unavailable offline');
    expect(continueOfflineBtn?.disabled).toBe(true);

    // Now mount online with active Reading List persisted: surfaces item N + 1 (Bridge Novella) enabled with Download to resume
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/Library/libraries')) {
          return jsonResponse([{ id: 1, name: 'Novels', type: 2 }]);
        }
        if (url.includes('/api/Series/v2')) {
          return jsonResponse([
            {
              id: 10,
              libraryId: 1,
              name: 'Alpha Series',
              format: 3,
              pages: 200,
              pagesRead: 200,
              created: '2026-01-01T00:00:00Z',
              lastFolderScanned: '2026-01-01T00:00:00Z',
            },
            {
              id: 20,
              libraryId: 1,
              name: 'Beta Series',
              format: 3,
              pages: 180,
              pagesRead: 0,
              created: '2026-01-01T00:00:00Z',
              lastFolderScanned: '2026-01-01T00:00:00Z',
            },
            {
              id: 30,
              libraryId: 1,
              name: 'Gamma Series',
              format: 3,
              pages: 320,
              pagesRead: 0,
              created: '2026-01-01T00:00:00Z',
              lastFolderScanned: '2026-01-01T00:00:00Z',
            },
          ]);
        }
        if (url.includes('/api/Series/series-detail?seriesId=10')) {
          return jsonResponse({
            chapters: [
              {
                id: 101,
                volumeId: 1,
                minNumber: 1,
                title: 'Saga Part One',
                titleName: 'Saga Part One',
                pages: 200,
                pagesRead: 200,
                lastReadingProgressUtc: '2026-06-01T10:00:00Z',
                format: 3,
                files: [{ id: 101, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/Series/series-detail?seriesId=20')) {
          return jsonResponse({
            chapters: [
              {
                id: 201,
                volumeId: 1,
                minNumber: 1,
                title: 'Bridge Novella',
                titleName: 'Bridge Novella',
                pages: 180,
                pagesRead: 0,
                format: 3,
                files: [{ id: 201, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/Series/series-detail?seriesId=30')) {
          return jsonResponse({
            chapters: [
              {
                id: 301,
                volumeId: 1,
                minNumber: 1,
                title: 'Final Reckoning',
                titleName: 'Final Reckoning',
                pages: 320,
                pagesRead: 0,
                format: 3,
                files: [{ id: 301, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          });
        }
        if (url.includes('/api/ReadingList/lists')) {
          return jsonResponse([
            { id: 12, title: 'Cross-Series Reading Order', promoted: false, itemCount: 3 },
          ]);
        }
        if (url.includes('/api/ReadingList/items?readingListId=12')) {
          return jsonResponse([
            { order: 0, seriesId: 10, chapterId: 101, seriesFormat: 3 },
            { order: 1, seriesId: 20, chapterId: 201, seriesFormat: 3 },
            { order: 2, seriesId: 30, chapterId: 301, seriesFormat: 3 },
          ]);
        }
        return jsonResponse([]);
      }) as unknown as typeof fetch,
    );

    await mountLibrary();
    await vi.waitFor(() => {
      const continueOnlineBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]');
      expect(continueOnlineBtn?.textContent).toContain('Bridge Novella');
      expect(continueOnlineBtn?.textContent).toContain('Download to resume');
      expect(continueOnlineBtn?.disabled).toBe(false);
    });
  });

  it('scopes continuation below the shelf bar, advances Reading Lists across series with a list eyebrow, and shows disabled offline cues without skipping volumes', async () => {
    await reconcileBooks(server.id, [
      makeBook({
        id: 'server-1:10:100:1',
        libraryId: 1,
        seriesId: 10,
        chapterId: 100,
        fileId: 1,
        chapterEpubIndex: 0,
        multiFileChapter: true,
        volumeNumber: 1,
        series: 'Light Novel Saga',
        title: 'Chapter 1 (Part 1)',
        pages: 100,
        pagesRead: 100,
        lastReadAt: '2026-06-03T00:00:00.000Z',
        downloadPath: 'books/ln-part-1.epub',
      }),
      makeBook({
        id: 'server-1:10:100:2',
        libraryId: 1,
        seriesId: 10,
        chapterId: 100,
        fileId: 2,
        chapterEpubIndex: 1,
        multiFileChapter: true,
        volumeNumber: 1,
        series: 'Light Novel Saga',
        title: 'Chapter 1 (Part 2)',
        pages: 100,
        pagesRead: 0,
        downloadPath: 'books/ln-part-2.epub',
      }),
      makeBook({
        id: 'server-1:20:201',
        libraryId: 2,
        seriesId: 20,
        chapterId: 201,
        volumeNumber: 1,
        series: 'Commuter Series',
        title: 'Commuter Volume 1',
        pages: 200,
        pagesRead: 200,
        lastReadAt: '2026-06-02T00:00:00.000Z',
        downloadPath: 'books/commuter-1.epub',
      }),
      makeBook({
        id: 'server-1:20:202',
        libraryId: 2,
        seriesId: 20,
        chapterId: 202,
        volumeNumber: 2,
        series: 'Commuter Series',
        title: 'Commuter Volume 2',
        pages: 200,
        pagesRead: 0,
        downloadPath: null,
        downloadStatus: 'none',
      }),
      makeBook({
        id: 'server-1:20:203',
        libraryId: 2,
        seriesId: 20,
        chapterId: 203,
        volumeNumber: 3,
        series: 'Commuter Series',
        title: 'Commuter Volume 3',
        pages: 200,
        pagesRead: 0,
        downloadPath: 'books/commuter-3.epub',
      }),
      makeBook({
        id: 'server-1:30:301',
        libraryId: 1,
        seriesId: 30,
        chapterId: 301,
        volumeNumber: 1,
        series: 'Crossover Companion',
        title: 'Companion Story',
        pages: 150,
        pagesRead: 0,
        downloadPath: 'books/companion-1.epub',
      }),
    ]);
    await saveServerLibraries(server.id, [
      { id: 1, name: 'Light Novels', type: 2 },
      { id: 2, name: 'Commuter Shelf', type: 2 },
    ]);
    await saveReadingListShelves(server.id, [
      {
        id: 12,
        title: 'Curated Crossover',
        promoted: false,
        remoteItemCount: 2,
        items: [
          { order: 0, seriesId: 20, chapterId: 201 },
          { order: 1, seriesId: 30, chapterId: 301 },
        ],
      },
    ]);

    await mountLibrary();

    // Shelf bar precedes the continuation card in DOM order so switching shelves does not shift shelf pills
    const shelfBar = target.querySelector('[role="group"][aria-label="Library shelves"]')!;
    let continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    expect(shelfBar).not.toBeNull();
    expect(continueBtn).not.toBeNull();
    expect(
      Boolean(shelfBar.compareDocumentPosition(continueBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // All books: most recently completed is Chapter 1 (Part 1), so continuation promotes Chapter 1 (Part 2)
    expect(continueBtn.textContent).toContain('Continue reading · Next part');
    expect(continueBtn.textContent).toContain('Chapter 1 (Part 2)');
    expect(continueBtn.disabled).toBe(false);

    // Commuter Shelf (offline): Commuter Volume 1 was completed, Volume 2 lacks a download, Volume 3 is downloaded.
    // Card names Volume 2 as unavailable offline with open disabled instead of promoting Volume 3.
    clickShelf('Commuter Shelf (3)');
    continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    expect(continueBtn).not.toBeNull();
    expect(continueBtn.textContent).toContain('Commuter Volume 2');
    expect(continueBtn.textContent).not.toContain('Commuter Volume 3');
    expect(continueBtn.textContent).toContain('Unavailable offline');
    expect(continueBtn.disabled).toBe(true);

    continueBtn.click();
    flushSync();
    expect(target.querySelector('[data-reader-back]')).toBeNull();

    // Reading List shelf: excludes Light Novel Saga and advances from Commuter Volume 1 -> Companion Story across series
    clickShelf('List: Curated Crossover (2)');
    continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    expect(continueBtn).not.toBeNull();
    expect(continueBtn.textContent).toContain('Continue reading · Next in list');
    expect(continueBtn.textContent).toContain('Companion Story');
    expect(continueBtn.textContent).not.toContain('Chapter 1 (Part 2)');
    expect(continueBtn.disabled).toBe(false);
    expect(renderedTitles()).toEqual(['Companion Story']);

    // Opening a downloaded next-in-list book offline launches Reader
    continueBtn.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-reader-back]')).not.toBeNull();
    });
  });

  it('skips item requests for explicit itemCount=0 shelves, uses a 4-worker pool, and performs zero shelf writes or readbacks on unchanged refreshes', async () => {
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    let activeListItemRequests = 0;
    let maxActiveListItemRequests = 0;
    let seriesScanUtc = '2026-01-01T00:00:00Z';
    const requestedListItemIds: number[] = [];
    const requestedCollectionIds: number[] = [];
    let listSummaryRequests = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/Library/libraries')) {
        return jsonResponse([{ id: 1, name: 'Space Opera', type: 2 }]);
      }
      if (url.includes('/api/Series/v2')) {
        return jsonResponse([
          {
            id: 10,
            libraryId: 1,
            name: 'Dune',
            format: 3,
            pages: 400,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00Z',
            lastChapterAddedUtc: seriesScanUtc,
            coverImage: '',
          },
        ]);
      }
      if (url.includes('/api/Series/series-detail?seriesId=10')) {
        return jsonResponse({
          chapters: [
            {
              id: 100,
              volumeId: 10,
              title: 'Dune',
              titleName: 'Dune',
              pages: 400,
              pagesRead: 0,
              format: 3,
              writers: [{ name: 'Frank Herbert' }],
              files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/want-to-read/v2')) {
        return jsonResponse([{ id: 10, libraryId: 1, format: 3 }]);
      }
      if (url.includes('/api/ReadingList/lists')) {
        listSummaryRequests += 1;
        return jsonResponse([
          { id: 1, title: 'Explicit Empty A', itemCount: 0 },
          { id: 2, title: 'Explicit Empty B', itemCount: 0 },
          { id: 3, title: 'Omitted Count Legacy' },
          { id: 4, title: 'Populated 4', itemCount: 1 },
          { id: 5, title: 'Populated 5', itemCount: 1 },
          { id: 6, title: 'Populated 6', itemCount: 1 },
          { id: 7, title: 'Populated 7', itemCount: 1 },
          { id: 8, title: 'Populated 8', itemCount: 1 },
        ]);
      }
      if (url.includes('/api/ReadingList/items?readingListId=')) {
        const listId = Number(new URL(url).searchParams.get('readingListId'));
        requestedListItemIds.push(listId);
        activeListItemRequests += 1;
        maxActiveListItemRequests = Math.max(maxActiveListItemRequests, activeListItemRequests);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeListItemRequests -= 1;
        return jsonResponse([{ order: 0, seriesId: 10, chapterId: 100, seriesFormat: 3 }]);
      }
      if (url.includes('/api/Collection')) {
        return jsonResponse([
          { id: 21, title: 'Empty Collection', itemCount: 0 },
          { id: 22, title: 'Omitted Collection' },
          { id: 23, title: 'Populated Collection', itemCount: 1 },
        ]);
      }
      if (url.includes('/api/Series/series-by-collection?collectionId=')) {
        const collectionId = Number(new URL(url).searchParams.get('collectionId'));
        requestedCollectionIds.push(collectionId);
        return jsonResponse([{ id: 10, libraryId: 1, format: 3 }]);
      }
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const getServerShelvesSpy = vi.spyOn(shelvesModule, 'getServerShelves');
    const updateBrowserSpy = vi.spyOn(databaseModule, 'updateBrowserShelfData');
    const nativeTxSpy = vi.spyOn(databaseModule, 'runNativeShelfTransaction');

    await mountLibrary();

    await vi.waitFor(() => {
      const group = target.querySelector('[role="group"][aria-label="Library shelves"]');
      expect(group?.textContent).toContain('List: Populated 8 (1)');
      expect(group?.textContent).toContain('Collection: Populated Collection (1)');
    });

    // Cold-start mount called getServerShelves once; syncOptionalShelves did NOT call getServerShelves readback
    expect(getServerShelvesSpy).toHaveBeenCalledTimes(1);
    expect(requestedListItemIds.sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(requestedCollectionIds.sort((a, b) => a - b)).toEqual([22, 23]);
    expect(maxActiveListItemRequests).toBeLessThanOrEqual(4);

    getServerShelvesSpy.mockClear();
    updateBrowserSpy.mockClear();
    nativeTxSpy.mockClear();
    requestedListItemIds.length = 0;
    requestedCollectionIds.length = 0;
    listSummaryRequests = 0;

    // 1) Trigger an unchanged catalog refresh: reuses in-memory shelvesSnapshot with zero detail requests, zero writes, and zero readbacks
    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    refreshBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(listSummaryRequests).toBe(1);
      expect(
        target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
      ).toBe(false);
    });

    expect(requestedListItemIds).toEqual([]);
    expect(requestedCollectionIds).toEqual([]);
    expect(updateBrowserSpy).not.toHaveBeenCalled();
    expect(nativeTxSpy).not.toHaveBeenCalled();
    expect(getServerShelvesSpy).not.toHaveBeenCalled();

    // 2) Trigger a changed-series refresh where fetched shelf items match the saved snapshot: 4-worker pool runs, skips itemCount=0, and performs zero shelf writes or readbacks
    seriesScanUtc = '2026-01-02T00:00:00Z';
    maxActiveListItemRequests = 0;
    listSummaryRequests = 0;
    refreshBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(requestedListItemIds).toHaveLength(6);
      expect(
        target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
      ).toBe(false);
    });

    expect(requestedListItemIds.sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(requestedCollectionIds.sort((a, b) => a - b)).toEqual([22, 23]);
    expect(maxActiveListItemRequests).toBeLessThanOrEqual(4);
    expect(updateBrowserSpy).not.toHaveBeenCalled();
    expect(nativeTxSpy).not.toHaveBeenCalled();
    expect(getServerShelvesSpy).not.toHaveBeenCalled();
  });

  it('starts shelf fetches right after getBookSeries while series-detail is in flight and aborts them on disconnect', async () => {
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    let releaseSeriesDetail: (() => void) | null = null;
    const shelfAbortedSignals: AbortSignal[] = [];
    const callOrder: string[] = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/Library/libraries')) {
        callOrder.push('libraries');
        return Promise.resolve(jsonResponse([{ id: 1, name: 'Books', type: 2 }]));
      }
      if (url.includes('/api/Series/v2')) {
        callOrder.push('series-v2');
        return Promise.resolve(
          jsonResponse([{ id: 10, libraryId: 1, name: 'Dune', format: 3, pages: 400 }]),
        );
      }
      if (url.includes('/api/Series/series-detail?seriesId=10')) {
        callOrder.push('series-detail');
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
          releaseSeriesDetail = () =>
            resolve(
              jsonResponse({
                chapters: [
                  {
                    id: 100,
                    volumeId: 10,
                    title: 'Dune',
                    titleName: 'Dune',
                    pages: 400,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              }),
            );
        });
      }
      if (
        url.includes('/api/want-to-read/v2') ||
        url.includes('/api/ReadingList/lists') ||
        url.includes('/api/Collection')
      ) {
        callOrder.push(`shelf:${new URL(url).pathname}`);
        if (init?.signal) shelfAbortedSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return Promise.resolve(jsonResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    // Shelf HTTP fetches start concurrently right after /api/Series/v2 while series-detail is still pending!
    await vi.waitFor(() => {
      expect(releaseSeriesDetail).not.toBeNull();
      expect(shelfAbortedSignals).toHaveLength(3);
    });
    expect(callOrder).toContain('shelf:/api/want-to-read/v2');
    expect(callOrder).toContain('shelf:/api/ReadingList/lists');
    expect(callOrder).toContain('shelf:/api/Collection');

    // Simulate going offline via Capacitor Network listener -> refreshController aborts all in-flight shelf requests cleanly
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    const listenerCall = vi
      .mocked(Network.addListener)
      .mock.calls.find(([event]) => event === 'networkStatusChange');
    expect(listenerCall).toBeDefined();
    listenerCall![1]({ connected: false, connectionType: 'none' });

    await vi.waitFor(() => {
      expect(shelfAbortedSignals.every((sig) => sig.aborted)).toBe(true);
    });
  });

  it('delays shelf HTTP fetches until pendingServerIdentityVerification succeeds', async () => {
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    const expectedAccountKey = formatAccountIdentityKey({
      userId: 7,
      username: 'alice',
      oidcId: null,
    })!;
    const fingerprint = createLibraryFingerprint(libraries);
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: expectedAccountKey,
        libraryFingerprint: fingerprint,
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: serializePendingServerIdentityGate({
        serverId: server.id,
        expectedAccountKey,
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00.000Z',
      }),
    });

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    let releaseAccountIdentity: (() => void) | null = null;
    const shelfRequests: string[] = [];

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/Library/libraries')) {
        return Promise.resolve(jsonResponse(libraries));
      }
      if (url.includes('/api/Series/v2')) {
        return Promise.resolve(
          jsonResponse([{ id: 10, libraryId: 1, name: 'Dune', format: 3, pages: 400 }]),
        );
      }
      if (url.includes('/api/Series/series-detail?seriesId=10')) {
        return Promise.resolve(
          jsonResponse({
            chapters: [
              {
                id: 100,
                volumeId: 10,
                title: 'Dune',
                titleName: 'Dune',
                pages: 400,
                pagesRead: 0,
                format: 3,
                files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
              },
            ],
          }),
        );
      }
      if (url.includes('/api/Account/refresh-account')) {
        return new Promise<Response>((resolve) => {
          releaseAccountIdentity = () => resolve(jsonResponse({ id: 7, username: 'alice' }));
        });
      }
      if (
        url.includes('/api/want-to-read/v2') ||
        url.includes('/api/ReadingList/lists') ||
        url.includes('/api/ReadingList/items') ||
        url.includes('/api/Collection')
      ) {
        shelfRequests.push(new URL(url).pathname + new URL(url).search);
        if (url.includes('/api/ReadingList/lists')) {
          return Promise.resolve(
            jsonResponse([
              { id: 5, title: 'Verified Shelf', itemCount: 1 },
              { id: 6, title: 'Empty Verified', itemCount: 0 },
            ]),
          );
        }
        if (url.includes('/api/ReadingList/items?readingListId=5')) {
          return Promise.resolve(
            jsonResponse([{ order: 0, seriesId: 10, chapterId: 100, seriesFormat: 3 }]),
          );
        }
        return Promise.resolve(jsonResponse([]));
      }
      return Promise.resolve(jsonResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    await vi.waitFor(() => {
      expect(releaseAccountIdentity).not.toBeNull();
    });
    // Both getBookSeries and getSeriesDetail completed, but identity verification is still pending -> zero shelf requests!
    expect(shelfRequests).toEqual([]);

    releaseAccountIdentity!();

    await vi.waitFor(() => {
      const group = target.querySelector('[role="group"][aria-label="Library shelves"]');
      expect(group?.textContent).toContain('List: Verified Shelf (1)');
    });
    expect(shelfRequests.some((path) => path.startsWith('/api/want-to-read/v2'))).toBe(true);
    expect(shelfRequests.some((path) => path.startsWith('/api/ReadingList/lists'))).toBe(true);
    expect(shelfRequests.some((path) => path.startsWith('/api/Collection'))).toBe(true);
    expect(shelfRequests.some((path) => path.includes('readingListId=5'))).toBe(true);
    expect(shelfRequests.some((path) => path.includes('readingListId=6'))).toBe(false);
  });

  it('adds and removes Want to Read from Book Actions, updates card badges and shelf pill, and resets empty Want to Read shelf to All', async () => {
    await saveServer(server);
    const soloBook = makeBook({
      id: `${server.id}:10:100`,
      seriesId: 10,
      chapterId: 100,
      title: 'Piranesi',
      series: 'Piranesi',
      author: 'Susanna Clarke',
    });
    const otherBook = makeBook({
      id: `${server.id}:20:200`,
      seriesId: 20,
      chapterId: 200,
      title: 'Dune',
      series: 'Dune',
      author: 'Frank Herbert',
    });
    await reconcileBooks(server.id, [soloBook, otherBook]);
    await saveServerLibraries(server.id, [{ id: 1, name: 'Fiction', type: 2 }]);
    await saveWantToReadShelf(server.id, []);

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    const wtrCalls: Array<{ path: string; body: unknown }> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return Promise.resolve(jsonResponse([{ id: 1, name: 'Fiction', type: 2 }]));
      }
      if (url.pathname === '/api/Series/v2') {
        return Promise.resolve(
          jsonResponse([
            { id: 10, libraryId: 1, name: 'Piranesi', format: 3, pages: 200 },
            { id: 20, libraryId: 1, name: 'Dune', format: 3, pages: 200 },
          ]),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const sid = Number(url.searchParams.get('seriesId'));
        const chapter =
          sid === 10
            ? {
                id: 100,
                volumeId: 1,
                title: 'Piranesi',
                titleName: 'Piranesi',
                pages: 200,
                pagesRead: 0,
                format: 3,
                files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
              }
            : {
                id: 200,
                volumeId: 1,
                title: 'Dune',
                titleName: 'Dune',
                pages: 200,
                pagesRead: 0,
                format: 3,
                files: [{ id: 200, format: 3, extension: '.epub', bytes: 2048 }],
              };
        return Promise.resolve(jsonResponse({ chapters: [chapter] }));
      }
      if (
        url.pathname === '/api/want-to-read/add-series' ||
        url.pathname === '/api/want-to-read/remove-series'
      ) {
        wtrCalls.push({
          path: url.pathname,
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.resolve(jsonResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    await vi.waitFor(() => {
      expect(target.querySelector(`[data-book-id="${soloBook.id}"]`)).not.toBeNull();
    });

    // Want to Read shelf pill is hidden initially and no bookmark badge is shown
    const shelfGroup = target.querySelector('[role="group"][aria-label="Library shelves"]');
    expect(shelfGroup?.textContent).not.toContain('Want to Read');
    expect(
      target.querySelector(`[data-book-id="${soloBook.id}"] [data-want-to-read-badge]`),
    ).toBeNull();

    // Open Book Actions for soloBook and add to Want to Read
    const openActionsBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${soloBook.id}"] [data-book-actions]`,
    );
    expect(openActionsBtn).not.toBeNull();
    openActionsBtn!.click();
    flushSync();

    const wtrButton = target.querySelector<HTMLButtonElement>('[data-book-action-want-to-read]');
    expect(wtrButton).not.toBeNull();
    expect(wtrButton?.disabled).toBe(false);
    expect(wtrButton?.textContent?.trim()).toBe('Add to Want to Read');
    expect(wtrButton?.className).toContain('min-h-11');
    wtrButton!.click();

    await vi.waitFor(() => {
      expect(wtrCalls).toEqual([
        { path: '/api/want-to-read/add-series', body: { seriesIds: [10] } },
      ]);
      expect(target.querySelector('[role="dialog"]')).toBeNull();
    });

    // Shelf pill appears immediately with count 1 and passive bookmark badge appears on the card
    await vi.waitFor(() => {
      const updatedShelfGroup = target.querySelector(
        '[role="group"][aria-label="Library shelves"]',
      );
      expect(updatedShelfGroup?.textContent).toContain('Want to Read (1)');
    });
    const badge = target.querySelector(`[data-book-id="${soloBook.id}"] [data-want-to-read-badge]`);
    expect(badge).not.toBeNull();
    expect(badge?.tagName).toBe('SPAN');
    expect((await getServerShelves(server.id)).wantToReadSeriesIds).toEqual([10]);

    // Switch to List view and verify passive bookmark badge is shown there too
    const listViewBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'List',
    );
    expect(listViewBtn).not.toBeUndefined();
    listViewBtn!.click();
    flushSync();
    expect(
      target.querySelector(`[data-book-id="${soloBook.id}"] [data-want-to-read-badge]`),
    ).not.toBeNull();

    // Filter to the Want to Read shelf
    const wtrShelfBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Library shelves"] button',
      ),
    ).find((btn) => btn.textContent?.includes('Want to Read'));
    expect(wtrShelfBtn).not.toBeUndefined();
    wtrShelfBtn!.click();
    flushSync();
    expect(wtrShelfBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(target.querySelectorAll('[data-book-id]').length).toBe(1);

    // Open Book Actions and remove the last book from Want to Read
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${soloBook.id}"] [data-book-actions]`)!
      .click();
    flushSync();
    const removeWtrButton = target.querySelector<HTMLButtonElement>(
      '[data-book-action-want-to-read]',
    );
    expect(removeWtrButton?.textContent?.trim()).toBe('Remove from Want to Read');
    removeWtrButton!.click();

    await vi.waitFor(() => {
      expect(wtrCalls).toHaveLength(2);
      expect(wtrCalls[1]).toEqual({
        path: '/api/want-to-read/remove-series',
        body: { seriesIds: [10] },
      });
      expect(target.querySelector('[role="dialog"]')).toBeNull();
    });

    // Empty Want to Read shelf resets to All books and removes the bookmark badge
    await vi.waitFor(() => {
      expect(target.querySelectorAll('[data-book-id]').length).toBe(2);
    });
    expect(
      target.querySelector('[role="group"][aria-label="Library shelves"]')?.textContent ?? '',
    ).not.toContain('Want to Read');
    expect((await getPreferences(['libraryShelf'])).get('libraryShelf')).toBe('all');
    expect(
      target.querySelector(`[data-book-id="${soloBook.id}"] [data-want-to-read-badge]`),
    ).toBeNull();
    expect((await getServerShelves(server.id)).wantToReadSeriesIds).toEqual([]);
  });

  it('uses series-scoped copy for multi-book series, surfaces server errors without mutating snapshot, and disables offline/unavailable books', async () => {
    await saveServer(server);
    const seriesBook1 = makeBook({
      id: `${server.id}:30:301`,
      seriesId: 30,
      chapterId: 301,
      title: 'The Long Way to a Small, Angry Planet',
      series: 'Wayfarers',
      author: 'Becky Chambers',
    });
    const seriesBook2 = makeBook({
      id: `${server.id}:30:302`,
      seriesId: 30,
      chapterId: 302,
      title: 'A Closed and Common Orbit',
      series: 'Wayfarers',
      author: 'Becky Chambers',
    });
    const removedBook = makeBook({
      id: `${server.id}:40:401`,
      seriesId: 40,
      chapterId: 401,
      title: 'Removed Book',
      series: 'Removed Book',
      remoteAvailable: false,
    });
    await reconcileBooks(server.id, [seriesBook1, seriesBook2, removedBook]);
    await saveServerLibraries(server.id, [{ id: 1, name: 'Fiction', type: 2 }]);
    await saveWantToReadShelf(server.id, []);

    // First verify offline disabled state and status message
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    await mountLibrary();
    await vi.waitFor(() => {
      expect(target.querySelector(`[data-book-id="${seriesBook1.id}"]`)).not.toBeNull();
    });

    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${seriesBook1.id}"] [data-book-actions]`)!
      .click();
    flushSync();

    const offlineWtrBtn = target.querySelector<HTMLButtonElement>(
      '[data-book-action-want-to-read]',
    );
    expect(offlineWtrBtn?.disabled).toBe(true);
    expect(offlineWtrBtn?.textContent?.trim()).toBe('Add series to Want to Read');
    expect(target.querySelector('#book-actions-offline-note')?.textContent).toContain('Offline');

    // Close and verify remoteAvailable === false keeps button disabled even online
    unmount(instance!);
    instance = null;

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    let failNextWtr = true;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Library/libraries') {
          return Promise.resolve(jsonResponse([{ id: 1, name: 'Fiction', type: 2 }]));
        }
        if (url.pathname === '/api/Series/v2') {
          return Promise.resolve(
            jsonResponse([{ id: 30, libraryId: 1, name: 'Wayfarers', format: 3, pages: 400 }]),
          );
        }
        if (
          url.pathname === '/api/Series/series-detail' &&
          url.searchParams.get('seriesId') === '30'
        ) {
          return Promise.resolve(
            jsonResponse({
              chapters: [
                {
                  id: 301,
                  volumeId: 1,
                  title: 'The Long Way to a Small, Angry Planet',
                  titleName: 'The Long Way to a Small, Angry Planet',
                  pages: 200,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 301, format: 3, extension: '.epub', bytes: 2048 }],
                },
                {
                  id: 302,
                  volumeId: 1,
                  title: 'A Closed and Common Orbit',
                  titleName: 'A Closed and Common Orbit',
                  pages: 200,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 302, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            }),
          );
        }
        if (url.pathname === '/api/want-to-read/add-series') {
          if (failNextWtr) {
            failNextWtr = false;
            return Promise.resolve(new Response('Server error', { status: 500 }));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        return Promise.resolve(jsonResponse([]));
      }) as unknown as typeof fetch,
    );

    await mountLibrary();
    await vi.waitFor(() => {
      expect(target.querySelector(`[data-book-id="${removedBook.id}"]`)).not.toBeNull();
    });

    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${removedBook.id}"] [data-book-actions]`)!
      .click();
    flushSync();
    expect(
      target.querySelector<HTMLButtonElement>('[data-book-action-want-to-read]')?.disabled,
    ).toBe(true);
    expect(target.querySelector('#book-actions-removed-warning')).not.toBeNull();
    target.querySelector<HTMLButtonElement>('button[aria-label="Close book actions"]')!.click();
    flushSync();

    // Open seriesBook1: first attempt fails -> surfaces actionMenuError without mutating local snapshot
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${seriesBook1.id}"] [data-book-actions]`)!
      .click();
    flushSync();
    const seriesWtrBtn = target.querySelector<HTMLButtonElement>('[data-book-action-want-to-read]');
    expect(seriesWtrBtn?.disabled).toBe(false);
    expect(seriesWtrBtn?.textContent?.trim()).toBe('Add series to Want to Read');
    seriesWtrBtn!.click();

    await vi.waitFor(() => {
      expect(target.querySelector('#book-actions-error')?.textContent).toContain('500');
    });
    expect((await getServerShelves(server.id)).wantToReadSeriesIds).toEqual([]);
    expect(
      target.querySelector(`[data-book-id="${seriesBook1.id}"] [data-want-to-read-badge]`),
    ).toBeNull();

    // Retry succeeds -> updates badges and count (2) for both books in the series together
    target.querySelector<HTMLButtonElement>('[data-book-action-want-to-read]')!.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[role="dialog"]')).toBeNull();
      const group = target.querySelector('[role="group"][aria-label="Library shelves"]');
      expect(group?.textContent).toContain('Want to Read (2)');
    });
    expect(
      target.querySelector(`[data-book-id="${seriesBook1.id}"] [data-want-to-read-badge]`),
    ).not.toBeNull();
    expect(
      target.querySelector(`[data-book-id="${seriesBook2.id}"] [data-want-to-read-badge]`),
    ).not.toBeNull();
  });
});
