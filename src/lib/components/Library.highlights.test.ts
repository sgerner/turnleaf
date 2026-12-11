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
import * as documentExportModule from '../native/document-export';
import { createBackButtonStack } from '../native/back-button';
import { ANNOTATIONS_PREFERENCE_PREFIX } from '../reader/note-meta';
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

describe('Library inline Highlights shelf tab', () => {
  let stage: HTMLDivElement;
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    readerLaunchLog.length = 0;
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
    await vi.waitFor(() => {
      expect(target.querySelector('[role="group"][aria-label="Library shelves"]')).not.toBeNull();
    });
  }

  function clickShelf(label: string): void {
    const btn = [
      ...target.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Library shelves"] button',
      ),
    ].find((candidate) => candidate.textContent?.trim() === label);
    expect(btn, `Expected shelf button "${label}"`).toBeTruthy();
    btn!.click();
    flushSync();
  }

  it('switches to Highlights inline, searches/filters highlights, restores book filters, launches Reader at highlight CFI, shows offline notice, caches per connection, and exports filtered Markdown', async () => {
    const downloadedBook = makeBook({
      id: 'server-1:1:10',
      seriesId: 10,
      chapterId: 10,
      title: 'Thinking in Systems',
      author: 'Donella H. Meadows',
      downloadPath: 'books/systems.epub',
      downloadStatus: 'available',
    });
    const remoteOnlyBook = makeBook({
      id: 'server-1:1:20',
      seriesId: 20,
      chapterId: 20,
      title: 'Designing Data-Intensive Applications',
      author: 'Martin Kleppmann',
      downloadPath: null,
      downloadStatus: 'none',
    });

    await reconcileBooks(server.id, [downloadedBook, remoteOnlyBook]);
    await setPreference(
      `${ANNOTATIONS_PREFERENCE_PREFIX}${downloadedBook.id}`,
      JSON.stringify([
        {
          id: 'hl-1',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'A system is more than the sum of its parts.',
          note: 'Core distinction between linear cause-and-effect and feedback loops.',
          chapter: 'Chapter 2',
          percentage: 0.25,
          createdAt: '2026-12-06T12:00:00.000Z',
        },
        {
          id: 'hl-2',
          cfi: 'epubcfi(/6/8!/4/2/1:0)',
          excerpt: 'Purposes are deduced from behavior, not from rhetoric.',
          note: '',
          chapter: 'Chapter 1',
          percentage: 0.1,
          createdAt: '2026-11-29T09:00:00.000Z',
        },
      ]),
    );
    await setPreference(
      `${ANNOTATIONS_PREFERENCE_PREFIX}${remoteOnlyBook.id}`,
      JSON.stringify([
        {
          id: 'hl-3',
          cfi: 'epubcfi(/6/10!/4/2/1:0)',
          excerpt: 'Replication preserves consistency guarantees under network partitions.',
          note: '',
          chapter: 'Chapter 5',
          percentage: 0.55,
          createdAt: '2026-12-04T15:30:00.000Z',
        },
      ]),
    );

    const exportSpy = vi
      .spyOn(documentExportModule, 'exportTextDocument')
      .mockResolvedValue({ kind: 'downloaded', fileName: 'turnleaf-reading-notes-2026-12-10.md' });
    const prefPrefixSpy = vi.spyOn(databaseModule, 'getPreferencesByPrefix');

    await mountLibrary();

    // 1. Highlights chip appears in the shelf strip with total saved highlight count
    await vi.waitFor(() => {
      const labels = [
        ...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button'),
      ].map((b) => b.textContent?.trim());
      expect(labels).toContain('Highlights (3)');
    });

    // Enable a book filter ("Downloaded Only") and book search before switching to Highlights
    const downloadedOnlyBtn = [
      ...target.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Library filters"] button',
      ),
    ].find((b) => b.textContent?.includes('Downloaded Only'))!;
    downloadedOnlyBtn.click();
    flushSync();
    expect(downloadedOnlyBtn.getAttribute('aria-pressed')).toBe('true');

    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'Thinking';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // 2. Switch to Highlights shelf inline (no modal)
    const callsBeforeHighlights = prefPrefixSpy.mock.calls.length;
    clickShelf('Highlights (3)');

    await vi.waitFor(() => {
      expect(target.querySelectorAll('[data-highlight-id]').length).toBe(3);
    });
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(searchInput.placeholder).toBe('Search highlights and notes');
    expect(target.querySelector('#library-highlights-book-filter')).not.toBeNull();
    expect(target.querySelector('[data-highlights-with-notes]')).not.toBeNull();
    expect(target.querySelector('[data-highlights-export-markdown]')).not.toBeNull();
    expect(target.querySelector('[role="group"][aria-label="Library filters"]')).toBeNull();

    // Chronological order: Dec 6 (hl-1), Dec 4 (hl-3), Nov 29 (hl-2)
    const cardIds = [...target.querySelectorAll<HTMLElement>('[data-highlight-id]')].map(
      (el) => el.dataset.highlightId,
    );
    expect(cardIds).toEqual(['server-1:1:10:hl-1', 'server-1:1:20:hl-3', 'server-1:1:10:hl-2']);

    // Non-downloaded book card shows offline notice and disabled Open in book button
    const remoteCard = target.querySelector<HTMLElement>(
      '[data-highlight-id="server-1:1:20:hl-3"]',
    )!;
    expect(remoteCard.querySelector('[data-highlight-offline-notice]')?.textContent).toContain(
      'Unavailable offline',
    );
    expect(remoteCard.querySelector<HTMLButtonElement>('[data-highlight-open]')?.disabled).toBe(
      true,
    );

    // 3. Search filters across excerpt, note, chapter, and book title
    searchInput.value = 'feedback loops';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(target.querySelectorAll('[data-highlight-id]').length).toBe(1);
    expect(target.querySelector<HTMLElement>('[data-highlight-id]')?.dataset.highlightId).toBe(
      'server-1:1:10:hl-1',
    );

    // Search by chapter
    searchInput.value = 'Chapter 5';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(target.querySelectorAll('[data-highlight-id]').length).toBe(1);
    expect(target.querySelector<HTMLElement>('[data-highlight-id]')?.dataset.highlightId).toBe(
      'server-1:1:20:hl-3',
    );

    // Clear search and toggle "With notes"
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-highlights-with-notes]')!.click();
    flushSync();
    expect(target.querySelectorAll('[data-highlight-id]').length).toBe(1);

    // 4. Export Markdown exports ONLY the visible filtered highlight (hl-1)
    target.querySelector<HTMLButtonElement>('[data-highlights-export-markdown]')!.click();
    await vi.waitFor(() => {
      expect(exportSpy).toHaveBeenCalledTimes(1);
    });
    const exportedContent = exportSpy.mock.calls[0]![0].content;
    expect(exportedContent).toContain('A system is more than the sum of its parts.');
    expect(exportedContent).not.toContain('Replication preserves consistency guarantees');
    expect(exportedContent).not.toContain('Purposes are deduced from behavior');

    // 5. Switch back to All books restores book grid and prior book filters + query
    clickShelf('All books');
    const restoredDownloadedBtn = [
      ...target.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Library filters"] button',
      ),
    ].find((b) => b.textContent?.includes('Downloaded Only'))!;
    expect(restoredDownloadedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(searchInput.value).toBe('Thinking');
    expect(searchInput.placeholder).toBe('Search books or authors');

    // 6. Switching back to Highlights reuses in-memory cache without re-querying DB
    const callsAfterFirstLoad = prefPrefixSpy.mock.calls.length;
    expect(callsAfterFirstLoad).toBeGreaterThan(callsBeforeHighlights);
    clickShelf('Highlights (3)');
    flushSync();
    expect(prefPrefixSpy.mock.calls.length).toBe(callsAfterFirstLoad);

    // 7. Tapping Open in book on a downloaded book opens Reader at the highlight's CFI
    const openBtn = target.querySelector<HTMLButtonElement>(
      '[data-highlight-id="server-1:1:10:hl-1"] [data-highlight-open]',
    )!;
    expect(openBtn.disabled).toBe(false);
    openBtn.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-reader-back]')).not.toBeNull();
    });
    expect(readerLaunchLog).toEqual([
      { bookId: 'server-1:1:10', initialCfi: 'epubcfi(/6/4!/4/2/1:0)' },
    ]);

    // 8. Closing Reader invalidates the highlights cache and reloads updated highlights
    await setPreference(
      `${ANNOTATIONS_PREFERENCE_PREFIX}${downloadedBook.id}`,
      JSON.stringify([
        {
          id: 'hl-1',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'A system is more than the sum of its parts.',
          note: 'Updated note from reader session.',
          chapter: 'Chapter 2',
          percentage: 0.25,
          createdAt: '2026-12-06T12:00:00.000Z',
          updatedAt: '2026-12-07T10:00:00.000Z',
        },
      ]),
    );
    target.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-reader-back]')).toBeNull();
      expect(target.querySelector('[data-highlight-note]')?.textContent).toContain(
        'Updated note from reader session.',
      );
    });
  });

  it('preserves the primary toolbar Reading status default and persists selected status and visible filter across Highlights and standard shelf switches', async () => {
    const unreadBook = makeBook({
      id: 'server-1:1:101',
      seriesId: 101,
      chapterId: 101,
      title: 'Alpha Unread',
      pages: 120,
      pagesRead: 0,
      lastReadAt: null,
    });
    const inProgressBook = makeBook({
      id: 'server-1:1:102',
      seriesId: 102,
      chapterId: 102,
      title: 'Beta In Progress',
      pages: 200,
      pagesRead: 80,
      lastReadAt: '2026-12-05T10:00:00.000Z',
    });
    const completedBook = makeBook({
      id: 'server-1:1:103',
      seriesId: 103,
      chapterId: 103,
      title: 'Gamma Completed',
      pages: 150,
      pagesRead: 150,
      lastReadAt: '2026-12-01T10:00:00.000Z',
    });

    await reconcileBooks(server.id, [unreadBook, inProgressBook, completedBook]);
    await setPreference(
      `${ANNOTATIONS_PREFERENCE_PREFIX}${inProgressBook.id}`,
      JSON.stringify([
        {
          id: 'hl-status-1',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'Progress persists across shelf switches.',
          note: '',
          chapter: 'Chapter 1',
          percentage: 0.4,
          createdAt: '2026-12-06T12:00:00.000Z',
        },
      ]),
    );

    await mountLibrary();

    await vi.waitFor(() => {
      const labels = [
        ...target.querySelectorAll('[role="group"][aria-label="Library shelves"] button'),
      ].map((b) => b.textContent?.trim());
      expect(labels).toContain('Highlights (1)');
    });

    const visibleBookIds = () =>
      [...target.querySelectorAll<HTMLElement>('[data-book-id]')].map(
        (el) => el.dataset.bookId ?? '',
      );

    // 1. Primary toolbar Reading status selector defaults to "not-completed"
    const initialSelect = target.querySelector<HTMLSelectElement>('#library-reading-status-filter');
    expect(initialSelect).not.toBeNull();
    expect(initialSelect!.value).toBe('not-completed');
    expect(visibleBookIds()).toEqual([unreadBook.id, inProgressBook.id]);

    // 2. Select "in-progress" and verify visible books narrow to the in-progress book
    initialSelect!.value = 'in-progress';
    initialSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(visibleBookIds()).toEqual([inProgressBook.id]);

    // 3. Switch to Highlights shelf (toolbar swaps to highlight filters)
    clickShelf('Highlights (1)');
    await vi.waitFor(() => {
      expect(target.querySelectorAll('[data-highlight-id]').length).toBe(1);
    });
    expect(target.querySelector('#library-reading-status-filter')).toBeNull();

    // 4. Switch back to the standard All books shelf: Reading status & visible filter persist
    clickShelf('All books');
    const restoredInProgressSelect = target.querySelector<HTMLSelectElement>(
      '#library-reading-status-filter',
    );
    expect(restoredInProgressSelect).not.toBeNull();
    expect(restoredInProgressSelect!.value).toBe('in-progress');
    expect(visibleBookIds()).toEqual([inProgressBook.id]);

    // 5. Switch to "completed", hop to Highlights, and return to All books again
    restoredInProgressSelect!.value = 'completed';
    restoredInProgressSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(visibleBookIds()).toEqual([completedBook.id]);

    clickShelf('Highlights (1)');
    await vi.waitFor(() => {
      expect(target.querySelectorAll('[data-highlight-id]').length).toBe(1);
    });

    clickShelf('All books');
    const restoredCompletedSelect = target.querySelector<HTMLSelectElement>(
      '#library-reading-status-filter',
    );
    expect(restoredCompletedSelect).not.toBeNull();
    expect(restoredCompletedSelect!.value).toBe('completed');
    expect(visibleBookIds()).toEqual([completedBook.id]);
  });
});
