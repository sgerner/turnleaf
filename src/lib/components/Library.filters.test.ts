// @vitest-environment jsdom

import { types } from 'node:util';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Network } from '@capacitor/network';
import type * as BookLabelsModule from '../a11y/book-labels';
import type * as DatabaseModule from '../database/database';

const dbSpies = vi.hoisted(() => ({
  getBooks: vi.fn<typeof DatabaseModule.getBooks>(),
  markBookCompleted: vi.fn<typeof DatabaseModule.markBookCompleted>(),
  openBookLabel: vi.fn<typeof BookLabelsModule.openBookLabel>(),
}));

vi.mock('../a11y/book-labels', async (importOriginal) => {
  const actual = await importOriginal<typeof BookLabelsModule>();
  dbSpies.openBookLabel.mockImplementation(actual.openBookLabel);
  return {
    ...actual,
    openBookLabel: dbSpies.openBookLabel,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  dbSpies.getBooks.mockImplementation(actual.getBooks);
  dbSpies.markBookCompleted.mockImplementation(actual.markBookCompleted);
  return {
    ...actual,
    getBooks: dbSpies.getBooks,
    markBookCompleted: dbSpies.markBookCompleted,
  };
});

import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import Library from './Library.svelte';

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: false, connectionType: 'none' })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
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
  id: 'server',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example.com',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const downloadedInProgress: BookRecord = {
  id: 'server:1:1',
  serverId: 'server',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 1,
  title: 'Alpha Downloaded Reading',
  author: 'Ada Lovelace',
  series: 'Computing',
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 40,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-03-01T00:00:00.000Z',
  downloadPath: 'books/server-1-1.epub',
  downloadStatus: 'available',
  fileSize: 2048,
};

