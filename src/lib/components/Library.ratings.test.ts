// @vitest-environment jsdom

import { flushSync, mount, onDestroy, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics } from '../diagnostics/log';
import {
  getPreferences,
  reconcileBooks,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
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

describe('Library Kavita ratings', () => {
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

  function ratingBadgeText(bookId: string): string | null {
    const badge = target.querySelector(`[data-book-id="${bookId}"] [data-rating-badge]`);
    return badge ? (badge.querySelector('[aria-hidden="true"]:not(svg)')?.textContent ?? '') : null;
  }

  it('shows saved ratings on covers, sorts by rating, shows the review, and hides badges when switched off', async () => {
    const dune = makeBook({ id: 'server-1:10:100', seriesId: 10, chapterId: 100, title: 'Dune' });
    const alpha = makeBook({ id: 'server-1:20:200', seriesId: 20, chapterId: 200, title: 'Alpha' });
    const zeta = makeBook({ id: 'server-1:30:300', seriesId: 30, chapterId: 300, title: 'Zeta' });
    await reconcileBooks(server.id, [dune, alpha, zeta]);
    await setPreference(
      'seriesRatings',
      JSON.stringify({
        v: 1,
        serverId: server.id,
        ratings: { 10: 4.5, 30: 2 },
        reviews: { 10: 'Slow burn, worth it' },
      }),
    );

    await mountLibrary();

    expect(ratingBadgeText(dune.id)).toBe('4.5');
    expect(ratingBadgeText(zeta.id)).toBe('2');
    expect(ratingBadgeText(alpha.id)).toBeNull();
    expect(renderedTitles()).toEqual(['Alpha', 'Dune', 'Zeta']);

    target
      .querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')!
      .click();
    flushSync();
    const sortSelect = target.querySelector<HTMLSelectElement>('#library-sort-select')!;
    sortSelect.value = 'rating';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(renderedTitles()).toEqual(['Dune', 'Zeta', 'Alpha']);
    await vi.waitFor(async () =>
      expect((await getPreferences(['librarySort'])).get('librarySort')).toBe('rating'),
    );

    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${dune.id}"] [data-book-actions]`)!
      .click();
    flushSync();
    const ratingSection = await vi.waitFor(() => {
      const element = document.querySelector('[data-book-actions-rating]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(ratingSection.textContent).toContain('Your rating');
    expect(ratingSection.textContent).toContain('4.5 / 5');
    expect(ratingSection.querySelector('[data-book-actions-review]')?.textContent?.trim()).toBe(
      'Slow burn, worth it',
    );
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const toggle = await vi.waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>('[data-setting="rating-badges"]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    toggle.click();
    flushSync();
    await vi.waitFor(async () =>
      expect((await getPreferences(['libraryRatingBadges'])).get('libraryRatingBadges')).toBe(
        'false',
      ),
    );
    expect(target.querySelector('[data-rating-badge]')).toBeNull();
  }, 20_000);

  it('saves ratings from the series list and review text from Kavita during a refresh', async () => {
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.includes('/api/Library/libraries')) {
        return jsonResponse([{ id: 1, name: 'Fics', type: 2 }]);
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
            userRating: 4,
            hasUserRated: true,
          },
          {
            id: 20,
            libraryId: 1,
            name: 'Neuromancer',
            format: 3,
            pages: 300,
            pagesRead: 0,
            created: '2026-02-01T00:00:00Z',
            userRating: 0,
            hasUserRated: false,
          },
        ]);
      }
      const detail = /series-detail\?seriesId=(\d+)/.exec(url);
      if (detail) {
        const id = Number(detail[1]);
        return jsonResponse({
          chapters: [
            {
              id: id * 10,
              volumeId: id,
              title: id === 10 ? 'Dune' : 'Neuromancer',
              titleName: id === 10 ? 'Dune' : 'Neuromancer',
              pages: 300,
              pagesRead: 0,
              format: 3,
              files: [{ id: id * 10, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        });
      }
      if (url.includes('/api/Account/refresh-account')) {
        return jsonResponse({ id: 7, username: 'reader' });
      }
      if (url.includes('/api/Review/all')) {
        return jsonResponse([
          { seriesId: 10, chapterId: null, body: '<p>Loved <b>it</b></p>', rating: 4 },
          { seriesId: 10, chapterId: 100, body: 'chapter note' },
        ]);
      }
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    await mountLibrary();

    await vi.waitFor(async () => {
      const saved = JSON.parse(
        (await getPreferences(['seriesRatings'])).get('seriesRatings') ?? 'null',
      ) as { ratings: Record<string, number>; reviews: Record<string, string> } | null;
      expect(saved?.ratings).toEqual({ 10: 4 });
      expect(saved?.reviews).toEqual({ 10: 'Loved it' });
    });
    expect(requested.some((url) => url.includes('/api/Review/all?userId=7'))).toBe(true);
    await vi.waitFor(() => {
      expect(ratingBadgeText('server-1:10:100')).toBe('4');
    });
  }, 20_000);
});
