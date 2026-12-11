// @vitest-environment jsdom

import { Network } from '@capacitor/network';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as DatabaseModule from '../database/database';
import {
  getPreferences,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { SUPPORTED_LOCALES, setLocalePreference, t } from '../i18n/index.svelte';
import type { RegisterBackHandler } from '../native/back-button';
import * as ShelvesModule from '../database/shelves';
import * as SeriesMetadataModule from '../library/series-metadata';
import * as LibrarySearchModule from './library-search';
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
  let appStage: HTMLDivElement;
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;
  let activeBackHandler: (() => boolean | Promise<boolean>) | null = null;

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
    appStage = document.createElement('div');
    appStage.className = 'app-stage';
    target = document.createElement('div');
    appStage.appendChild(target);
    document.body.appendChild(appStage);
    activeBackHandler = null;
    await setLocalePreference('en');
    await saveServer(server);
    await reconcileBooks(server.id, [downloadedInProgress, remoteUnread, downloadedCompleted]);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    await setLocalePreference('en');
    appStage.remove();
  });

  const registerBackHandler: RegisterBackHandler = (handler) => {
    activeBackHandler = handler;
    return () => {
      if (activeBackHandler === handler) {
        activeBackHandler = null;
      }
    };
  };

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
        registerBackHandler,
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await vi.waitFor(() => {
      expect(target.textContent).not.toContain(t('library.openingSavedLibrary'));
    });
    flushSync();
  }

  function getFilterControls(): {
    downloadedButton: HTMLButtonElement;
    readingStatusSelect: HTMLSelectElement;
  } {
    const group = target.querySelector('[role="group"][aria-label="Library filters"]');
    expect(group).not.toBeNull();
    const buttons = [...group!.querySelectorAll('button')];
    const downloadedButton = buttons.find((button) =>
      button.textContent?.includes('Downloaded Only'),
    );
    const readingStatusSelect = group!.querySelector<HTMLSelectElement>(
      '#library-reading-status-filter',
    );
    expect(downloadedButton).toBeDefined();
    expect(readingStatusSelect).not.toBeNull();
    return {
      downloadedButton: downloadedButton!,
      readingStatusSelect: readingStatusSelect!,
    };
  }

  function setReadingStatusFilter(select: HTMLSelectElement, value: string): void {
    select.value = value;
    flushSync(() => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('uses false and not-completed defaults when filter preferences are missing or invalid', async () => {
    await mountLibrary();

    let controls = getFilterControls();
    expect(controls.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(controls.readingStatusSelect.value).toBe('not-completed');
    expect(controls.readingStatusSelect.classList.contains('min-h-11')).toBe(true);
    expect(target.textContent).toContain('2 of 3 books');

    await setPreference('libraryDownloadedOnly', 'invalid');
    await setPreference('libraryReadingStatus', 'unexpected');
    await mountLibrary();

    controls = getFilterControls();
    expect(controls.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(controls.readingStatusSelect.value).toBe('not-completed');
    expect(target.textContent).toContain('2 of 3 books');
  });

  it('filters all five reading statuses, migrates legacy libraryHideCompleted, and shows active status in empty state', async () => {
    const singlePageInProgress: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:4',
      seriesId: 4,
      volumeId: 4,
      chapterId: 4,
      title: 'Delta Single-Page Reading',
      author: 'Katherine Johnson',
      series: 'Orbits',
      pages: 1,
      pagesRead: 1,
      hasActiveLocator: true,
      localPercentage: 0.45,
      downloadPath: 'books/server-1-4.epub',
      downloadStatus: 'available',
    };

    await reconcileBooks(server.id, [
      downloadedInProgress,
      remoteUnread,
      downloadedCompleted,
      singlePageInProgress,
    ]);
    await saveLocalProgress(singlePageInProgress, 'epubcfi(/6/2!/4/2)', null, 0.45);

    // Legacy libraryHideCompleted='false' migrates to 'all' and persists libraryReadingStatus
    await setPreference('libraryHideCompleted', 'false');
    await mountLibrary();

    let { readingStatusSelect } = getFilterControls();
    expect(readingStatusSelect.value).toBe('all');
    expect(target.textContent).toContain('4 of 4 books');
    expect((await getPreferences(['libraryReadingStatus'])).get('libraryReadingStatus')).toBe(
      'all',
    );

    // Filter to Unread
    setReadingStatusFilter(readingStatusSelect, 'unread');
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:2']);

    // Filter to In progress (includes single-page book with active locator)
    setReadingStatusFilter(readingStatusSelect, 'in-progress');
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:1', 'server:1:4']);

    // Filter to Completed
    setReadingStatusFilter(readingStatusSelect, 'completed');
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:3']);

    // Filter to Not completed
    setReadingStatusFilter(readingStatusSelect, 'not-completed');
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:2', 'server:1:1', 'server:1:4']);

    // Empty state names the active reading-status filter and resets to 'all' on clear
    await reconcileBooks(server.id, [
      downloadedInProgress,
      remoteUnread,
      { ...downloadedCompleted, pagesRead: 0, lastReadAt: null },
    ]);
    await setPreference('libraryReadingStatus', 'completed');
    await mountLibrary();

    expect(target.textContent).toContain('No books match active filters: Status: Completed.');
    const clearBtn = [...target.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Clear filters'),
    );
    expect(clearBtn).toBeDefined();
    flushSync(() => {
      clearBtn!.click();
    });
    readingStatusSelect = getFilterControls().readingStatusSelect;
    expect(readingStatusSelect.value).toBe('all');
    expect(target.textContent).toContain('4 of 4 books');
  });

  it('persists toolbar filter selections across remounts while keeping continueBook and transient search intact', async () => {
    await mountLibrary();

    const { downloadedButton, readingStatusSelect } = getFilterControls();
    flushSync(() => {
      downloadedButton.click();
    });
    expect(downloadedButton.getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('1 of 3 books');

    setReadingStatusFilter(readingStatusSelect, 'all');
    expect(readingStatusSelect.value).toBe('all');
    expect(target.textContent).toContain('2 of 3 books');

    const searchInput = target.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Gamma';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(target.textContent).toContain('1 of 3 books');

    const stored = await getPreferences(['libraryDownloadedOnly', 'libraryReadingStatus']);
    expect(stored.get('libraryDownloadedOnly')).toBe('true');
    expect(stored.get('libraryReadingStatus')).toBe('all');

    await mountLibrary();

    const remountedControls = getFilterControls();
    expect(remountedControls.downloadedButton.getAttribute('aria-pressed')).toBe('true');
    expect(remountedControls.readingStatusSelect.value).toBe('all');
    expect(target.querySelector<HTMLInputElement>('#library-search')?.value).toBe('');
    expect(target.textContent).toContain('2 of 3 books');
    expect(target.textContent).toContain('Continue reading');
    expect(target.textContent).toContain('Alpha Downloaded Reading');
  });

  it('persists clearFilters resets from both toolbar and empty-state buttons across remounts', async () => {
    await setPreference('libraryDownloadedOnly', 'true');
    await setPreference('libraryReadingStatus', 'not-completed');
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

    let controls = getFilterControls();
    expect(controls.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(controls.readingStatusSelect.value).toBe('all');
    expect(target.textContent).toContain('3 of 3 books');

    await setPreference('libraryDownloadedOnly', 'true');
    await setPreference('libraryReadingStatus', 'not-completed');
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

    controls = getFilterControls();
    expect(controls.downloadedButton.getAttribute('aria-pressed')).toBe('false');
    expect(controls.readingStatusSelect.value).toBe('all');
    expect(target.textContent).toContain('3 of 3 books');
  });

  it('caps Author and Series combobox options at 50 each with a large catalog', async () => {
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

      flushSync(() => {
        filterToggle.click();
      });

      const panel = target.querySelector<HTMLElement>('#library-filter-panel')!;
      expect(panel).not.toBeNull();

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
    const continueButton = target.querySelector<HTMLButtonElement>('[data-continue-reading]');
    expect(continueButton).not.toBeNull();
    expect(continueButton!.querySelector('h2, p, div')).toBeNull();
    const continueMatchingLines = [
      ...continueButton!.querySelectorAll(
        '[data-continue-title], [data-continue-author], [data-continue-series]',
      ),
    ].filter((el) => el.textContent?.trim() === 'Computing');
    expect(continueMatchingLines).toHaveLength(1);

    // Grid view: downloadedInProgress renders distinct series 'Computing'; duplicateSeriesBook suppresses it
    const distinctCard = target.querySelector<HTMLElement>('[data-book-id="server:1:1"]')!;
    const duplicateCard = target.querySelector<HTMLElement>('[data-book-id="server:4:4"]')!;
    expect(distinctCard).not.toBeNull();
    expect(duplicateCard).not.toBeNull();
    expect([...distinctCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
      'Computing · 2 KB',
    ]);
    expect([...duplicateCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
      '2 KB',
    ]);

    // Book actions modal shows distinct series for downloadedInProgress and suppresses duplicate on duplicateSeriesBook
    flushSync(() => {
      distinctCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    let dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect([...dialog.querySelectorAll('p')].map((p) => p.textContent?.trim())).toContain(
      'Computing · 2 KB',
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
      'Computing · 2 KB',
    ]);
    expect([...listDuplicateCard.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual([
      'Ada Lovelace',
      '2 KB',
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
    const updatedContinue = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    expect(updatedContinue.querySelector('h2, p, div')).toBeNull();
    expect(updatedContinue.querySelector('[data-continue-series]')?.textContent?.trim()).toBe(
      'Computing',
    );
  });

  it('facets author and series options by search, saved downloads, and reading status', async () => {
    await mountLibrary();
    const { downloadedButton, readingStatusSelect } = getFilterControls();
    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    flushSync(() => filterToggle.click());

    const optionCount = (id: string): number =>
      Number(
        target
          .querySelector(id)
          ?.closest('[data-total-options]')
          ?.getAttribute('data-total-options'),
      );

    expect(optionCount('#library-author-filter')).toBe(2);
    expect(optionCount('#library-series-filter')).toBe(2);
    flushSync(() => downloadedButton.click());
    expect(optionCount('#library-author-filter')).toBe(1);
    expect(optionCount('#library-series-filter')).toBe(1);
    setReadingStatusFilter(readingStatusSelect, 'all');
    expect(optionCount('#library-author-filter')).toBe(2);
    expect(optionCount('#library-series-filter')).toBe(2);
    setReadingStatusFilter(readingStatusSelect, 'completed');
    expect(optionCount('#library-author-filter')).toBe(1);
    expect(optionCount('#library-series-filter')).toBe(1);

    const search = target.querySelector<HTMLInputElement>('#library-search')!;
    search.value = 'Gamma';
    flushSync(() => search.dispatchEvent(new Event('input', { bubbles: true })));
    expect(optionCount('#library-author-filter')).toBe(1);
    expect(optionCount('#library-series-filter')).toBe(1);
  });

  it('pivots by series and author from Book actions (including eponymous starters), persists preferences, and keeps chips visible across startup restore and Back collapse', async () => {
    const eponymousStarter: BookRecord = {
      id: 'server:4:4',
      serverId: 'server',
      libraryId: 1,
      seriesId: 4,
      volumeId: 4,
      chapterId: 4,
      title: 'Analytical Engine',
      author: 'Ada Lovelace',
      series: 'Analytical Engine',
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 10,
      createdAt: '2026-01-04T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: 'books/server-4-4.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    const paddedSequel: BookRecord = {
      id: 'server:4:5',
      serverId: 'server',
      libraryId: 1,
      seriesId: 4,
      volumeId: 5,
      chapterId: 5,
      title: 'Zeta Sequel',
      author: '  Ada Lovelace  ',
      series: '  Analytical Engine  ',
      descriptionHtml: null,
      format: 'epub',
      pages: 110,
      pagesRead: 0,
      createdAt: '2026-01-05T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const blankMetadataBook: BookRecord = {
      id: 'server:5:6',
      serverId: 'server',
      libraryId: 1,
      seriesId: 5,
      volumeId: 6,
      chapterId: 6,
      title: 'Standalone Memo',
      author: '   ',
      series: null,
      descriptionHtml: null,
      format: 'epub',
      pages: 60,
      pagesRead: 0,
      createdAt: '2026-01-06T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await reconcileBooks(server.id, [
      eponymousStarter,
      remoteUnread,
      blankMetadataBook,
      paddedSequel,
    ]);
    await mountLibrary();

    // Blank/missing series and author omit both pivot buttons
    const standaloneCard = target.querySelector<HTMLElement>('[data-book-id="server:5:6"]')!;
    flushSync(() => {
      standaloneCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    let dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector('[data-book-action-filter-series]')).toBeNull();
    expect(dialog.querySelector('[data-book-action-filter-author]')).toBeNull();
    flushSync(() => {
      dialog.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
    });
    await tick();

    // Eponymous starter suppresses duplicate static <p> subtitle while exposing min-h-11 series pivot button
    const eponymousCard = target.querySelector<HTMLElement>('[data-book-id="server:4:4"]')!;
    flushSync(() => {
      eponymousCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(
      [...dialog.querySelectorAll('h2, p')].filter(
        (el) => el.textContent?.trim() === 'Analytical Engine',
      ),
    ).toHaveLength(1);

    const seriesPivotBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-book-action-filter-series]',
    )!;
    const authorPivotBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-book-action-filter-author]',
    )!;
    expect(seriesPivotBtn).not.toBeNull();
    expect(authorPivotBtn).not.toBeNull();
    expect(seriesPivotBtn.classList.contains('min-h-11')).toBe(true);
    expect(authorPivotBtn.classList.contains('min-h-11')).toBe(true);
    expect(seriesPivotBtn.textContent?.trim()).toBe('Filter by series: Analytical Engine');
    expect(authorPivotBtn.textContent?.trim()).toBe('Filter by author: Ada Lovelace');

    flushSync(() => {
      seriesPivotBtn.click();
    });
    await tick();
    await Promise.resolve();

    // Dialog closes, filter panel stays collapsed, active series chip renders and receives focus
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(target.querySelector('#library-filter-panel')).toBeNull();
    const seriesChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')!;
    expect(seriesChip).not.toBeNull();
    expect(seriesChip.classList.contains('min-h-11')).toBe(true);
    expect(seriesChip.textContent?.trim()).toBe('Series: Analytical Engine');
    expect(seriesChip.getAttribute('aria-label')).toBe('Series: Analytical Engine, clear filter');
    expect(document.activeElement).toBe(seriesChip);
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:4:4', 'server:4:5']);
    expect((await getPreferences(['librarySeries'])).get('librarySeries')).toBe(
      'Analytical Engine',
    );

    // Startup restore keeps filtersVisible false while rendering the active chip
    await mountLibrary();
    expect(target.querySelector('#library-filter-panel')).toBeNull();
    expect(target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')).not.toBeNull();
    expect(target.textContent).toContain('2 of 6 books');

    // Opening #library-filter-panel and pressing Android Back collapses the panel while preserving the chip
    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    flushSync(() => {
      filterToggle.click();
    });
    expect(target.querySelector('#library-filter-panel')).not.toBeNull();
    expect(activeBackHandler).not.toBeNull();

    const handled = await activeBackHandler!();
    flushSync();
    expect(handled).toBe(true);
    expect(filterToggle.getAttribute('aria-expanded')).toBe('false');
    await vi.waitFor(() => {
      expect(target.querySelector('#library-filter-panel')).toBeNull();
    });
    expect(target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')).not.toBeNull();
  });

  it('keeps Book actions filter pivots enabled when offline and when remoteAvailable is false', async () => {
    const removedRemoteBook: BookRecord = {
      ...remoteUnread,
      id: 'server:9:9',
      title: 'Offline Orphaned Volume',
      author: 'Grace Hopper',
      series: 'Compilers',
      downloadPath: null,
      downloadStatus: 'none',
      remoteAvailable: false,
    };

    await reconcileBooks(server.id, [downloadedInProgress, remoteUnread, removedRemoteBook]);
    await mountLibrary();

    const orphanCard = target.querySelector<HTMLElement>('[data-book-id="server:9:9"]')!;
    flushSync(() => {
      orphanCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });

    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    const dialogButtons = [...dialog.querySelectorAll('button')];
    const openBtn = dialogButtons.find((b) => b.textContent?.includes('Download and open'))!;
    const downloadBtn = dialogButtons.find((b) => b.textContent?.includes('Download for offline'))!;
    const syncBtn = dialogButtons.find((b) => b.textContent?.includes('Sync furthest read'))!;
    expect(openBtn.disabled).toBe(true);
    expect(downloadBtn.disabled).toBe(true);
    expect(syncBtn.disabled).toBe(true);

    const seriesPivot = dialog.querySelector<HTMLButtonElement>(
      '[data-book-action-filter-series]',
    )!;
    const authorPivot = dialog.querySelector<HTMLButtonElement>(
      '[data-book-action-filter-author]',
    )!;
    expect(seriesPivot.disabled).toBe(false);
    expect(authorPivot.disabled).toBe(false);

    flushSync(() => {
      authorPivot.click();
    });
    await tick();
    await Promise.resolve();

    expect(target.querySelector('[role="dialog"]')).toBeNull();
    const authorChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="author"]')!;
    expect(authorChip).not.toBeNull();
    expect(document.activeElement).toBe(authorChip);
    expect(
      [...target.querySelectorAll('[data-book-id]')].map((el) => el.getAttribute('data-book-id')),
    ).toEqual(['server:1:2', 'server:9:9']);
    expect((await getPreferences(['libraryAuthor'])).get('libraryAuthor')).toBe('Grace Hopper');
  });

  it('resets scrollContainer.scrollTop to 0 and schedules virtual window updates across combobox, pivot, and chip handlers', async () => {
    const manyBooks: BookRecord[] = Array.from({ length: 30 }, (_, index) => ({
      id: `server:10:${index + 1}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: (index % 3) + 1,
      volumeId: index + 1,
      chapterId: index + 1,
      title: `Volume ${String(index + 1).padStart(2, '0')}`,
      author: index % 2 === 0 ? 'Ursula K. Le Guin' : 'Octavia E. Butler',
      series: index % 3 === 0 ? 'Earthsea' : 'Patternist',
      descriptionHtml: null,
      format: 'epub',
      pages: 200,
      pagesRead: 10,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: 'books/local.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    }));

    await reconcileBooks(server.id, manyBooks);
    await mountLibrary();

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

    try {
      // 1. FilterCombobox author selection resets scrollTop and calls scheduleVirtualWindow
      const filterToggle = target.querySelector<HTMLButtonElement>(
        'button[aria-controls="library-filter-panel"]',
      )!;
      flushSync(() => {
        filterToggle.click();
      });
      const authorCombobox = target.querySelector<HTMLInputElement>(
        '#library-author-filter[role="combobox"]',
      )!;
      appStage.scrollTop = 920;
      rafSpy.mockClear();

      flushSync(() => {
        authorCombobox.focus();
      });
      authorCombobox.value = 'Ursula K. Le Guin';
      flushSync(() => {
        authorCombobox.dispatchEvent(new Event('input', { bubbles: true }));
      });
      flushSync(() => {
        authorCombobox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );
      });
      expect(appStage.scrollTop).toBe(0);
      expect(rafSpy).toHaveBeenCalled();

      // Collapse panel so active chips operate with filtersVisible === false
      flushSync(() => {
        filterToggle.click();
      });
      await vi.waitFor(() => {
        expect(target.querySelector('#library-filter-panel')).toBeNull();
      });

      // 2. Book actions series pivot resets scrollTop and calls scheduleVirtualWindow
      appStage.scrollTop = 640;
      const firstCard = target.querySelector<HTMLElement>('[data-book-id="server:10:1"]')!;
      flushSync(() => {
        firstCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
      });
      const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
      rafSpy.mockClear();
      flushSync(() => {
        dialog.querySelector<HTMLButtonElement>('[data-book-action-filter-series]')!.click();
      });
      await tick();
      await Promise.resolve();
      expect(appStage.scrollTop).toBe(0);
      expect(rafSpy).toHaveBeenCalled();

      // 3. Dismissing series chip resets scrollTop, schedules virtual window, and focuses remaining author chip
      appStage.scrollTop = 480;
      rafSpy.mockClear();
      const seriesChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')!;
      const authorChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="author"]')!;
      seriesChip.focus();
      flushSync(() => {
        seriesChip.click();
      });
      expect(appStage.scrollTop).toBe(0);
      expect(rafSpy).toHaveBeenCalled();
      expect(target.querySelector('[data-filter-chip="series"]')).toBeNull();
      expect(document.activeElement).toBe(authorChip);

      // 4. Dismissing final author chip resets scrollTop, schedules virtual window, and focuses #library-results
      appStage.scrollTop = 320;
      rafSpy.mockClear();
      flushSync(() => {
        authorChip.click();
      });
      expect(appStage.scrollTop).toBe(0);
      expect(rafSpy).toHaveBeenCalled();
      expect(target.querySelector('[data-filter-chip]')).toBeNull();
      expect(document.activeElement?.id).toBe('library-results');
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('moves focus to the remaining chip or #library-results when unmounting a midpoint card', async () => {
    const secondAdaBook: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:9',
      volumeId: 9,
      chapterId: 9,
      title: 'Middle Analytical Engine Notes',
      author: 'Ada Lovelace',
      series: 'Computing',
      downloadPath: null,
      downloadStatus: 'none',
      pagesRead: 10,
      lastReadAt: null,
    };

    await reconcileBooks(server.id, [downloadedInProgress, secondAdaBook, remoteUnread]);
    await setPreference('libraryAuthor', 'Ada Lovelace');
    await mountLibrary();

    const authorChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="author"]')!;
    expect(authorChip).not.toBeNull();

    // Focus the midpoint non-downloaded card's actions button, then filter it out via Downloaded Only
    // without moving browser focus first (simulating keyboard/programmatic filter or card unmount while card holds focus)
    const midpointCard = target.querySelector<HTMLElement>('[data-book-id="server:1:9"]')!;
    const midpointActions = midpointCard.querySelector<HTMLButtonElement>('[data-book-actions]')!;
    midpointActions.focus();
    expect(document.activeElement).toBe(midpointActions);

    const { downloadedButton } = getFilterControls();
    flushSync(() => {
      downloadedButton.click();
    });
    expect(target.querySelector('[data-book-id="server:1:9"]')).toBeNull();
    expect(document.activeElement).toBe(authorChip);

    // Dismiss author chip, restore midpoint card, focus it, and unmount it with zero active chips -> #library-results
    flushSync(() => {
      authorChip.click();
    });
    flushSync(() => {
      downloadedButton.click();
    });
    const restoredMidpointActions = target
      .querySelector<HTMLElement>('[data-book-id="server:1:9"]')!
      .querySelector<HTMLButtonElement>('[data-book-actions]')!;
    restoredMidpointActions.focus();
    expect(document.activeElement).toBe(restoredMidpointActions);

    flushSync(() => {
      downloadedButton.click();
    });
    expect(target.querySelector('[data-book-id="server:1:9"]')).toBeNull();
    expect(document.activeElement?.id).toBe('library-results');
  });

  it('renders localized Book actions pivots and dismissible chips with focus retention across all 8 locales', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      await setPreference('libraryAuthor', '');
      await setPreference('librarySeries', '');
      expect(await setLocalePreference(locale.code)).toBe(true);
      await mountLibrary();

      const card = target.querySelector<HTMLElement>('[data-book-id="server:1:1"]')!;
      flushSync(() => {
        card.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
      });

      const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
      const seriesPivot = dialog.querySelector<HTMLButtonElement>(
        '[data-book-action-filter-series]',
      )!;
      const authorPivot = dialog.querySelector<HTMLButtonElement>(
        '[data-book-action-filter-author]',
      )!;

      expect(seriesPivot.textContent?.trim()).toBe(
        t('bookActions.filterBySeries', { series: 'Computing' }),
      );
      expect(authorPivot.textContent?.trim()).toBe(
        t('bookActions.filterByAuthor', { author: 'Ada Lovelace' }),
      );
      expect(seriesPivot.textContent).toContain('Computing');
      expect(authorPivot.textContent).toContain('Ada Lovelace');

      flushSync(() => {
        seriesPivot.click();
      });
      await tick();
      await Promise.resolve();

      const seriesChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')!;
      expect(seriesChip).not.toBeNull();
      const visibleText = seriesChip.textContent?.trim() ?? '';
      const ariaLabel = seriesChip.getAttribute('aria-label') ?? '';
      expect(visibleText).toBe(t('library.chipSeries', { series: 'Computing' }));
      expect(ariaLabel).toBe(t('library.clearSeriesChipAriaLabel', { series: 'Computing' }));
      expect(ariaLabel.startsWith(visibleText)).toBe(true);
      expect(document.activeElement).toBe(seriesChip);

      flushSync(() => {
        seriesChip.click();
      });
      expect(document.activeElement?.id).toBe('library-results');
    }
  });

  it('announces 50 of 120 options in FilterCombobox and preserves draftQuery on null relatedTarget blur until Escape, Clear, or selection', async () => {
    const booksWith120Authors: BookRecord[] = Array.from({ length: 120 }, (_, i) => ({
      id: `server:120:${i + 1}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: i + 1,
      volumeId: 1,
      chapterId: i + 1,
      title: `Catalog Entry ${String(i + 1).padStart(3, '0')}`,
      author: `Author ${String(i + 1).padStart(3, '0')}`,
      writers: [`Author ${String(i + 1).padStart(3, '0')}`],
      series: `Series ${String(i + 1).padStart(3, '0')}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 180,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    }));

    const getBooksSpy = vi.spyOn(DatabaseModule, 'getBooks').mockResolvedValue(booksWith120Authors);
    try {
      await mountLibrary();

      const filterToggle = target.querySelector<HTMLButtonElement>(
        'button[aria-controls="library-filter-panel"]',
      )!;
      flushSync(() => filterToggle.click());

      const panel = target.querySelector<HTMLElement>('#library-filter-panel')!;
      const authorInput = panel.querySelector<HTMLInputElement>('#library-author-filter')!;
      const authorWrapper = authorInput.closest('[data-total-options]')!;
      const liveStatus = () =>
        authorWrapper.querySelector('[role="status"][aria-live="polite"]')?.textContent?.trim() ??
        '';
      const footerText = () =>
        authorWrapper.querySelector('[data-combobox-footer]')?.textContent?.trim() ?? '';

      flushSync(() => {
        authorInput.focus();
        authorInput.click();
      });

      expect(panel.querySelectorAll('#library-author-filter-listbox [role="option"]')).toHaveLength(
        50,
      );
      expect(footerText()).toBe('Showing 50 of 120 options. Type to narrow.');
      expect(liveStatus()).toBe('Showing 50 of 120 options. Type to narrow.');

      // Narrow to "Author 0" -> matches Author 001..099, 100..109, 110, 120 (111 matches > 50 cap)
      authorInput.value = 'Author 0';
      flushSync(() => {
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(footerText()).toBe('Showing 50 of 111 options. Type to narrow.');
      expect(liveStatus()).toBe('Showing 50 of 111 options. Type to narrow.');

      // Narrow to "Author 11" -> matches Author 011 + Author 110..Author 119 (11 matches <= 50 cap)
      authorInput.value = 'Author 11';
      flushSync(() => {
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(authorWrapper.querySelector('[data-combobox-footer]')).toBeNull();
      expect(liveStatus()).toBe('11 options available.');

      // Blur / focusout with relatedTarget: null closes the listbox and resets draftQuery
      flushSync(() => {
        authorInput.blur();
        authorInput.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
        );
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
      expect(authorInput.value).toBe('');

      // Re-type, press Escape -> clears draftQuery and closes listbox while keeping filter panel open
      flushSync(() => {
        authorInput.focus();
        authorInput.value = 'Author 11';
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('true');
      flushSync(() => {
        authorInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
      expect(authorInput.value).toBe('');
      expect(target.querySelector('#library-filter-panel')).not.toBeNull();

      // Re-type, then click Clear -> clears draftQuery and closes listbox
      flushSync(() => {
        authorInput.focus();
        authorInput.value = 'Author 120';
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(authorInput.value).toBe('Author 120');

      const clearBtn = authorWrapper.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear Author filter"]',
      )!;
      flushSync(() => clearBtn.click());
      expect(authorInput.value).toBe('');
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');

      // Re-type, then select matching option -> commits selection and clears draft
      flushSync(() => {
        authorInput.focus();
        authorInput.value = 'Author 120';
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const matchedOption = panel.querySelector<HTMLElement>(
        '#library-author-filter-listbox-option-0',
      )!;
      expect(matchedOption.textContent?.trim()).toBe('Author 120');
      flushSync(() => matchedOption.click());
      expect(authorInput.value).toBe('Author 120');
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
    } finally {
      getBooksSpy.mockRestore();
    }
  });

  it('renders Book actions buttons above a 4-line expandable 209-word synopsis, scrolls .dialog-body via keyboard, and preserves 200% reflow classes', async () => {
    const synopsis209Words = Array.from({ length: 209 }, (_, idx) => `word${idx + 1}`).join(' ');
    const longSynopsisBook: BookRecord = {
      ...downloadedInProgress,
      id: 'server:209:1',
      descriptionHtml: `<p>${synopsis209Words}</p>`,
    };

    await reconcileBooks(server.id, [longSynopsisBook]);
    const getBookByIdSpy = vi
      .spyOn(DatabaseModule, 'getBookById')
      .mockResolvedValue(longSynopsisBook);
    try {
      await mountLibrary();

      // Header wraps without truncating <h1>Turnleaf</h1>, and empty #library-search uses compact right padding
      const h1 = target.querySelector<HTMLElement>('header h1')!;
      expect(h1.classList.contains('truncate')).toBe(false);
      expect(h1.closest('header')?.classList.contains('flex-wrap')).toBe(true);

      const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
      expect(searchInput.classList.contains('pr-3')).toBe(true);
      expect(searchInput.classList.contains('pr-14')).toBe(false);

      searchInput.value = 'Alpha';
      flushSync(() => searchInput.dispatchEvent(new Event('input', { bubbles: true })));
      expect(searchInput.classList.contains('pr-14')).toBe(true);

      searchInput.value = '';
      flushSync(() => searchInput.dispatchEvent(new Event('input', { bubbles: true })));
      expect(searchInput.classList.contains('pr-3')).toBe(true);

      // Open Book actions on the 209-word synopsis book
      const card = target.querySelector<HTMLElement>('[data-book-id="server:209:1"]')!;
      flushSync(() => {
        card.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
      });
      await vi.waitFor(() => {
        expect(target.querySelector('#book-actions-synopsis')).not.toBeNull();
      });
      flushSync();

      const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
      const openBookBtn = [...dialog.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Open book'),
      )!;
      const synopsisEl = dialog.querySelector<HTMLElement>('#book-actions-synopsis')!;
      const toggleBtn = dialog.querySelector<HTMLButtonElement>('[data-book-synopsis-toggle]')!;

      // Action buttons appear above synopsis
      expect(
        Boolean(openBookBtn.compareDocumentPosition(synopsisEl) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);

      // Clamped to 4 lines initially, toggles full text on click
      expect(synopsisEl.classList.contains('line-clamp-4')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(toggleBtn.textContent?.trim()).toBe('Show full synopsis');

      flushSync(() => toggleBtn.click());
      expect(synopsisEl.classList.contains('line-clamp-4')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(toggleBtn.textContent?.trim()).toBe('Show less synopsis');

      // Overflowing .dialog-body scrolls via keyboard keys from Open book button
      const dialogBody = dialog.querySelector<HTMLElement>('.dialog-body')!;
      Object.defineProperty(dialogBody, 'clientHeight', { value: 240, configurable: true });
      Object.defineProperty(dialogBody, 'scrollHeight', { value: 960, configurable: true });
      dialogBody.scrollTop = 0;

      openBookBtn.focus();
      openBookBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
      expect(dialogBody.scrollTop).toBe(40);
      openBookBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
      );
      expect(dialogBody.scrollTop).toBe(720);
      openBookBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
      );
      expect(dialogBody.scrollTop).toBe(0);

      flushSync(() => {
        dialog.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
      });
      await tick();

      // Open Settings -> Change server address -> serverAddressEditor applies min-w-0
      flushSync(() => {
        target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
      });
      const settingsDialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
      const changeAddrBtn = [...settingsDialog.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Change server address'),
      )!;
      flushSync(() => changeAddrBtn.click());

      const urlInput = settingsDialog.querySelector<HTMLInputElement>('#settings-server-url')!;
      const addressForm = urlInput.closest('form')!;
      expect(addressForm.classList.contains('min-w-0')).toBe(true);
      expect(urlInput.classList.contains('min-w-0')).toBe(true);
      expect(urlInput.closest('label')?.classList.contains('min-w-0')).toBe(true);
    } finally {
      getBookByIdSpy.mockRestore();
    }
  });

  it('hides role="listbox", clears aria-expanded and aria-controls, and renders No matches outside listbox on unmatched combobox queries', async () => {
    await mountLibrary();

    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    flushSync(() => {
      filterToggle.click();
    });

    const panel = target.querySelector<HTMLElement>('#library-filter-panel')!;
    const checkComboboxUnmatchedState = (
      inputId: string,
      matchingQuery: string,
      dismissMode: 'escape' | 'enter',
    ): void => {
      const input = panel.querySelector<HTMLInputElement>(`#${inputId}[role="combobox"]`)!;
      const listbox = panel.querySelector<HTMLElement>(`#${inputId}-listbox[role="listbox"]`)!;
      const wrapper = input.closest('[data-total-options]')!;
      const status = wrapper.querySelector<HTMLElement>('[role="status"]')!;

      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(input.getAttribute('aria-controls')).toBeNull();
      expect(input.getAttribute('aria-activedescendant')).toBeNull();
      expect(listbox.hidden).toBe(true);

      flushSync(() => {
        input.focus();
        input.click();
      });
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(input.getAttribute('aria-controls')).toBe(`${inputId}-listbox`);
      expect(listbox.hidden).toBe(false);
      expect(listbox.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
      expect(listbox.querySelector('p')).toBeNull();

      // Type an unmatched query -> listbox hides with zero children, No matches renders outside listbox
      input.value = 'NoMatchingEntryXYZ';
      flushSync(() => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(input.getAttribute('aria-controls')).toBeNull();
      expect(input.getAttribute('aria-activedescendant')).toBeNull();
      expect(listbox.hidden).toBe(true);
      expect(listbox.children.length).toBe(0);

      const emptyParagraph = wrapper.querySelector('p');
      expect(emptyParagraph).not.toBeNull();
      expect(listbox.contains(emptyParagraph)).toBe(false);
      expect(emptyParagraph?.textContent?.trim()).toBe(t('library.filterNoMatches'));
      expect(status.textContent).toBe(t('library.filterNoMatches'));

      // Refine query back to a match -> listbox expands again with role="option" children
      input.value = matchingQuery;
      flushSync(() => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(input.getAttribute('aria-controls')).toBe(`${inputId}-listbox`);
      expect(listbox.hidden).toBe(false);
      expect(listbox.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
      expect(wrapper.querySelector('p')).toBeNull();

      // Unmatched again, then dismiss via Escape or Enter
      input.value = 'StillUnmatchedXYZ';
      flushSync(() => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(wrapper.querySelector('p')).not.toBeNull();

      flushSync(() => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: dismissMode === 'escape' ? 'Escape' : 'Enter',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(input.value).toBe('');
      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(input.getAttribute('aria-controls')).toBeNull();
      expect(listbox.hidden).toBe(true);
      expect(wrapper.querySelector('p')).toBeNull();
    };

    checkComboboxUnmatchedState('library-author-filter', 'Ada', 'escape');
    checkComboboxUnmatchedState('library-series-filter', 'Comp', 'enter');

    // Also verify outside pointerdown dismisses an unmatched query cleanly
    const authorInput = panel.querySelector<HTMLInputElement>('#library-author-filter')!;
    const authorWrapper = authorInput.closest('[data-total-options]')!;
    flushSync(() => {
      authorInput.focus();
    });
    authorInput.value = 'OutsideDismissXYZ';
    flushSync(() => {
      authorInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(authorWrapper.querySelector('p')).not.toBeNull();

    flushSync(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(authorInput.value).toBe('');
    expect(authorWrapper.querySelector('p')).toBeNull();
  });

  it('keeps combobox closed on passive focus, flips upward and clamps max-height on compact viewports, scrolls only listbox on ArrowDown, and dismisses via Clear tab, Escape, and filter-panel Escape', async () => {
    const booksWith60Authors: BookRecord[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `server:200:${idx + 1}`,
      serverId: 'server',
      libraryId: 1,
      seriesId: 200 + idx,
      volumeId: 1,
      chapterId: idx + 1,
      title: `Book ${String(idx + 1).padStart(3, '0')}`,
      author: `Author ${String(idx + 1).padStart(3, '0')}`,
      series: `Series ${String(idx + 1).padStart(3, '0')}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    }));

    const getBooksSpy = vi.spyOn(DatabaseModule, 'getBooks').mockResolvedValue(booksWith60Authors);
    const originalVisualViewport = window.visualViewport;
    const originalFontSize = document.documentElement.style.fontSize;
    try {
      await mountLibrary();

      const filterToggle = target.querySelector<HTMLButtonElement>(
        'button[aria-controls="library-filter-panel"]',
      )!;
      flushSync(() => filterToggle.click());

      const panel = target.querySelector<HTMLElement>('#library-filter-panel')!;
      const authorInput = panel.querySelector<HTMLInputElement>('#library-author-filter')!;
      const seriesInput = panel.querySelector<HTMLInputElement>('#library-series-filter')!;
      const authorWrapper = authorInput.closest<HTMLElement>('[data-total-options]')!;
      const listbox = panel.querySelector<HTMLElement>('#library-author-filter-listbox')!;
      const popup = authorWrapper.querySelector<HTMLElement>('[data-combobox-popup]')!;

      // Passive focus via Tab leaves aria-expanded="false"
      flushSync(() => authorInput.focus());
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
      expect(listbox.hidden).toBe(true);
      flushSync(() => seriesInput.focus());
      expect(seriesInput.getAttribute('aria-expanded')).toBe('false');

      // Mock compact landscape viewport 568x320 at 200% text (32px root font) with input near bottom
      document.documentElement.style.fontSize = '32px';
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: {
          offsetTop: 0,
          height: 320,
          width: 568,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
        top: 0,
        bottom: 320,
        left: 0,
        right: 568,
        width: 568,
        height: 320,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      vi.spyOn(authorInput, 'getBoundingClientRect').mockReturnValue({
        top: 210,
        bottom: 266,
        left: 16,
        right: 304,
        width: 288,
        height: 56,
        x: 16,
        y: 210,
        toJSON: () => ({}),
      });

      // Click opens and flips upward with clamped max-height <= spaceAbove (210 - 8 = 202)
      flushSync(() => {
        authorInput.focus();
        authorInput.click();
      });
      await tick();
      expect(authorInput.getAttribute('aria-expanded')).toBe('true');
      expect(popup.getAttribute('data-placement')).toBe('top');
      expect(Number.parseInt(popup.style.maxHeight, 10)).toBeLessThanOrEqual(202);
      expect(Number.parseInt(popup.style.maxHeight, 10)).toBeGreaterThan(0);

      // ArrowDown scrolls only listboxElement.scrollTop and never changes .app-stage.scrollTop
      target.scrollTop = 120;
      Object.defineProperty(listbox, 'clientHeight', { configurable: true, value: 160 });
      listbox.scrollTop = 0;
      const optionElements = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
      optionElements.forEach((opt, idx) => {
        Object.defineProperty(opt, 'offsetTop', { configurable: true, value: idx * 44 });
        Object.defineProperty(opt, 'offsetHeight', { configurable: true, value: 44 });
      });

      for (let step = 0; step < 10; step += 1) {
        flushSync(() => {
          authorInput.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
          );
        });
        await tick();
      }
      expect(listbox.scrollTop).toBeGreaterThan(0);
      expect(target.scrollTop).toBe(120);
      expect(document.activeElement).toBe(authorInput);

      // Tabbing from input to Clear keeps listbox open, preserves draftQuery, and keeps Clear mounted until activated
      authorInput.value = 'Author 01';
      flushSync(() => {
        authorInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const clearBtn = authorWrapper.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear Author filter"]',
      )!;
      expect(clearBtn).not.toBeNull();
      flushSync(() => {
        authorInput.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }),
        );
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('true');
      expect(authorInput.value).toBe('Author 01');
      expect(clearBtn.isConnected).toBe(true);

      flushSync(() => {
        clearBtn.click();
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
      expect(authorInput.value).toBe('');

      // Wrapper Escape closes open popup first, then second Escape collapses #library-filter-panel onto toggle button
      flushSync(() => {
        authorInput.focus();
        authorInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
        );
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('true');

      flushSync(() => {
        listbox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(authorInput.getAttribute('aria-expanded')).toBe('false');
      expect(target.querySelector('#library-filter-panel')).not.toBeNull();
      expect(document.activeElement).toBe(authorInput);

      flushSync(() => {
        authorInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(filterToggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(filterToggle);
      await vi.waitFor(() => expect(target.querySelector('#library-filter-panel')).toBeNull());
    } finally {
      document.documentElement.style.fontSize = originalFontSize;
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
      getBooksSpy.mockRestore();
    }
  });

  it('renders phrasing-only continue banner with native visible label and enabled offline Book Actions, and focuses sibling filter chips on removal', async () => {
    const completedVol1: BookRecord = {
      ...downloadedInProgress,
      id: 'server:50:1',
      libraryId: 1,
      seriesId: 50,
      volumeId: 1,
      chapterId: 1,
      title: 'Foundation',
      author: 'Isaac Asimov',
      series: 'Foundation Saga',
      pages: 100,
      pagesRead: 100,
      lastReadAt: '2026-04-01T00:00:00.000Z',
    };
    const offlineVol2: BookRecord = {
      ...downloadedInProgress,
      id: 'server:50:2',
      libraryId: 1,
      seriesId: 50,
      volumeId: 2,
      chapterId: 2,
      title: 'Foundation and Empire',
      author: 'Isaac Asimov',
      series: 'Foundation Saga',
      pages: 120,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
    };
    const secondLibraryBook: BookRecord = {
      ...downloadedInProgress,
      id: 'server:60:1',
      libraryId: 2,
      seriesId: 60,
      volumeId: 1,
      chapterId: 1,
      title: 'Solaris',
      author: 'Stanislaw Lem',
      series: null,
      pages: 150,
      pagesRead: 0,
      lastReadAt: null,
    };

    await reconcileBooks(server.id, [completedVol1, offlineVol2, secondLibraryBook]);
    await setPreference('libraryShelf', 'library:1');
    await setPreference('librarySort', 'author');
    await setPreference('libraryAuthor', 'Isaac Asimov');
    await setPreference('librarySeries', 'Foundation Saga');
    await setPreference('libraryHideCompleted', 'false');
    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      await mountLibrary();

      // Offline next-volume successor on continue banner
      const continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      const continueActionsBtn = target.querySelector<HTMLButtonElement>(
        '[data-continue-book-actions]',
      )!;
      expect(continueBtn).not.toBeNull();
      expect(continueBtn.disabled).toBe(true);
      expect(continueBtn.querySelector('h2, p, div')).toBeNull();
      expect(continueBtn.hasAttribute('aria-label')).toBe(false);
      expect(continueBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(target.querySelector('#continue-reading-status')).toBeNull();
      const continueText = continueBtn.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      expect(continueText).toContain('Continue reading · Next volume');
      expect(continueText).toContain('· Unavailable offline');
      expect(continueText).toContain('Foundation and Empire');
      expect(continueText).toContain('Isaac Asimov');
      expect(continueText).toContain('Foundation Saga');
      expect(continueText).toContain('0%');
      expect(continueActionsBtn).not.toBeNull();
      expect(continueActionsBtn.disabled).toBe(false);

      flushSync(() => continueActionsBtn.click());
      const actionsDialog = target.querySelector<HTMLElement>('[role="dialog"]');
      expect(actionsDialog?.textContent).toContain('Foundation and Empire');
      flushSync(() => {
        actionsDialog!
          .querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!
          .click();
      });

      // All 4 active chips carry data-filter-chip and removing each focuses the next sibling before #library-results
      const chipIds = () =>
        [...target.querySelectorAll<HTMLButtonElement>('[data-filter-chip]')].map((el) =>
          el.getAttribute('data-filter-chip'),
        );
      expect(chipIds()).toEqual(['shelf', 'sort', 'author', 'series']);

      const shelfChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="shelf"]')!;
      flushSync(() => {
        shelfChip.focus();
        shelfChip.click();
      });
      expect(chipIds()).toEqual(['sort', 'author', 'series']);
      expect(document.activeElement).toBe(target.querySelector('[data-filter-chip="sort"]'));

      const sortChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="sort"]')!;
      flushSync(() => {
        sortChip.focus();
        sortChip.click();
      });
      expect(chipIds()).toEqual(['author', 'series']);
      expect(document.activeElement).toBe(target.querySelector('[data-filter-chip="author"]'));

      const authorChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="author"]')!;
      flushSync(() => {
        authorChip.focus();
        authorChip.click();
      });
      expect(chipIds()).toEqual(['series']);
      expect(document.activeElement).toBe(target.querySelector('[data-filter-chip="series"]'));

      const seriesChip = target.querySelector<HTMLButtonElement>('[data-filter-chip="series"]')!;
      flushSync(() => {
        seriesChip.focus();
        seriesChip.click();
      });
      expect(chipIds()).toEqual([]);
      expect(document.activeElement).toBe(target.querySelector('#library-results'));
    } finally {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: originalOnLine });
    }
  });

  it('filters pre-sorted books on #library-search keystrokes without re-sorting or re-normalizing unchanged books', async () => {
    await mountLibrary();

    const sortSpy = vi.spyOn(SeriesMetadataModule, 'sortLibraryBooks');
    const shelfSpy = vi.spyOn(ShelvesModule, 'deriveShelfCatalog');
    const normalizeSpy = vi.spyOn(LibrarySearchModule, 'normalizeLibrarySearch');
    const writersSpy = vi.spyOn(ShelvesModule, 'writersOfBook');

    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    expect(searchInput).not.toBeNull();

    // First search keystroke lazily populates WeakMap caches once per book and never re-sorts
    flushSync(() => {
      searchInput.value = 'a';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(sortSpy).not.toHaveBeenCalled();
    expect(shelfSpy).not.toHaveBeenCalled();
    expect(writersSpy).toHaveBeenCalledTimes(3);

    // Subsequent keystrokes only normalize the query string itself (zero book re-normalizations, zero writersOfBook, zero re-sorts)
    normalizeSpy.mockClear();
    writersSpy.mockClear();
    flushSync(() => {
      searchInput.value = 'al';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => {
      searchInput.value = 'alpha';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(sortSpy).not.toHaveBeenCalled();
    expect(shelfSpy).not.toHaveBeenCalled();
    expect(writersSpy).not.toHaveBeenCalled();
    expect(normalizeSpy.mock.calls.map(([arg]) => arg)).toEqual(['al', 'alpha']);
    expect(
      [...target.querySelectorAll<HTMLElement>('[data-book-id]')].map((el) =>
        el.getAttribute('data-book-id'),
      ),
    ).toEqual([downloadedInProgress.id]);
  });

  it('does not recompute deriveShelfCatalog or re-sort catalog on progress-only mark-done updates', async () => {
    await mountLibrary();

    const sortSpy = vi.spyOn(SeriesMetadataModule, 'sortLibraryBooks');
    const shelfSpy = vi.spyOn(ShelvesModule, 'deriveShelfCatalog');

    const card = target.querySelector<HTMLElement>(`[data-book-id="${downloadedInProgress.id}"]`)!;
    flushSync(() => {
      card.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });

    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    const markDoneBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === t('bookActions.markAsRead'),
    )!;
    expect(markDoneBtn).toBeDefined();

    flushSync(() => {
      markDoneBtn.click();
    });
    await tick();

    // Confirm the mark-as-read confirmation dialog
    const confirmDialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirmDialog).not.toBeNull();
    const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === t('bookActions.markAsRead'),
    )!;
    expect(confirmBtn).toBeDefined();

    shelfSpy.mockClear();
    sortSpy.mockClear();
    flushSync(() => {
      confirmBtn.click();
    });
    await vi.waitFor(() => {
      expect(target.querySelector(`[data-book-id="${downloadedInProgress.id}"]`)).toBeNull();
    });

    expect(shelfSpy).not.toHaveBeenCalled();
    expect(sortSpy).not.toHaveBeenCalled();
  });

  it('filters by Genre and Tag with cross-faceting, removable chips, search indexing, and book action pivot chips offline', async () => {
    const sciFiBook: BookRecord = {
      ...downloadedInProgress,
      id: 'server:10:1',
      seriesId: 10,
      volumeId: 10,
      chapterId: 1,
      title: 'Hyperion',
      author: 'Dan Simmons',
      series: 'Hyperion Cantos',
      genres: ['Sci-Fi', 'Adventure'],
      tags: ['Space Opera', 'Hugo Winner'],
      taxonomySynced: true,
    };
    const fantasyBook: BookRecord = {
      ...remoteUnread,
      id: 'server:20:2',
      seriesId: 20,
      volumeId: 20,
      chapterId: 2,
      title: 'The Name of the Wind',
      author: 'Patrick Rothfuss',
      series: 'Kingkiller Chronicle',
      genres: ['Fantasy'],
      tags: ['Magic'],
      taxonomySynced: true,
    };
    const sciFiClassicBook: BookRecord = {
      ...downloadedCompleted,
      id: 'server:30:3',
      seriesId: 30,
      volumeId: 30,
      chapterId: 3,
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
      pages: 400,
      pagesRead: 50,
      genres: ['Sci-Fi'],
      tags: ['Desert', 'Hugo Winner'],
      taxonomySynced: true,
    };

    await reconcileBooks(server.id, [sciFiBook, fantasyBook, sciFiClassicBook]);
    await mountLibrary();

    const visibleIds = () =>
      [...target.querySelectorAll('article[data-book-id]')].map((el) =>
        el.getAttribute('data-book-id'),
      );

    expect(visibleIds()).toEqual(['server:1:1', 'server:30:3', 'server:10:1', 'server:20:2']);

    // Search bar matches books by genre and tag names
    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    flushSync(() => {
      searchInput.value = 'Space Opera';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(visibleIds()).toEqual(['server:10:1']);

    flushSync(() => {
      searchInput.value = 'Fantasy';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(visibleIds()).toEqual(['server:20:2']);

    flushSync(() => {
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(visibleIds()).toEqual(['server:1:1', 'server:30:3', 'server:10:1', 'server:20:2']);

    // Open More filters and verify Genre and Tag comboboxes cross-facet
    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    flushSync(() => filterToggle.click());

    const genreInput = target.querySelector<HTMLInputElement>('#library-genre-filter')!;
    const tagInput = target.querySelector<HTMLInputElement>('#library-tag-filter')!;
    expect(genreInput).not.toBeNull();
    expect(tagInput).not.toBeNull();

    // Select Genre: Sci-Fi -> filters grid and narrows Tag options to Sci-Fi tags only
    flushSync(() => genreInput.click());
    const sciFiOption = [
      ...target.querySelectorAll<HTMLElement>('#library-genre-filter-listbox [role="option"]'),
    ].find((el) => el.textContent?.trim() === 'Sci-Fi');
    expect(sciFiOption).toBeDefined();
    flushSync(() => sciFiOption!.click());

    expect(visibleIds()).toEqual(['server:30:3', 'server:10:1']);
    expect(
      target.querySelector<HTMLButtonElement>('[data-filter-chip="genre"]')?.textContent,
    ).toContain('Genre: Sci-Fi');

    // Tag combobox only offers tags from Sci-Fi books (excludes 'Magic')
    flushSync(() => tagInput.click());
    const tagOptions = [
      ...target.querySelectorAll<HTMLElement>('#library-tag-filter-listbox [role="option"]'),
    ].map((el) => el.textContent?.trim());
    expect(tagOptions).toContain('Space Opera');
    expect(tagOptions).toContain('Desert');
    expect(tagOptions).not.toContain('Magic');

    // Select Tag: Space Opera -> narrows to Hyperion and shows both active chips
    const spaceOperaOption = [
      ...target.querySelectorAll<HTMLElement>('#library-tag-filter-listbox [role="option"]'),
    ].find((el) => el.textContent?.trim() === 'Space Opera');
    flushSync(() => spaceOperaOption!.click());

    expect(visibleIds()).toEqual(['server:10:1']);
    expect(
      [...target.querySelectorAll<HTMLButtonElement>('[data-filter-chip]')].map((el) =>
        el.getAttribute('data-filter-chip'),
      ),
    ).toEqual(['genre', 'tag']);

    // Dismiss both chips
    flushSync(() => {
      target.querySelector<HTMLButtonElement>('[data-filter-chip="genre"]')!.click();
    });
    flushSync(() => {
      target.querySelector<HTMLButtonElement>('[data-filter-chip="tag"]')!.click();
    });
    expect(visibleIds()).toEqual(['server:1:1', 'server:30:3', 'server:10:1', 'server:20:2']);

    // Open book action modal on Hyperion and tap a tag chip to pivot filter and close modal
    const hyperionCard = target.querySelector<HTMLElement>('[data-book-id="server:10:1"]')!;
    flushSync(() => {
      hyperionCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    });
    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const genrePivot = [
      ...dialog.querySelectorAll<HTMLButtonElement>('[data-book-action-filter-genre]'),
    ].find((btn) => btn.textContent?.trim() === 'Sci-Fi');
    const tagPivot = [
      ...dialog.querySelectorAll<HTMLButtonElement>('[data-book-action-filter-tag]'),
    ].find((btn) => btn.textContent?.trim() === 'Space Opera');
    expect(genrePivot).toBeDefined();
    expect(tagPivot).toBeDefined();

    flushSync(() => {
      tagPivot!.click();
    });
    await tick();
    await Promise.resolve();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(visibleIds()).toEqual(['server:10:1']);
    expect(
      target.querySelector<HTMLButtonElement>('[data-filter-chip="tag"]')?.textContent,
    ).toContain('Tag: Space Opera');
  });

  it('derives Continue reading accessible name from visible text and wires aria-describedby only for supplemental status cues', async () => {
    const visibleAccessibleName = (button: HTMLButtonElement): string => {
      const clone = button.cloneNode(true) as HTMLElement;
      for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
        hidden.remove();
      }
      return clone.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    };

    const assertVisibleLabelInName = (button: HTMLButtonElement, expectedSegments: string[]) => {
      expect(button.hasAttribute('aria-label')).toBe(false);
      const computedName = visibleAccessibleName(button);
      for (const segment of expectedSegments) {
        expect(computedName).toContain(segment);
      }
      return computedName;
    };

    const originalOnLine = navigator.onLine;
    const networkGetStatus = vi.mocked(Network.getStatus);
    try {
      // 1. Downloaded in-progress book: native visible name + aria-describedby for offline availability
      await reconcileBooks(server.id, [downloadedInProgress]);
      await mountLibrary();
      let continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      expect(continueBtn).not.toBeNull();
      assertVisibleLabelInName(continueBtn, [
        'Continue reading',
        'Alpha Downloaded Reading',
        'Ada Lovelace',
        'Computing',
        '40%',
      ]);
      expect(continueBtn.getAttribute('aria-describedby')).toBe('continue-reading-status');
      expect(target.querySelector('#continue-reading-status')?.textContent?.trim()).toBe(
        'downloaded for offline reading',
      );

      // 2. Downloaded book with blank/whitespace author, 0% rounded progress, and removed-from-server status
      const blankAuthorRemoved: BookRecord = {
        ...downloadedInProgress,
        id: 'server:71:1',
        seriesId: 71,
        title: 'Anonymous Monograph',
        author: '   ',
        series: null,
        pages: 1000,
        pagesRead: 1,
        remoteAvailable: false,
        lastReadAt: '2026-04-02T00:00:00.000Z',
      };
      await reconcileBooks(server.id, [blankAuthorRemoved]);
      await reconcileBooks(server.id, []);
      await mountLibrary();
      continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      assertVisibleLabelInName(continueBtn, [
        'Continue reading',
        'Anonymous Monograph',
        'Unknown author',
        '0%',
      ]);
      expect(continueBtn.getAttribute('aria-describedby')).toBe('continue-reading-status');
      expect(target.querySelector('#continue-reading-status')?.textContent?.trim()).toBe(
        'downloaded for offline reading, removed from server',
      );

      // 3. Downloaded book with outdated download status
      const outdatedBook: BookRecord = {
        ...downloadedInProgress,
        id: 'server:72:1',
        seriesId: 72,
        title: 'Revised Edition',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        downloadedBytes: 2048,
        remoteFileSize: 4096,
        downloadOutdated: true,
        remoteAvailable: true,
        lastReadAt: '2026-04-03T00:00:00.000Z',
      };
      await reconcileBooks(server.id, [outdatedBook]);
      await mountLibrary();
      continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      assertVisibleLabelInName(continueBtn, [
        'Continue reading',
        'Revised Edition',
        'Ursula K. Le Guin',
        'Hainish Cycle',
        '40%',
      ]);
      expect(continueBtn.getAttribute('aria-describedby')).toBe('continue-reading-status');
      expect(target.querySelector('#continue-reading-status')?.textContent?.trim()).toBe(
        'downloaded for offline reading, update available',
      );

      // 4. Online not-downloaded next-volume with null author and 0% progress: no aria-describedby
      const completedVol1: BookRecord = {
        ...downloadedInProgress,
        id: 'server:73:1',
        seriesId: 73,
        volumeId: 1,
        chapterId: 1,
        title: 'Volume One',
        author: null,
        series: 'Archive Series',
        pages: 100,
        pagesRead: 100,
        lastReadAt: '2026-04-04T00:00:00.000Z',
      };
      const remoteVol2NullAuthor: BookRecord = {
        ...downloadedInProgress,
        id: 'server:73:2',
        seriesId: 73,
        volumeId: 2,
        chapterId: 2,
        title: 'Volume Two',
        author: null,
        series: 'Archive Series',
        pages: 120,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
      };
      await reconcileBooks(server.id, [completedVol1, remoteVol2NullAuthor]);
      networkGetStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify([]), { status: 500 })),
      );
      await mountLibrary();
      continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      expect(continueBtn.disabled).toBe(false);
      assertVisibleLabelInName(continueBtn, [
        'Continue reading · Next volume',
        '· Download to resume',
        'Volume Two',
        'Unknown author',
        'Archive Series',
        '0%',
      ]);
      expect(continueBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(target.querySelector('#continue-reading-status')).toBeNull();

      // 5. Offline-unavailable next-volume (disabled): native visible name and no aria-describedby
      networkGetStatus.mockResolvedValue({ connected: false, connectionType: 'none' });
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      await mountLibrary();
      continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
      expect(continueBtn.disabled).toBe(true);
      assertVisibleLabelInName(continueBtn, [
        'Continue reading · Next volume',
        '· Unavailable offline',
        'Volume Two',
        'Unknown author',
        'Archive Series',
        '0%',
      ]);
      expect(continueBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(target.querySelector('#continue-reading-status')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      networkGetStatus.mockResolvedValue({ connected: false, connectionType: 'none' });
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: originalOnLine });
    }
  });
});