const remoteUnread: BookRecord = {
  id: 'server:1:2',
  serverId: 'server',
  libraryId: 1,
  seriesId: 2,
  volumeId: 2,
  chapterId: 2,
  title: 'Beta Remote Unread',
  author: 'Grace Hopper',
  series: 'Compilers',
  descriptionHtml: null,
  format: 'epub',
  pages: 120,
  pagesRead: 0,
  createdAt: '2026-01-02T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

const downloadedCompleted: BookRecord = {
  id: 'server:1:3',
  serverId: 'server',
  libraryId: 1,
  seriesId: 3,
  volumeId: 3,
  chapterId: 3,
  title: 'Gamma Downloaded Finished',
  author: 'Margaret Hamilton',
  series: 'Guidance',
  descriptionHtml: null,
  format: 'epub',
  pages: 90,
  pagesRead: 90,
  createdAt: '2026-01-03T00:00:00.000Z',
  lastReadAt: '2026-02-01T00:00:00.000Z',
  downloadPath: 'books/server-1-3.epub',
  downloadStatus: 'available',
  fileSize: 4096,
};

describe('Library filter preference persistence', () => {
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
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
    target = document.createElement('div');
    document.body.appendChild(target);
    await saveServer(server);
    await reconcileBooks(server.id, [downloadedInProgress, remoteUnread, downloadedCompleted]);
    dbSpies.getBooks.mockClear();
    dbSpies.markBookCompleted.mockClear();
    dbSpies.openBookLabel.mockClear();
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    target.remove();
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
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await vi.waitFor(() => {
      expect(target.textContent).not.toContain('Opening your saved library...');
    });
    flushSync();
  }

  function getFilterButtons(): {
    downloadedButton: HTMLButtonElement;
    hideCompletedButton: HTMLButtonElement;
  } {
    const group = target.querySelector('[role="group"][aria-label="Library filters"]');
    expect(group).not.toBeNull();
    const buttons = [...group!.querySelectorAll('button')];
    const downloadedButton = buttons.find((button) =>
      button.textContent?.includes('Downloaded Only'),
    );
    const hideCompletedButton = buttons.find((button) =>
      button.textContent?.includes('Hide completed'),
    );
    expect(downloadedButton).toBeDefined();
    expect(hideCompletedButton).toBeDefined();
    return {
      downloadedButton: downloadedButton!,
      hideCompletedButton: hideCompletedButton!,
    };
  }

  it('uses false and true defaults when filter preferences are missing or invalid', async () => {
    await mountLibrary();

    let buttons = getFilterButtons();
    expect(buttons.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(buttons.hideCompletedButton.getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('2 of 3 books');

    await setPreference('libraryDownloadedOnly', 'invalid');
    await setPreference('libraryHideCompleted', 'unexpected');
    await mountLibrary();

    buttons = getFilterButtons();
    expect(buttons.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(buttons.hideCompletedButton.getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('2 of 3 books');
  });

  it('persists button toggles across remounts while keeping continueBook and transient search intact', async () => {
    await mountLibrary();

    const { downloadedButton, hideCompletedButton } = getFilterButtons();
    flushSync(() => {
      downloadedButton.click();
    });
    expect(downloadedButton.getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('1 of 3 books');

    flushSync(() => {
      hideCompletedButton.click();
    });
    expect(hideCompletedButton.getAttribute('aria-pressed')).toBe('false');
    expect(target.textContent).toContain('2 of 3 books');

    const searchInput = target.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Gamma';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(target.textContent).toContain('1 of 3 books');

    const stored = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
    expect(stored.get('libraryDownloadedOnly')).toBe('true');
    expect(stored.get('libraryHideCompleted')).toBe('false');

    await mountLibrary();

    const remountedButtons = getFilterButtons();
    expect(remountedButtons.downloadedButton.getAttribute('aria-pressed')).toBe('true');
    expect(remountedButtons.hideCompletedButton.getAttribute('aria-pressed')).toBe('false');
    expect(target.querySelector<HTMLInputElement>('#library-search')?.value).toBe('');
    expect(target.textContent).toContain('2 of 3 books');
    expect(target.textContent).toContain('Continue reading');
    expect(target.textContent).toContain('Alpha Downloaded Reading');
  });

  it('persists clearFilters resets from both toolbar and empty-state buttons across remounts', async () => {
    await setPreference('libraryDownloadedOnly', 'true');
    await setPreference('libraryHideCompleted', 'true');
    await mountLibrary();

    expect(target.textContent).toContain('1 of 3 books');
    const toolbarClear = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear library filters"]',
    );
    expect(toolbarClear).not.toBeNull();
    flushSync(() => {
      toolbarClear!.click();
    });

    expect(target.textContent).toContain('3 of 3 books');

    await mountLibrary();

    let buttons = getFilterButtons();
    expect(buttons.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(buttons.hideCompletedButton.getAttribute('aria-pressed')).toBe('false');
    expect(target.textContent).toContain('3 of 3 books');

    await setPreference('libraryDownloadedOnly', 'true');
    await setPreference('libraryHideCompleted', 'true');
    await mountLibrary();

    const searchInput = target.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Nonexistent';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(target.textContent).toContain('No books match your search.');
    const emptyStateClear = [...target.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Clear search and filters'),
    );
    expect(emptyStateClear).toBeDefined();
    flushSync(() => {
      emptyStateClear!.click();
    });

    expect(target.querySelector<HTMLInputElement>('#library-search')?.value).toBe('');
    expect(target.textContent).toContain('3 of 3 books');

    await mountLibrary();

    buttons = getFilterButtons();
    expect(buttons.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(buttons.hideCompletedButton.getAttribute('aria-pressed')).toBe('false');
    expect(target.textContent).toContain('3 of 3 books');
  });

  it('stores catalog BookRecord items unproxied in $state.raw and updates visibleBooks and continueBook immutably on markDone', async () => {
    await mountLibrary();

    const loadedBooks = (await dbSpies.getBooks.mock.results[0]?.value) as BookRecord[] | undefined;
    expect(loadedBooks).toBeDefined();
    const initialAlpha = loadedBooks!.find((book) => book.id === downloadedInProgress.id);
    expect(initialAlpha).toBeDefined();
    expect(types.isProxy(initialAlpha)).toBe(false);
    const renderedAlpha = dbSpies.openBookLabel.mock.calls
      .map((call) => call[0])
      .find((book) => book.id === downloadedInProgress.id);
    expect(renderedAlpha).toBeDefined();
    expect(types.isProxy(renderedAlpha)).toBe(false);
    expect(renderedAlpha).toBe(initialAlpha);
    expect(target.textContent).toContain('2 of 3 books');
    expect(target.textContent).toContain('Continue reading');

    const alphaActions = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${downloadedInProgress.id}"] [data-book-actions]`,
    );
    expect(alphaActions).not.toBeNull();
    flushSync(() => {
      alphaActions!.click();
    });

    const markReadButton = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Mark as read'),
    );
    expect(markReadButton).toBeDefined();
    flushSync(() => {
      markReadButton!.click();
    });

    const confirmMarkReadButton = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).toBeDefined();
    flushSync(() => {
      confirmMarkReadButton!.click();
    });

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Alpha Downloaded Reading marked as read.');
    });
    flushSync();

    expect(dbSpies.markBookCompleted).toHaveBeenCalledTimes(1);

    // Original BookRecord must not be mutated in place
    expect(initialAlpha!.pagesRead).toBe(40);
    expect(initialAlpha!.lastReadAt).toBe('2026-03-01T00:00:00.000Z');

    // Derived collections recomputed from the immutable array update
    expect(target.textContent).toContain('1 of 3 books');
    expect(target.querySelector(`article[data-book-id="${downloadedInProgress.id}"]`)).toBeNull();
    expect(target.textContent).not.toContain('Continue reading');

    dbSpies.openBookLabel.mockClear();
    const { hideCompletedButton } = getFilterButtons();
    flushSync(() => {
      hideCompletedButton.click();
    });

    expect(target.textContent).toContain('3 of 3 books');
    const alphaProgress = target.querySelector(
      `article[data-book-id="${downloadedInProgress.id}"] [role="progressbar"]`,
    );
    expect(alphaProgress?.getAttribute('aria-valuenow')).toBe('100');

    const updatedAlpha = dbSpies.openBookLabel.mock.calls
      .map((call) => call[0])
      .find((book) => book.id === downloadedInProgress.id);
    expect(updatedAlpha).toBeDefined();
    expect(types.isProxy(updatedAlpha)).toBe(false);
    expect(updatedAlpha).not.toBe(initialAlpha);
    expect(updatedAlpha?.pagesRead).toBe(100);
  });

  it('skips catalog reassignment cleanly when markDone runs for a book missing from books', async () => {
    await mountLibrary();

    const betaActions = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${remoteUnread.id}"] [data-book-actions]`,
    );
    expect(betaActions).not.toBeNull();
    flushSync(() => {
      betaActions!.click();
    });

    // Simulate an online refresh removing the non-downloaded book while its action menu is open
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });
    const listeners = vi.mocked(Network.addListener).mock.calls;
    const networkCall = listeners.find((call) => call[0] === 'networkStatusChange');
    expect(networkCall).toBeDefined();
    const networkListener = networkCall![1] as (status: {
      connected: boolean;
      connectionType: string;
    }) => void;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              libraryId: 1,
              name: downloadedInProgress.title,
              format: 3,
              pages: 100,
              pagesRead: 40,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        return new Response(
          JSON.stringify({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: 1,
                    volumeId: 1,
                    title: downloadedInProgress.title,
                    titleName: downloadedInProgress.title,
                    pages: 100,
                    pagesRead: 40,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    networkListener({ connected: true, connectionType: 'wifi' });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('1 of 2 books');
    });
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });
    networkListener({ connected: false, connectionType: 'none' });

    const markReadButton = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Mark as read'),
    );
    expect(markReadButton).toBeDefined();
    flushSync(() => {
      markReadButton!.click();
    });

    const confirmMarkReadButton = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).toBeDefined();
    flushSync(() => {
      confirmMarkReadButton!.click();
    });

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Beta Remote Unread marked as read.');
    });
    expect(target.textContent).toContain('1 of 2 books');
    expect(target.textContent).toContain('Alpha Downloaded Reading');
    fetchSpy.mockRestore();
  });

  it('renders distinct series labels across Grid, List, Continue reading, and Book actions while hiding duplicate series titles', async () => {
    const duplicateSeriesBook: BookRecord = {
      id: 'server:4:4',
      serverId: 'server',
      libraryId: 1,
      seriesId: 4,
      volumeId: 4,
      chapterId: 4,
      title: 'Computing',
      author: 'Ada Lovelace',
      series: 'Computing',
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 50,
      createdAt: '2026-01-04T00:00:00.000Z',
      lastReadAt: '2026-03-10T00:00:00.000Z',
      downloadPath: 'books/server-4-4.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };

    await reconcileBooks(server.id, [downloadedInProgress, duplicateSeriesBook]);
    await mountLibrary();

    // Continue reading currently targets duplicateSeriesBook (most recent): duplicate series is suppressed
    const continueButton = [...target.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Continue reading'),
    );
    expect(continueButton).toBeDefined();
    const continueMatchingLines = [...continueButton!.querySelectorAll('h2, p')].filter(
      (el) => el.textContent?.trim() === 'Computing',
    );
    expect(continueMatchingLines).toHaveLength(1);

    // Grid view: downloadedInProgress renders distinct series 'Computing'; duplicateSeriesBook suppresses it
    const distinctCard = target.querySelector<HTMLElement>('[data-book-id="server:1:1"]')!;
    const duplicateCard = target.querySelector<HTMLElement>('[data-book-id="server:4:4"]')!;
    expect(distinctCard).not.toBeNull();
    expect(duplicateCard).not.toBeNull();
    expect([...distinctCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
      'Computing',
    ]);
    expect([...duplicateCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
    ]);

    // Book actions modal shows distinct series for downloadedInProgress and suppresses duplicate on duplicateSeriesBook
    flushSync(() => {
      distinctCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    let dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect([...dialog.querySelectorAll('p')].map((p) => p.textContent?.trim())).toContain(
      'Computing',
    );
    flushSync(() => {
      dialog.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
    });

    flushSync(() => {
      duplicateCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(
      [...dialog.querySelectorAll('h2, p')].filter((el) => el.textContent?.trim() === 'Computing'),
    ).toHaveLength(1);
    flushSync(() => {
      dialog.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
    });

    // Switch to List view: distinct series shown, duplicate series suppressed
    const listButton = [...target.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    flushSync(() => {
      listButton.click();
    });
    const listDistinctCard = target.querySelector<HTMLElement>('[data-book-id="server:1:1"]')!;
    const listDuplicateCard = target.querySelector<HTMLElement>('[data-book-id="server:4:4"]')!;
    expect([...listDistinctCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
      'Computing',
    ]);
    expect([...listDuplicateCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
    ]);

    // Series filter still matches both books sharing book.series === 'Computing'
    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    flushSync(() => {
      filterToggle.click();
    });
    const seriesSelect = [...target.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('Series'))!
      .querySelector('select')!;
    seriesSelect.value = 'Computing';
    flushSync(() => {
      seriesSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:1', 'server:4:4']);

    // When downloadedInProgress is the most recently read book, Continue reading displays its distinct series
    await reconcileBooks(server.id, [
      { ...downloadedInProgress, lastReadAt: '2026-04-01T00:00:00.000Z' },
      duplicateSeriesBook,
    ]);
    await mountLibrary();
    const updatedContinue = [...target.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Continue reading'),
    )!;
    expect([...updatedContinue.querySelectorAll('p')].map((p) => p.textContent?.trim())).toContain(
      'Computing',
    );
  });
});
