// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  reconcileBooks,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import Library from './Library.svelte';

const runtime = vi.hoisted(() => ({
  native: false,
  connected: true,
  books: [] as BookRecord[],
}));

const nativeMocks = vi.hoisted(() => ({
  cacheCover: vi.fn(),
  clearCoverCache: vi.fn(),
}));

vi.mock('../database/database', () => ({
  getBookById: vi.fn(async (id: string) => runtime.books.find((book) => book.id === id) ?? null),
  getBooks: vi.fn(async () => runtime.books),
  getPendingSync: vi.fn(async () => []),
  getReadingState: vi.fn(async () => null),
  getPreferences: vi.fn(async () => new Map()),
  getSeriesSyncState: vi.fn(async () => ({
    fingerprints: new Map(),
    seriesIdsWithBooks: new Set(),
  })),
  getSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  })),
  acceptRemoteProgress: vi.fn(),
  isBookDownloadOutdated: vi.fn(() => false),
  markDownloaded: vi.fn(),
  markBookCompleted: vi.fn(),
  removeDownload: vi.fn(),
  removeServer: vi.fn(),
  reconcileBooks: vi.fn(async (_serverId: string, nextBooks: BookRecord[]) => {
    runtime.books = nextBooks;
  }),
  saveLocalProgress: vi.fn(),
  saveRemoteProgress: vi.fn(),
  saveServer: vi.fn(async () => undefined),
  setPreference: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => runtime.native,
    getPlatform: () => (runtime.native ? 'android' : 'web'),
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: vi.fn(async () => ({
      status: 503,
      headers: {},
      url: '',
      data: '',
    })),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: runtime.connected,
      connectionType: runtime.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
      readonly transportDenied = false,
    ) {
      super('The EPUB transfer failed.');
    }
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: (...args: unknown[]) => nativeMocks.cacheCover(...args),
  clearCoverCache: (...args: unknown[]) => nativeMocks.clearCoverCache(...args),
  clearDownloadedBooks: vi.fn(async () => undefined),
  cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
  deleteDownloadedEpub: vi.fn(async () => undefined),
  downloadEpub: vi.fn(),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(),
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

