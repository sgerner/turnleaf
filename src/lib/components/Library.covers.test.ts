// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';
import {
  markDownloaded,
  reconcileBooks,
  saveServer,
  type ServerConfig,
} from '../database/database';
import { issue51VolumeDetail } from '../kavita/fixtures/issue-51-volume-detail';
import { mapSeriesToBooks } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError: actual.EpubTransferError,
    bookDownloadPath: actual.bookDownloadPath,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    resolveCoverCacheKey: actual.resolveCoverCacheKey,
    verifyDownloadedEpub: vi.fn(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    })),
  };
});

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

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
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  debug?: () => unknown,
  timeoutMs = 2_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await check(), debug ? JSON.stringify(debug()) : undefined).toBe(true);
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];
const createdObjectUrls: string[] = [];
const revokedObjectUrls: string[] = [];
let nextObjectUrlIndex = 0;

beforeEach(async () => {
  createdObjectUrls.length = 0;
  revokedObjectUrls.length = 0;
  nextObjectUrlIndex = 0;
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  const createObjectURL = vi.fn((obj: Blob | MediaSource) => {
    nextObjectUrlIndex += 1;
    const size = typeof (obj as { size?: unknown }).size === 'number' ? (obj as Blob).size : 0;
    const url = `blob:cover-size-${size}-${nextObjectUrlIndex}`;
    createdObjectUrls.push(url);
    return url;
  });
  const revokeObjectURL = vi.fn((url: string) => {
    revokedObjectUrls.push(url);
  });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
  Object.defineProperty(window.URL, 'createObjectURL', {
    configurable: true,
    value: createObjectURL,
  });
  Object.defineProperty(window.URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURL,
  });
  if (!Element.prototype.animate) {
    Element.prototype.animate = () =>
      ({
        cancel: () => {},
        finish: () => {},
        onfinish: null,
        finished: Promise.resolve(),
      }) as unknown as Animation;
  }
  await saveServer(server);
});

afterEach(() => {
  while (mountedInstances.length > 0) {
    const instance = mountedInstances.pop();
    if (instance) unmount(instance);
  }
  while (containers.length > 0) {
    containers.pop()?.remove();
  }
  vi.restoreAllMocks();
});

