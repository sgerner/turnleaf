// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { setLocalePreference } from '../i18n/index.svelte';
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
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    await setLocalePreference('system');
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

  it('filters multilingual titles and authors in Library without stripping Indic matras or Japanese kana voicing', async () => {
    const hindiBook: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:101',
      chapterId: 101,
      title: 'किताब और कहानियाँ',
      author: 'प्रेमचंद',
      series: 'हिन्दी संग्रह',
    };
    const japaneseBook: BookRecord = {
      ...remoteUnread,
      id: 'server:1:102',
      chapterId: 102,
      title: 'ぎんこう物語',
      author: '夏目漱石',
      series: '文学',
    };
    const frenchBook: BookRecord = {
      ...remoteUnread,
      id: 'server:1:103',
      chapterId: 103,
      title: 'Café des Rêves',
      author: 'Émile Zola',
      series: 'Classiques',
    };
    await reconcileBooks(server.id, [hindiBook, japaneseBook, frenchBook]);
    await mountLibrary();

    const searchInput = target.querySelector<HTMLInputElement>('[data-library-search]');
    expect(searchInput).not.toBeNull();

    searchInput!.value = 'कुतुब';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(target.querySelectorAll('article[data-book-id]')).toHaveLength(0);

    searchInput!.value = 'किताब';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      [...target.querySelectorAll('article[data-book-id]')].map((node) =>
        node.getAttribute('data-book-id'),
      ),
    ).toEqual(['server:1:101']);

    searchInput!.value = 'きんこう';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(target.querySelectorAll('article[data-book-id]')).toHaveLength(0);

    searchInput!.value = 'ぎんこう';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      [...target.querySelectorAll('article[data-book-id]')].map((node) =>
        node.getAttribute('data-book-id'),
      ),
    ).toEqual(['server:1:102']);

    searchInput!.value = 'cafe';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      [...target.querySelectorAll('article[data-book-id]')].map((node) =>
        node.getAttribute('data-book-id'),
      ),
    ).toEqual(['server:1:103']);
  });

  it('re-translates the sync error banner live when switching uiLocale in Settings', async () => {
    const rawState = JSON.parse(
      window.localStorage.getItem('turnleaf_browser_database_v1') ?? '{}',
    ) as Record<string, unknown>;
    rawState.syncQueue = {
      [downloadedInProgress.id]: {
        bookId: downloadedInProgress.id,
        serverId: server.id,
        payloadJson: '{"pageNum":40}',
        attemptCount: 1,
        lastAttemptAt: '2026-09-07T00:00:01.000Z',
        lastError: JSON.stringify({
          v: 1,
          kind: 'kavita',
          code: 'http_status',
          params: { status: 503 },
        }),
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:01.000Z',
        revision: 1,
      },
    };
    window.localStorage.setItem('turnleaf_browser_database_v1', JSON.stringify(rawState));

    await setLocalePreference('en');
    await mountLibrary();

    await vi.waitFor(() => {
      expect(target.querySelector('[data-sync-last-error]')?.textContent).toContain(
        'Kavita returned an error (503).',
      );
    });

    const settingsButton = target.querySelector<HTMLButtonElement>('[data-library-settings]');
    expect(settingsButton).not.toBeNull();
    flushSync(() => {
      settingsButton!.click();
    });

    const languageSelect = document.querySelector<HTMLSelectElement>('[data-language-select]');
    expect(languageSelect).not.toBeNull();
    languageSelect!.value = 'ja';
    flushSync(() => {
      languageSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(target.querySelector('[data-sync-last-error]')?.textContent).toContain(
        'Kavita がエラーを返しました（503）。',
      );
    });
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
