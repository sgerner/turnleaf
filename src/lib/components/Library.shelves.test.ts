// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import {
  getServerShelves,
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
  saveWantToReadShelf,
} from '../database/shelves';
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
    return {
      $destroy() {
        button.remove();
      },
    };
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

    clickShelf('Want to Read');
    expect(renderedTitles()).toEqual(['Neuromancer']);

    clickShelf('Space Opera');
    expect(renderedTitles()).toEqual(['Dune']);

    clickShelf('Cyberpunk');
    expect(renderedTitles()).toEqual(['Neuromancer']);

    clickShelf('List: Starter Pack');
    expect(renderedTitles()).toEqual(['Neuromancer', 'Dune']);

    clickShelf('Collection: Hugo Winners');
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
    clickShelf('List: Chronological Saga');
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

    // Even before opening a combobox, only the 4 sort <option> nodes exist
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
    expect(totalMountedOptions).toBeLessThanOrEqual(55);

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
    clickShelf('Modern');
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

    // Zero-EPUB Want to Read is excluded while inactive; switching to an empty library shelf shows No books in <shelf> + Show all books
    const shelfButtons = [
      ...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button'),
    ].map((b) => b.textContent?.trim());
    expect(shelfButtons).not.toContain('Want to Read');

    clickShelf('Archive');
    expect(target.querySelector('#library-results')?.textContent).toContain('No books in Archive.');
    [...target.querySelectorAll<HTMLButtonElement>('#library-results button')]
      .find((b) => b.textContent?.includes('Show all books'))!
      .click();
    flushSync();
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
    clickShelf('Shelf One');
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

  it('hides zero-EPUB shelves unless active, renders #library-search above a 5-pill bounded shelf switcher, reaches #library-search via skip link, and counts active toggles', async () => {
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
    ]);
    await saveWantToReadShelf(server.id, [999]); // zero matching EPUB books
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

    // Zero-EPUB Want to Read, Manga Only List, and Comics Only Collection are hidden
    const inlineButtons = [...shelfGroup.querySelectorAll('button')];
    expect(inlineButtons).toHaveLength(5);
    expect(inlineButtons.map((b) => b.textContent?.trim())).toEqual([
      'All books',
      'Sci-Fi',
      'Fantasy',
      'List: EPUB List A',
      'List: EPUB List B',
    ]);

    const shelfPicker = shelfGroup.querySelector<HTMLSelectElement>('select[data-shelf-picker]')!;
    expect(shelfPicker).not.toBeNull();
    const pickerLabels = [...shelfPicker.options].map((opt) => opt.textContent?.trim());
    expect(pickerLabels).toEqual([
      'More shelves (2)',
      'List: EPUB List C',
      'Collection: EPUB Collection D',
    ]);
    expect(shelfGroup.textContent).not.toContain('Want to Read');
    expect(shelfGroup.textContent).not.toContain('Manga Only List');
    expect(shelfGroup.textContent).not.toContain('Comics Only Collection');

    // Selecting an overflow shelf from the inline picker filters books and updates active filter count even with panel open
    clickShelf('Collection: EPUB Collection D');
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

    // If a zero-EPUB shelf is currently active via saved preference, it stays visible until switched away
    await setPreference('libraryShelf', 'want-to-read');
    await mountLibrary();
    expect(target.querySelector('#library-results')?.textContent).toContain(
      'No books in Want to Read.',
    );
    expect(
      [...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button')].map((b) =>
        b.textContent?.trim(),
      ),
    ).toContain('Want to Read');
  });
});
