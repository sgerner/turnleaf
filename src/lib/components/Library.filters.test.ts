// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as DatabaseModule from '../database/database';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import * as LibrarySearchModule from './library-search';
import Library from './Library.svelte';

vi.mock('./library-search', async (importOriginal) => {
  const actual = await importOriginal<typeof LibrarySearchModule>();
  return {
    ...actual,
    collectUniqueSortedValues: vi.fn(actual.collectUniqueSortedValues),
    normalizeLibrarySearch: vi.fn(actual.normalizeLibrarySearch),
  };
});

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
        onChangeServerAddress: vi.fn(),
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

  it('computes unique authors and series only when the filter panel opens and supports ARIA combobox search, keyboard navigation, Escape dismissal, and persistence', async () => {
    const collectSpy = vi.spyOn(LibrarySearchModule, 'collectUniqueSortedValues');
    collectSpy.mockClear();

    await mountLibrary();

    // Authors and series lists must not be computed while #library-filter-panel is closed
    expect(collectSpy).not.toHaveBeenCalled();

    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    );
    expect(filterToggle).not.toBeNull();
    flushSync(() => {
      filterToggle!.click();
    });

    expect(collectSpy).toHaveBeenCalledTimes(2);

    const panel = target.querySelector<HTMLElement>('#library-filter-panel');
    expect(panel).not.toBeNull();
    const authorCombobox = panel!.querySelector<HTMLInputElement>(
      '#library-author-filter[role="combobox"]',
    );
    const seriesCombobox = panel!.querySelector<HTMLInputElement>(
      '#library-series-filter[role="combobox"]',
    );
    expect(authorCombobox).not.toBeNull();
    expect(seriesCombobox).not.toBeNull();
    expect(authorCombobox!.getAttribute('aria-expanded')).toBe('false');

    // Focus/open Author combobox, narrow by typing, navigate with ArrowDown, select with Enter
    flushSync(() => {
      authorCombobox!.focus();
    });
    expect(authorCombobox!.getAttribute('aria-expanded')).toBe('true');

    authorCombobox!.value = 'hopp';
    flushSync(() => {
      authorCombobox!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const authorListbox = panel!.querySelector<HTMLElement>('#library-author-filter-listbox')!;
    const matchingOptions = [...authorListbox.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(matchingOptions).toHaveLength(1);
    expect(matchingOptions[0]?.textContent).toContain('Grace Hopper');

    flushSync(() => {
      authorCombobox!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    expect(authorCombobox!.getAttribute('aria-expanded')).toBe('false');
    expect(authorCombobox!.value).toBe('Grace Hopper');
    expect(target.textContent).toContain('Author: Grace Hopper');
    expect(target.textContent).toContain('1 of 3 books');

    const stored = await getPreferences(['libraryAuthor']);
    expect(stored.get('libraryAuthor')).toBe('Grace Hopper');

    // Escape when combobox popup is open closes only the popup and keeps focus on the combobox
    flushSync(() => {
      seriesCombobox!.click();
    });
    expect(seriesCombobox!.getAttribute('aria-expanded')).toBe('true');

    flushSync(() => {
      seriesCombobox!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(seriesCombobox!.getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();

    // Escape when combobox popups are closed dismisses #library-filter-panel and restores focus to opener
    const toggleFocusSpy = vi.spyOn(filterToggle!, 'focus');
    flushSync(() => {
      seriesCombobox!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(filterToggle!.getAttribute('aria-expanded')).toBe('false');
    await vi.waitFor(() => {
      expect(target.querySelector('#library-filter-panel')).toBeNull();
      expect(document.activeElement).toBe(filterToggle);
    });
    expect(toggleFocusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Clear Author filter via the clear button after reopening panel
    flushSync(() => {
      filterToggle!.click();
    });
    const clearAuthorBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear Author filter"]',
    );
    expect(clearAuthorBtn).not.toBeNull();
    flushSync(() => {
      clearAuthorBtn!.click();
    });
    expect(target.textContent).toContain('2 of 3 books');
  });

  it('caps Author and Series combobox options at 50 each (<= 105 option nodes total) and opens within 50 ms at 10,000 books', async () => {
    const tenThousandBooks: BookRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `server:1:${i + 1}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: (i % 3_500) + 1,
      volumeId: i + 1,
      chapterId: i + 1,
      title: `Book ${String(i).padStart(5, '0')}`,
      author: `Author ${String(i % 3_500).padStart(4, '0')}`,
      series: `Series ${String(i % 3_500).padStart(4, '0')}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 200,
      pagesRead: 10,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    }));

    const getBooksSpy = vi.spyOn(DatabaseModule, 'getBooks').mockResolvedValue(tenThousandBooks);

    try {
      await mountLibrary();

      const filterToggle = target.querySelector<HTMLButtonElement>(
        'button[aria-controls="library-filter-panel"]',
      )!;
      expect(filterToggle).not.toBeNull();

      // Warm one pass for V8 JIT, then measure fresh open samples (closing resets authors/series to EMPTY_STRINGS)
      flushSync(() => {
        filterToggle.click();
      });
      flushSync(() => {
        filterToggle.click();
      });

      let bestElapsedMs = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        const start = performance.now();
        flushSync(() => {
          filterToggle.click();
        });
        bestElapsedMs = Math.min(bestElapsedMs, performance.now() - start);
        if (sample < 2) {
          flushSync(() => {
            filterToggle.click();
          });
        }
      }

      const panel = target.querySelector<HTMLElement>('#library-filter-panel')!;
      expect(panel).not.toBeNull();
      expect(bestElapsedMs).toBeLessThan(50);

      const initialOptionNodes = panel.querySelectorAll('option, [role="option"]');
      expect(initialOptionNodes.length).toBeLessThanOrEqual(105);

      // Expand Author combobox -> capped at 50 visible options
      const authorCombobox = panel.querySelector<HTMLInputElement>('#library-author-filter')!;
      flushSync(() => {
        authorCombobox.click();
      });
      const authorOptions = panel.querySelectorAll(
        '#library-author-filter-listbox [role="option"]',
      );
      expect(authorOptions.length).toBe(50);
      expect(panel.querySelectorAll('option, [role="option"]').length).toBeLessThanOrEqual(105);

      // Expand Series combobox -> capped at 50 visible options
      const seriesCombobox = panel.querySelector<HTMLInputElement>('#library-series-filter')!;
      flushSync(() => {
        seriesCombobox.click();
      });
      const seriesOptions = panel.querySelectorAll(
        '#library-series-filter-listbox [role="option"]',
      );
      expect(seriesOptions.length).toBe(50);
      expect(panel.querySelectorAll('option, [role="option"]').length).toBeLessThanOrEqual(105);
    } finally {
      getBooksSpy.mockRestore();
    }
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
    const seriesCombobox = target.querySelector<HTMLInputElement>(
      '#library-series-filter[role="combobox"]',
    )!;
    flushSync(() => {
      seriesCombobox.focus();
    });
    seriesCombobox.value = 'Computing';
    flushSync(() => {
      seriesCombobox.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => {
      seriesCombobox.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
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
