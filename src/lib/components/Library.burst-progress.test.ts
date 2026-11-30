// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as ThemesModule from '../themes/themes';
import type * as SessionModule from '../reader/session';
import {
  getPendingSync,
  getReadingState,
  reconcileBooks,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: false, connectionType: 'none' })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec'],
    loadTheme: vi.fn(async () => true),
  };
});

const sessionHarness = vi.hoisted(() => {
  return {
    onLocation: null as
      | ((
          location: SessionModule.ReaderLocation,
          origin: SessionModule.ReaderLocationOrigin,
          returnTarget?: SessionModule.ReaderLinkReturnTarget,
        ) => void)
      | null,
    onTap: null as ((zone: 'previous' | 'center' | 'next') => void) | null,
    page: 0,
    pendingFlushLocation: null as SessionModule.ReaderLocation | null,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class BurstReaderSession {
      async open(
        _target: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _percentage: number | null,
        _appearance: unknown,
        onLocation: typeof sessionHarness.onLocation,
        onTap: typeof sessionHarness.onTap,
      ): Promise<void> {
        sessionHarness.onLocation = onLocation;
        sessionHarness.onTap = onTap;
        sessionHarness.page = 0;
        onLocation?.(
          {
            cfi: 'epubcfi(/6/2!/4/2/1:11)',
            xpath: '//body/DocFragment[1]/body/p[1]',
            href: 'chapter-1.xhtml',
            percentage: 0.01,
            spineIndex: 0,
            pageIndex: 0,
            pageCount: 100,
          },
          'restore',
        );
      }

      async next(): Promise<void> {
        sessionHarness.page += 1;
        const page = sessionHarness.page;
        sessionHarness.onLocation?.(
          {
            cfi: `epubcfi(/6/2!/4/${(page + 1) * 2}/1:11)`,
            xpath: `//body/DocFragment[1]/body/p[${page + 1}]`,
            href: 'chapter-1.xhtml',
            percentage: (page + 1) / 100,
            spineIndex: 0,
            pageIndex: page,
            pageCount: 100,
          },
          'navigation',
        );
      }

      async previous(): Promise<void> {
        sessionHarness.page = Math.max(0, sessionHarness.page - 1);
      }

      flushPendingNavigation(): void {
        if (sessionHarness.pendingFlushLocation) {
          const flushed = sessionHarness.pendingFlushLocation;
          sessionHarness.pendingFlushLocation = null;
          sessionHarness.onLocation?.(flushed, 'navigation');
        }
      }

      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      destroy = vi.fn();
    },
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

const seededBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Burst Persistence Book',
  author: 'Test Author',
  series: 'Test Series',
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: 'books/book-1.epub',
  downloadStatus: 'available',
  fileSize: 2048,
};

describe('Library + Reader burst turn local progress persistence', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(async () => {
    sessionHarness.onLocation = null;
    sessionHarness.onTap = null;
    sessionHarness.page = 0;
    sessionHarness.pendingFlushLocation = null;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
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
    await reconcileBooks(server.id, [seededBook]);
    target = document.createElement('div');
    target.className = 'app-stage';
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
    vi.restoreAllMocks();
  });

  it('persists the exact final visible CFI and sync_queue payload across bursts of 10 rapid turns and immediate reader exit', async () => {
    const Library = (await import('./Library.svelte')).default;
    mounted = mount(Library, {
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
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(sessionHarness.onTap).not.toBeNull();
    });

    // Execute a rapid burst of 10 turns
    for (let i = 0; i < 10; i += 1) {
      sessionHarness.onTap!('next');
      await Promise.resolve();
      await Promise.resolve();
    }

    await vi.waitFor(async () => {
      const state = await getReadingState(seededBook.id);
      expect(state?.cfi).toBe('epubcfi(/6/2!/4/22/1:11)');
    });

    const afterBurst = await getReadingState(seededBook.id);
    expect(afterBurst).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/22/1:11)',
      xpath: '//body/DocFragment[1]/body/p[11]',
      percentage: 0.11,
      pendingSync: true,
    });

    // Simulate an un-flushed rAF location right when closing the reader via Escape/Back
    sessionHarness.pendingFlushLocation = {
      cfi: 'epubcfi(/6/2!/4/30/1:11)',
      xpath: '//body/DocFragment[1]/body/p[15]',
      href: 'chapter-1.xhtml',
      percentage: 0.15,
      spineIndex: 0,
      pageIndex: 14,
      pageCount: 100,
    };

    // Close reader while pendingFlushLocation is queued for onDestroy
    sessionHarness.onTap!('center');
    flushSync();
    await vi.waitFor(() => {
      expect(target.querySelector('.reader-toolbar button')).not.toBeNull();
    });
    const backBtn = target.querySelector<HTMLButtonElement>('.reader-toolbar button')!;
    backBtn.click();
    flushSync();

    await vi.waitFor(async () => {
      const state = await getReadingState(seededBook.id);
      expect(state?.cfi).toBe('epubcfi(/6/2!/4/30/1:11)');
    });

    const pendingSync = await getPendingSync(server.id);
    expect(pendingSync).toHaveLength(1);
    expect(JSON.parse(pendingSync[0]!.payload)).toMatchObject({
      chapterId: seededBook.chapterId,
      pageNum: 1,
      bookScrollId: '//body/DocFragment[1]/body/p[15]',
    });
  });
});