function createCatalog(count: number): BookRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    const padded = String(id).padStart(5, '0');
    return {
      id: `server:1:${id}`,
      serverId: 'server',
      libraryId: 1,
      seriesId: id,
      volumeId: id,
      chapterId: id,
      title: `Book ${padded}`,
      author: 'Author',
      series: `Series ${padded}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
  });
}

describe('Library scroll cover loading and cache clearing', () => {
  let stage: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(async () => {
    runtime.native = false;
    runtime.connected = false;
    nativeMocks.cacheCover.mockReset();
    nativeMocks.clearCoverCache.mockReset().mockResolvedValue(undefined);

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
        const animation = {
          currentTime: 0,
          effect: null,
          playState: 'finished' as AnimationPlayState,
          onfinish: null as ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null,
          cancel: () => {
            animation.playState = 'idle';
          },
          finish: () => undefined,
        };
        queueMicrotask(() => {
          animation.onfinish?.call(
            animation as unknown as Animation,
            new Event('finish') as AnimationPlaybackEvent,
          );
        });
        return animation as unknown as Animation;
      });
    }

    stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 420 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 400 });
    document.body.appendChild(stage);

    await saveServer(server);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    stage.remove();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  async function mountLibrary(): Promise<void> {
    instance = mount(Library, {
      target: stage,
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
      expect(stage.textContent).not.toContain('Opening your saved library...');
    });
    flushSync();
  }

  it('displays locally cached native covers immediately while six remote transfers remain active and settles before clearing cache', async () => {
    runtime.native = true;
    runtime.connected = true;
    await reconcileBooks(server.id, createCatalog(500));

    const remoteReleases: Array<() => void> = [];
    const cachedSeries = new Set([491, 492, 493, 494, 495, 496, 497, 498, 499, 500]);

    nativeMocks.cacheCover.mockImplementation(
      async (
        _urls: string | readonly string[],
        _apiKey: string,
        coverKey: string,
        _signal?: AbortSignal,
        _namespace?: string,
        allowDownload?: boolean | (() => boolean | Promise<boolean>),
      ) => {
        const seriesId = Number(/^s(\d+)/.exec(coverKey)?.[1]);
        const fileName = coverKey.replace(/\.[a-z]+$/, '.img');
        if (cachedSeries.has(seriesId)) {
          return `web://covers/server/${fileName}`;
        }
        const canDownload =
          typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
        if (canDownload === false) {
          throw new Error('Offline');
        }
        await new Promise<void>((resolve) => {
          remoteReleases.push(resolve);
        });
        return `web://covers/server/${fileName}`;
      },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [],
      })) as unknown as typeof fetch,
    );

    await mountLibrary();

    await vi.waitFor(() => {
      expect(remoteReleases.length).toBe(6);
    });

    const searchInput = stage.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = '0049';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await vi.waitFor(() => {
      const renderedCovers = [...stage.querySelectorAll('img')].map((img) =>
        img.getAttribute('src'),
      );
      expect(renderedCovers).toContain('web://covers/server/s491-v491-c491.img');
      expect(renderedCovers).toContain('web://covers/server/s492-v492-c492.img');
    });
    expect(remoteReleases.length).toBe(6);

    const settingsButton = stage.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    );
    expect(settingsButton).not.toBeNull();
    flushSync(() => {
      settingsButton!.click();
    });

    const clearCacheButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Clear cover cache'),
    );
    expect(clearCacheButton).toBeDefined();
    flushSync(() => {
      clearCacheButton!.click();
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nativeMocks.clearCoverCache).not.toHaveBeenCalled();

    while (remoteReleases.length > 0) remoteReleases.shift()?.();
    await vi.waitFor(() => {
      expect(nativeMocks.clearCoverCache).toHaveBeenCalledTimes(1);
    });
  });

  it('aborts active offscreen browser cover fetches on window change and revokes object URLs past 48 offscreen covers', async () => {
    runtime.native = false;
    runtime.connected = true;
    await reconcileBooks(server.id, createCatalog(120));

    let blobCounter = 0;
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => `blob:cover-${++blobCounter}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const coverFetchSignals = new Map<string, AbortSignal>();
    let holdCovers = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes('/api/Image/')) {
          if (url.includes('/api/Library/libraries')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => [{ id: 1, name: 'Books', type: 2 }],
            } as unknown as Response);
          }
          if (url.includes('/api/Series/v2')) {
            return Promise.resolve({
              ok: false,
              status: 503,
              headers: { get: () => null },
            } as unknown as Response);
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          } as unknown as Response);
        }
        const coverUrl = new URL(url);
        const coverId =
          coverUrl.searchParams.get('chapterId') ??
          coverUrl.searchParams.get('volumeId') ??
          coverUrl.searchParams.get('seriesId') ??
          '';
        if (init?.signal) coverFetchSignals.set(coverId, init.signal);
        if (holdCovers) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          blob: async () => new Blob(['img']),
        } as unknown as Response);
      }) as typeof fetch),
    );

    await mountLibrary();

    await vi.waitFor(() => {
      expect(coverFetchSignals.size).toBe(6);
    });
    const initialIds = [...coverFetchSignals.keys()];

    holdCovers = false;
    const searchInput = stage.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Book 0011';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    for (const id of initialIds) {
      expect(coverFetchSignals.get(id)?.aborted).toBe(true);
    }

    await vi.waitFor(() => {
      expect(stage.querySelectorAll('img').length).toBeGreaterThan(0);
    });

    for (let group = 1; group <= 9; group += 1) {
      const prefix = String(group).padStart(4, '0');
      searchInput!.value = `Book ${prefix}`;
      flushSync(() => {
        searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(URL.createObjectURL).toHaveBeenCalled();
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    searchInput!.value = 'Book 00120';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(blobCounter).toBeGreaterThan(50);
    expect(revokedUrls.length).toBeGreaterThan(0);
  });
});
