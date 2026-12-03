// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import Library from './Library.svelte';

const networkStatusMock = vi.hoisted(() =>
  vi.fn(async () => ({ connected: false, connectionType: 'none' })),
);
const deleteDownloadedEpubMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: networkStatusMock,
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    deleteDownloadedEpub: deleteDownloadedEpubMock,
  };
});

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
    networkStatusMock.mockReset();
    networkStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    deleteDownloadedEpubMock.mockReset();
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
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

  function openAdvancedFilters(): {
    authorCombobox: HTMLInputElement;
    seriesCombobox: HTMLInputElement;
  } {
    const toggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    );
    expect(toggle).not.toBeNull();
    if (toggle!.getAttribute('aria-expanded') !== 'true') {
      flushSync(() => {
        toggle!.click();
      });
    }
    const panel = target.querySelector('#library-filter-panel');
    expect(panel).not.toBeNull();
    expect(panel!.querySelectorAll('select')).toHaveLength(1);
    const authorCombobox = panel!.querySelector<HTMLInputElement>(
      '#library-author-filter[role="combobox"]',
    );
    const seriesCombobox = panel!.querySelector<HTMLInputElement>(
      '#library-series-filter[role="combobox"]',
    );
    expect(authorCombobox).not.toBeNull();
    expect(seriesCombobox).not.toBeNull();
    return {
      authorCombobox: authorCombobox!,
      seriesCombobox: seriesCombobox!,
    };
  }

  function comboboxOptionValues(combobox: HTMLInputElement, allLabel: string): string[] {
    const wasExpanded = combobox.getAttribute('aria-expanded') === 'true';
    if (!wasExpanded) {
      flushSync(() => {
        combobox.click();
      });
    }
    const listbox = target.querySelector<HTMLElement>(`#${combobox.id}-listbox`);
    expect(listbox).not.toBeNull();
    const values = [...listbox!.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => {
      const label = option.querySelector('span')?.textContent ?? '';
      return label === allLabel ? '' : label;
    });
    if (!wasExpanded) {
      flushSync(() => {
        combobox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
    }
    return values;
  }

  function selectedComboboxOptionLabels(combobox: HTMLInputElement): string[] {
    const wasExpanded = combobox.getAttribute('aria-expanded') === 'true';
    if (!wasExpanded) {
      flushSync(() => {
        combobox.click();
      });
    }
    const listbox = target.querySelector<HTMLElement>(`#${combobox.id}-listbox`);
    expect(listbox).not.toBeNull();
    const selected = [
      ...listbox!.querySelectorAll<HTMLElement>('[role="option"][aria-selected="true"]'),
    ].map((option) => option.querySelector('span')?.textContent ?? '');
    if (!wasExpanded) {
      flushSync(() => {
        combobox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
    }
    return selected;
  }

  function selectComboboxValue(
    combobox: HTMLInputElement,
    nextValue: string,
    allLabel: string,
  ): void {
    if (combobox.getAttribute('aria-expanded') !== 'true') {
      flushSync(() => {
        combobox.click();
      });
    }
    const listbox = target.querySelector<HTMLElement>(`#${combobox.id}-listbox`);
    expect(listbox).not.toBeNull();
    const expectedLabel = nextValue || allLabel;
    const targetOption = [...listbox!.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.querySelector('span')?.textContent === expectedLabel,
    );
    expect(targetOption).toBeDefined();
    flushSync(() => {
      targetOption!.click();
    });
  }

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

  it('matches co-authored books in any credit order, keeps inverted names intact, and falls back for legacy rows', async () => {
    const coAuthoredFirst: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:10',
      seriesId: 10,
      volumeId: 10,
      chapterId: 10,
      title: 'Good Omens',
      author: 'Neil Gaiman, Terry Pratchett',
      authors: ['Neil Gaiman', 'Terry Pratchett'],
      series: null,
    };
    const coAuthoredReversed: BookRecord = {
      ...remoteUnread,
      id: 'server:1:11',
      seriesId: 11,
      volumeId: 11,
      chapterId: 11,
      title: 'Long Earth Notes',
      author: 'Terry Pratchett, Stephen Baxter',
      authors: ['Terry Pratchett', 'Stephen Baxter'],
      series: 'Long Earth',
    };
    const invertedSolo: BookRecord = {
      ...remoteUnread,
      id: 'server:1:12',
      seriesId: 12,
      volumeId: 12,
      chapterId: 12,
      title: 'A Wizard of Earthsea',
      author: 'Le Guin, Ursula K.',
      authors: ['Le Guin, Ursula K.'],
      series: 'Earthsea',
    };
    const legacySolo: BookRecord = {
      ...remoteUnread,
      id: 'server:1:13',
      seriesId: 13,
      volumeId: 13,
      chapterId: 13,
      title: 'Notes on the Analytical Engine',
      author: 'Ada Lovelace',
      series: null,
    };
    localStorage.clear();
    await saveServer(server);
    await reconcileBooks(server.id, [
      coAuthoredFirst,
      coAuthoredReversed,
      invertedSolo,
      legacySolo,
    ]);
    await mountLibrary();

    const { authorCombobox } = openAdvancedFilters();
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual([
      '',
      'Ada Lovelace',
      'Le Guin, Ursula K.',
      'Neil Gaiman',
      'Stephen Baxter',
      'Terry Pratchett',
    ]);

    selectComboboxValue(authorCombobox, 'Terry Pratchett', 'All authors');
    expect(target.textContent).toContain('2 of 4 books');
    expect(target.textContent).toContain('Good Omens');
    expect(target.textContent).toContain('Neil Gaiman, Terry Pratchett');
    expect(target.textContent).toContain('Long Earth Notes');
    expect(target.textContent).toContain('Terry Pratchett, Stephen Baxter');

    selectComboboxValue(authorCombobox, 'Le Guin, Ursula K.', 'All authors');
    expect(target.textContent).toContain('1 of 4 books');
    expect(target.textContent).toContain('A Wizard of Earthsea');

    selectComboboxValue(authorCombobox, 'Ada Lovelace', 'All authors');
    expect(target.textContent).toContain('1 of 4 books');
    expect(target.textContent).toContain('Notes on the Analytical Engine');
  });

  it('facets author and series comboboxes across active filters while retaining active valid selections', async () => {
    await mountLibrary();

    const { downloadedButton, hideCompletedButton } = getFilterButtons();
    const { authorCombobox, seriesCombobox } = openAdvancedFilters();

    // hideCompleted defaults to true, so Margaret Hamilton / Guidance (completed) are faceted out.
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual([
      '',
      'Ada Lovelace',
      'Grace Hopper',
    ]);
    expect(comboboxOptionValues(seriesCombobox, 'All series')).toEqual([
      '',
      'Compilers',
      'Computing',
    ]);

    // Selecting Grace Hopper facets Series down to Compilers while keeping matching authors selectable.
    selectComboboxValue(authorCombobox, 'Grace Hopper', 'All authors');
    expect(comboboxOptionValues(seriesCombobox, 'All series')).toEqual(['', 'Compilers']);
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual([
      '',
      'Ada Lovelace',
      'Grace Hopper',
    ]);

    // Enabling Downloaded Only excludes Grace Hopper's undownloaded book, but keeps the active
    // selection in the combobox options so it stays selected in `options`.
    flushSync(() => {
      downloadedButton.click();
    });
    expect(target.textContent).toContain('No books match your search.');
    expect(authorCombobox.value).toBe('Grace Hopper');
    expect(authorCombobox.closest('[data-total-options]')?.getAttribute('data-total-options')).toBe(
      '2',
    );
    expect(selectedComboboxOptionLabels(authorCombobox)).toEqual(['Grace Hopper']);
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual([
      '',
      'Ada Lovelace',
      'Grace Hopper',
    ]);

    // Clearing the author selection then facets Author down to downloaded books only.
    selectComboboxValue(authorCombobox, '', 'All authors');
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual(['', 'Ada Lovelace']);
    expect(comboboxOptionValues(seriesCombobox, 'All series')).toEqual(['', 'Computing']);

    // Revealing completed books adds Margaret Hamilton / Guidance back to the downloaded facet,
    // and search query terms narrow both comboboxes.
    flushSync(() => {
      hideCompletedButton.click();
    });
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual([
      '',
      'Ada Lovelace',
      'Margaret Hamilton',
    ]);
    expect(comboboxOptionValues(seriesCombobox, 'All series')).toEqual([
      '',
      'Computing',
      'Guidance',
    ]);

    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'Gamma';
    flushSync(() => {
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(comboboxOptionValues(authorCombobox, 'All authors')).toEqual(['', 'Margaret Hamilton']);
    expect(comboboxOptionValues(seriesCombobox, 'All series')).toEqual(['', 'Guidance']);
  });

  it('clears unmatched saved preferences on mount and when removing a retained download, while waiting for refresh on empty online caches', async () => {
    // 1. Offline mount with stale saved preferences clears unmatched author and series preferences.
    await setPreference('libraryAuthor', 'Missing Author');
    await setPreference('librarySeries', 'Missing Series');
    await mountLibrary();

    let comboboxes = openAdvancedFilters();
    expect(comboboxes.authorCombobox.value).toBe('');
    expect(selectedComboboxOptionLabels(comboboxes.authorCombobox)).toEqual(['All authors']);
    expect(comboboxOptionValues(comboboxes.authorCombobox, 'All authors')).not.toContain(
      'Missing Author',
    );
    expect(comboboxes.seriesCombobox.value).toBe('');
    expect(selectedComboboxOptionLabels(comboboxes.seriesCombobox)).toEqual(['All series']);
    expect(comboboxOptionValues(comboboxes.seriesCombobox, 'All series')).not.toContain(
      'Missing Series',
    );
    let stored = await getPreferences(['libraryAuthor', 'librarySeries']);
    expect(stored.get('libraryAuthor')).toBe('');
    expect(stored.get('librarySeries')).toBe('');

    // 2. Removing a retained download (remoteAvailable: false) drops it from displayableBooks
    // and clears preferences that only matched that removed book.
    const retainedOnly: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:99',
      seriesId: 99,
      volumeId: 99,
      chapterId: 99,
      title: 'Retained Offline Copy',
      author: 'Octavia E. Butler',
      authors: ['Octavia E. Butler'],
      series: 'Patternist',
      remoteAvailable: false,
    };
    localStorage.clear();
    await saveServer(server);
    await reconcileBooks(server.id, [downloadedInProgress]);
    const raw = JSON.parse(localStorage.getItem('turnleaf_browser_database_v1') ?? '{}') as {
      books: BookRecord[];
    };
    raw.books.push(retainedOnly);
    localStorage.setItem('turnleaf_browser_database_v1', JSON.stringify(raw));
    await setPreference('libraryAuthor', 'Octavia E. Butler');
    await setPreference('librarySeries', 'Patternist');
    await mountLibrary();

    expect(target.textContent).toContain('1 of 2 books');
    const actionButton = target.querySelector<HTMLButtonElement>('[data-book-actions]');
    expect(actionButton).not.toBeNull();
    flushSync(() => {
      actionButton!.click();
    });
    const removeButton = [...target.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Remove download'),
    );
    expect(removeButton).toBeDefined();
    flushSync(() => {
      removeButton!.click();
    });
    const confirmDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(confirmDialog).not.toBeNull();
    const confirmPermanentButton = [...confirmDialog!.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Remove permanently',
    );
    expect(confirmPermanentButton).toBeDefined();
    flushSync(() => {
      confirmPermanentButton!.click();
    });
    await vi.waitFor(async () => {
      const prefs = await getPreferences(['libraryAuthor', 'librarySeries']);
      expect(prefs.get('libraryAuthor')).toBe('');
      expect(prefs.get('librarySeries')).toBe('');
    });
    expect(target.textContent).toContain('1 of 1 books');

    // 3. Empty online cache waits for refreshCatalog before reconciling saved preferences.
    localStorage.clear();
    await saveServer(server);
    await setPreference('libraryAuthor', 'Ursula K. Le Guin');
    await setPreference('librarySeries', 'Hainish Cycle');
    networkStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });

    let seriesPayload: unknown[] = [
      {
        id: 1,
        libraryId: 1,
        name: 'Hainish Cycle',
        format: 3,
        pages: 100,
        pagesRead: 0,
      },
    ];
    let resolveFirstSeries: ((response: Response) => void) | null = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.includes('/api/Series/v2')) {
        const makeSeriesResponse = () =>
          new Response(JSON.stringify(seriesPayload), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              Pagination: JSON.stringify({
                currentPage: 1,
                itemsPerPage: 50,
                totalItems: seriesPayload.length,
                totalPages: 1,
              }),
            },
          });
        if (!resolveFirstSeries) {
          return new Promise<Response>((resolve) => {
            resolveFirstSeries = () => resolve(makeSeriesResponse());
          });
        }
        return Promise.resolve(makeSeriesResponse());
      }
      if (url.includes('/api/Series/series-detail')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              volumes: [
                {
                  id: 1,
                  chapters: [
                    {
                      id: 10,
                      volumeId: 1,
                      title: 'The Dispossessed',
                      titleName: 'The Dispossessed',
                      pages: 100,
                      pagesRead: 0,
                      format: 3,
                      writers: [{ name: 'Ursula K. Le Guin' }],
                      files: [{ id: 10, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/api/Image/')) {
        return Promise.resolve(
          new Response(new Blob(['cover'], { type: 'image/png' }), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          }),
        );
      }
      if (url.includes('/api/Account')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 1, username: 'reader' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/api/Library') || url.includes('/api/Plugin/libraries')) {
        return Promise.resolve(
          new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    try {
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
        expect(resolveFirstSeries).toBeTypeOf('function');
      });
      // Before refreshCatalog finishes on the empty cache, saved preferences remain intact.
      stored = await getPreferences(['libraryAuthor', 'librarySeries']);
      expect(stored.get('libraryAuthor')).toBe('Ursula K. Le Guin');
      expect(stored.get('librarySeries')).toBe('Hainish Cycle');

      resolveFirstSeries!(new Response());

      await vi.waitFor(() => {
        expect(target.textContent).toContain('The Dispossessed');
      });
      flushSync();
      comboboxes = openAdvancedFilters();
      expect(comboboxes.authorCombobox.value).toBe('Ursula K. Le Guin');
      expect(comboboxes.seriesCombobox.value).toBe('Hainish Cycle');
      stored = await getPreferences(['libraryAuthor', 'librarySeries']);
      expect(stored.get('libraryAuthor')).toBe('Ursula K. Le Guin');
      expect(stored.get('librarySeries')).toBe('Hainish Cycle');

      // When a later refresh removes those books from the catalog, stale preferences are cleared.
      seriesPayload = [];
      const refreshButton = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh library"]',
      );
      expect(refreshButton).not.toBeNull();
      flushSync(() => {
        refreshButton!.click();
      });
      await vi.waitFor(async () => {
        const prefs = await getPreferences(['libraryAuthor', 'librarySeries']);
        expect(prefs.get('libraryAuthor')).toBe('');
        expect(prefs.get('librarySeries')).toBe('');
      });

      // 4. An incomplete multi-series refresh preserves saved filter preferences even when another series loaded.
      await setPreference('libraryAuthor', 'Ursula K. Le Guin');
      await setPreference('librarySeries', 'Hainish Cycle');
      seriesPayload = [
        {
          id: 1,
          libraryId: 1,
          name: 'Hainish Cycle',
          format: 3,
          pages: 100,
          pagesRead: 0,
        },
        {
          id: 2,
          libraryId: 1,
          name: 'Computing',
          format: 3,
          pages: 100,
          pagesRead: 0,
        },
      ];
      let failHainishDetail = true;
      fetchSpy.mockImplementation((input) => {
        const url = String(input);
        if (url.includes('/api/Series/v2')) {
          return Promise.resolve(
            new Response(JSON.stringify(seriesPayload), {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                Pagination: JSON.stringify({
                  currentPage: 1,
                  itemsPerPage: 50,
                  totalItems: seriesPayload.length,
                  totalPages: 1,
                }),
              },
            }),
          );
        }
        if (url.includes('/api/Series/series-detail')) {
          if (url.includes('seriesId=1')) {
            if (failHainishDetail) {
              return Promise.resolve(
                new Response(JSON.stringify({ volumes: [], chapters: null }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                }),
              );
            }
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  volumes: [
                    {
                      id: 1,
                      chapters: [
                        {
                          id: 10,
                          volumeId: 1,
                          title: 'Left Hand',
                          titleName: 'The Left Hand of Darkness',
                          pages: 100,
                          pagesRead: 0,
                          format: 3,
                          writers: [{ name: 'Ursula K. Le Guin' }],
                          files: [{ id: 10, format: 3, extension: '.epub', bytes: 2048 }],
                        },
                      ],
                    },
                  ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                volumes: [
                  {
                    id: 2,
                    chapters: [
                      {
                        id: 20,
                        volumeId: 2,
                        title: 'Analytical Notes',
                        titleName: 'Analytical Notes',
                        pages: 100,
                        pagesRead: 0,
                        format: 3,
                        writers: [{ name: 'Ada Lovelace' }],
                        files: [{ id: 20, format: 3, extension: '.epub', bytes: 2048 }],
                      },
                    ],
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.includes('/api/Image/')) {
          return Promise.resolve(
            new Response(new Blob(['cover'], { type: 'image/png' }), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            }),
          );
        }
        if (url.includes('/api/Account')) {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 1, username: 'reader' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/api/Library') || url.includes('/api/Plugin/libraries')) {
          return Promise.resolve(
            new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.reject(new Error(`Unexpected URL: ${url}`));
      });

      await mountLibrary();
      await vi.waitFor(() => {
        expect(target.textContent).toContain('Kavita returned some incomplete details.');
      });
      stored = await getPreferences(['libraryAuthor', 'librarySeries']);
      expect(stored.get('libraryAuthor')).toBe('Ursula K. Le Guin');
      expect(stored.get('librarySeries')).toBe('Hainish Cycle');

      failHainishDetail = false;
      const retryRefresh = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh library"]',
      )!;
      flushSync(() => {
        retryRefresh.click();
      });
      await vi.waitFor(() => {
        expect(target.textContent).toContain('The Left Hand of Darkness');
      });
      stored = await getPreferences(['libraryAuthor', 'librarySeries']);
      expect(stored.get('libraryAuthor')).toBe('Ursula K. Le Guin');
      expect(stored.get('librarySeries')).toBe('Hainish Cycle');
    } finally {
      fetchSpy.mockRestore();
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

  it('hydrates discrete co-author filters and clears stale preferences via preloadedStartup props', async () => {
    const coAuthoredPreloaded: BookRecord = {
      ...downloadedInProgress,
      id: 'server:1:50',
      seriesId: 50,
      volumeId: 50,
      chapterId: 50,
      title: 'The Talisman',
      author: 'Stephen King, Peter Straub',
      authors: ['Stephen King', 'Peter Straub'],
      series: 'Territories',
    };
    await reconcileBooks(server.id, [coAuthoredPreloaded, remoteUnread]);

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
        initialBooks: [coAuthoredPreloaded, remoteUnread],
        initialPreferences: new Map([
          ['libraryAuthor', 'Peter Straub'],
          ['librarySeries', 'Missing Preloaded Series'],
        ]),
        initialNetworkStatus: { connected: false, connectionType: 'none' },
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

    expect(networkStatusMock).not.toHaveBeenCalled();
    expect(target.textContent).toContain('1 of 2 books');
    expect(target.textContent).toContain('The Talisman');

    const comboboxes = openAdvancedFilters();
    expect(comboboxes.authorCombobox.value).toBe('Peter Straub');
    expect(comboboxes.seriesCombobox.value).toBe('');
    expect(selectedComboboxOptionLabels(comboboxes.seriesCombobox)).toEqual(['All series']);
    expect(comboboxOptionValues(comboboxes.seriesCombobox, 'All series')).not.toContain(
      'Missing Preloaded Series',
    );

    const stored = await getPreferences(['librarySeries']);
    expect(stored.get('librarySeries')).toBe('');
  });
});