describe('Library per-book covers and versioned refresh', () => {
  it('renders distinct covers per book across Continue Reading, grid, and list views and refreshes updated cover versions', async () => {
    let coverGeneration = 'gen1';
    const requestedCoverUrls: string[] = [];

    const buildDetail = (generation: string) => ({
      ...issue51VolumeDetail,
      volumes: issue51VolumeDetail.volumes.map((volume, index) => ({
        ...volume,
        coverImage: `v${volume.id}-${generation}.webp`,
        chapters: volume.chapters.map((chapter) => ({
          ...chapter,
          pagesRead: index === 0 ? 4 : 0,
          lastReadingProgressUtc: index === 0 ? '2026-09-10T10:00:00Z' : '0001-01-01T00:00:00',
          lastModifiedUtc:
            index === 0 && generation === 'gen2' ? '2026-09-12T15:00:00Z' : '2026-09-05T10:00:00Z',
        })),
      })),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/Series/v2')) {
        return jsonResponse([
          {
            id: 82,
            libraryId: 1,
            name: 'The Seven Great Monarchies Of The Ancient Eastern World',
            format: 3,
            pages: 44,
            pagesRead: 4,
            created: '2026-09-05T00:00:00Z',
            latestReadDate: '2026-09-10T10:00:00Z',
            coverImage: 'series82.webp',
          },
        ]);
      }
      if (url.includes('/api/Series/series-detail')) {
        return jsonResponse(buildDetail(coverGeneration));
      }
      if (url.includes('/api/Image/chapter-cover')) {
        requestedCoverUrls.push(url);
        const chapterId = new URL(url).searchParams.get('chapterId');
        if (chapterId === '1406') {
          return new Response(new TextEncoder().encode(`ch-1406-${coverGeneration}`), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response(null, { status: 404 });
      }
      if (url.includes('/api/Image/volume-cover')) {
        requestedCoverUrls.push(url);
        const volumeId = new URL(url).searchParams.get('volumeId');
        return new Response(new TextEncoder().encode(`vol-${volumeId}-${coverGeneration}`), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (url.includes('/api/Image/series-cover')) {
        requestedCoverUrls.push(url);
        return new Response(new TextEncoder().encode('series-82'), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const [initialSeries] = normalizeSeriesPage([
      {
        id: 82,
        libraryId: 1,
        name: 'The Seven Great Monarchies Of The Ancient Eastern World',
        format: 3,
        pages: 44,
        pagesRead: 4,
        created: '2026-09-05T00:00:00Z',
        latestReadDate: '2026-09-10T10:00:00Z',
        coverImage: 'series82.webp',
      },
    ]);
    await reconcileBooks(
      server.id,
      mapSeriesToBooks(server.id, initialSeries!, normalizeSeriesDetail(buildDetail('gen1'))),
    );
    await markDownloaded('server-1:82:1406', 'books/vol3.epub', 1955734);

    const Library = (await import('./Library.svelte')).default;
    const target = document.createElement('div');
    target.className = 'app-stage';
    Object.defineProperties(target, {
      clientWidth: { configurable: true, value: 1024 },
      clientHeight: { configurable: true, value: 900 },
    });
    document.body.appendChild(target);
    containers.push(target);

    const instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onChangeServerAddress: vi.fn(),
      },
    });
    mountedInstances.push(instance);

    await waitForCondition(
      () => {
        const gridImages = target.querySelectorAll('#library-results article[data-book-id] img');
        return gridImages.length === 4;
      },
      () => ({
        articles: target.querySelectorAll('#library-results article[data-book-id]').length,
        imgs: target.querySelectorAll('#library-results article[data-book-id] img').length,
        fetchCalls: fetchMock.mock.calls.map((c) => String(c[0])),
        statusText: target.querySelector('[role="status"], .alert')?.textContent?.trim(),
      }),
    );

    const gridSrcs = [
      ...target.querySelectorAll<HTMLImageElement>('#library-results article[data-book-id] img'),
    ].map((img) => img.getAttribute('src'));
    expect(new Set(gridSrcs).size).toBe(4);

    const continueCover = target.querySelector<HTMLImageElement>('main > button.card img');
    expect(continueCover?.getAttribute('src')).toBe(gridSrcs[0]);

    // Switch to list view and verify all 4 books keep distinct covers
    const listToggle = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'List',
    );
    expect(listToggle).toBeTruthy();
    listToggle?.click();
    flushSync();

    await waitForCondition(
      () => target.querySelectorAll('#library-results article[data-book-id] img').length === 4,
    );
    const listSrcs = [
      ...target.querySelectorAll<HTMLImageElement>('#library-results article[data-book-id] img'),
    ].map((img) => img.getAttribute('src'));
    expect(listSrcs).toEqual(gridSrcs);

    // Update server cover metadata on Vol 3 (chapter 1406) and trigger library refresh
    const initialVol3Src = listSrcs[0]!;
    coverGeneration = 'gen2';
    requestedCoverUrls.length = 0;

    const refreshButton = [...target.querySelectorAll<HTMLButtonElement>('header button')].find(
      (btn) => btn.getAttribute('aria-label')?.toLowerCase().includes('refresh'),
    );
    expect(refreshButton).toBeTruthy();
    refreshButton?.click();

    await waitForCondition(() => {
      const currentFirst = target
        .querySelector<HTMLImageElement>('#library-results article[data-book-id] img')
        ?.getAttribute('src');
      return Boolean(currentFirst && currentFirst !== initialVol3Src);
    });

    const updatedListSrcs = [
      ...target.querySelectorAll<HTMLImageElement>('#library-results article[data-book-id] img'),
    ].map((img) => img.getAttribute('src'));
    expect(new Set(updatedListSrcs).size).toBe(4);
    expect(revokedObjectUrls).toContain(initialVol3Src);
  });

  it('aborts an in-flight older cover revision on refresh and keeps the refreshed cover', async () => {
    let coverGeneration = 'gen1';
    let releaseHeldGen1Cover: (() => void) | undefined;
    let gen1Signal: AbortSignal | null | undefined;
    let gen1Started = false;

    const buildDetail = (generation: string) => ({
      ...issue51VolumeDetail,
      volumes: issue51VolumeDetail.volumes.slice(0, 1).map((volume) => ({
        ...volume,
        coverImage: `v${volume.id}-${generation}.webp`,
        chapters: volume.chapters.map((chapter) => ({
          ...chapter,
          pagesRead: 4,
          lastReadingProgressUtc: '2026-09-10T10:00:00Z',
          lastModifiedUtc: generation === 'gen2' ? '2026-09-12T15:00:00Z' : '2026-09-05T10:00:00Z',
        })),
      })),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/Series/v2')) {
        return jsonResponse([
          {
            id: 82,
            libraryId: 1,
            name: 'The Seven Great Monarchies Of The Ancient Eastern World',
            format: 3,
            pages: 44,
            pagesRead: 4,
            created: '2026-09-05T00:00:00Z',
            latestReadDate: '2026-09-10T10:00:00Z',
            coverImage: 'series82.webp',
          },
        ]);
      }
      if (url.includes('/api/Series/series-detail')) {
        return jsonResponse(buildDetail(coverGeneration));
      }
      if (url.includes('/api/Image/chapter-cover')) {
        if (!gen1Started) {
          gen1Started = true;
          gen1Signal = init?.signal;
          await new Promise<void>((resolve) => {
            releaseHeldGen1Cover = resolve;
          });
          return new Response(new TextEncoder().encode('stale-gen1-cover-bytes'), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response(new TextEncoder().encode('fresh-gen2-cover-bytes-updated'), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const [initialSeries] = normalizeSeriesPage([
      {
        id: 82,
        libraryId: 1,
        name: 'The Seven Great Monarchies Of The Ancient Eastern World',
        format: 3,
        pages: 44,
        pagesRead: 4,
        created: '2026-09-05T00:00:00Z',
        latestReadDate: '2026-09-10T10:00:00Z',
        coverImage: 'series82.webp',
      },
    ]);
    await reconcileBooks(
      server.id,
      mapSeriesToBooks(server.id, initialSeries!, normalizeSeriesDetail(buildDetail('gen1'))),
    );
    await markDownloaded('server-1:82:1406', 'books/vol3.epub', 1955734);

    const Library = (await import('./Library.svelte')).default;
    const target = document.createElement('div');
    target.className = 'app-stage';
    Object.defineProperties(target, {
      clientWidth: { configurable: true, value: 1024 },
      clientHeight: { configurable: true, value: 900 },
    });
    document.body.appendChild(target);
    containers.push(target);

    const instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onChangeServerAddress: vi.fn(),
      },
    });
    mountedInstances.push(instance);

    await waitForCondition(() => gen1Started);

    coverGeneration = 'gen2';
    const refreshButton = [...target.querySelectorAll<HTMLButtonElement>('header button')].find(
      (btn) => btn.getAttribute('aria-label')?.toLowerCase().includes('refresh'),
    );
    expect(refreshButton).toBeTruthy();
    refreshButton?.click();

    await waitForCondition(() => Boolean(gen1Signal?.aborted));
    releaseHeldGen1Cover?.();

    await waitForCondition(() => {
      const img = target.querySelector<HTMLImageElement>(
        '#library-results article[data-book-id] img',
      );
      return Boolean(img?.getAttribute('src')?.includes('cover-size-30-'));
    });

    const cardImg = target.querySelector<HTMLImageElement>(
      '#library-results article[data-book-id] img',
    );
    expect(cardImg?.getAttribute('src')).toMatch(/^blob:cover-size-30-/);
  });
});
