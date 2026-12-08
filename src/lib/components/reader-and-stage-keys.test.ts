// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type * as ReleasesModule from '../github/releases';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ReaderSessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';

const mocks = vi.hoisted(() => {
  let currentPlatform = 'ios';
  let nativePlatform = true;
  let networkConnected = false;
  let useRealReaderSession = false;
  let capturedKeyboardHandler: ((event: KeyboardEvent) => void) | null = null;
  let capturedSelectionHandler: ((selection: { cfi: string; text: string } | null) => void) | null =
    null;
  let capturedIllustrationHandler: NonNullable<
    Parameters<ReaderSessionModule.ReaderSession['open']>[9]
  > | null = null;
  const nextSpy = vi.fn(async () => undefined);
  const previousSpy = vi.fn(async () => undefined);
  const clearTextSelectionSpy = vi.fn();
  const hideSystemBarsSpy = vi.fn(async () => undefined);
  const showSystemBarsSpy = vi.fn(async () => undefined);
  const setSystemBarsStyleSpy = vi.fn<(options: { style: string }) => Promise<void>>(
    async () => undefined,
  );
  const setVolumeButtonsSpy = vi.fn(async () => undefined);
  const setReaderChromeSpy = vi.fn<
    (options: { enabled: boolean; pageButtons?: boolean }) => Promise<void>
  >(async () => undefined);
  const setPageButtonsSpy = vi.fn<(options: { enabled: boolean }) => Promise<void>>(
    async () => undefined,
  );
  const setKeepAwakeSpy = vi.fn<(options: { enabled: boolean }) => Promise<void>>(
    async () => undefined,
  );
  const saveLocalProgressSpy = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
  const realEpubMocks = {
    activeLocation: undefined as unknown,
    contentHooks: [] as Array<(contents: Contents) => void>,
    listeners: new Map<string, (...args: unknown[]) => void>(),
    nextImpl: vi.fn<() => Promise<void>>(async () => undefined),
  };
  const fetchLatestGithubReleaseSpy = vi.fn<
    () => Promise<{
      version: string;
      title: string;
      releaseUrl: string;
      downloadUrl: string;
    } | null>
  >(async () => null);

  return {
    getPlatform: () => currentPlatform,
    setPlatform: (platform: string, isNative = platform !== 'web') => {
      currentPlatform = platform;
      nativePlatform = isNative;
    },
    isNativePlatform: () => nativePlatform,
    isNetworkConnected: () => networkConnected,
    setNetworkConnected: (connected: boolean) => {
      networkConnected = connected;
    },
    shouldUseRealReaderSession: () => useRealReaderSession,
    setUseRealReaderSession: (enabled: boolean) => {
      useRealReaderSession = enabled;
    },
    getKeyboardHandler: () => capturedKeyboardHandler,
    setKeyboardHandler: (handler: ((event: KeyboardEvent) => void) | null) => {
      capturedKeyboardHandler = handler;
    },
    getSelectionHandler: () => capturedSelectionHandler,
    setSelectionHandler: (
      handler: ((selection: { cfi: string; text: string } | null) => void) | null,
    ) => {
      capturedSelectionHandler = handler;
    },
    getIllustrationHandler: () => capturedIllustrationHandler,
    setIllustrationHandler: (
      handler: NonNullable<Parameters<ReaderSessionModule.ReaderSession['open']>[9]> | null,
    ) => {
      capturedIllustrationHandler = handler;
    },
    nextSpy,
    previousSpy,
    clearTextSelectionSpy,
    hideSystemBarsSpy,
    showSystemBarsSpy,
    setSystemBarsStyleSpy,
    setVolumeButtonsSpy,
    setReaderChromeSpy,
    setPageButtonsSpy,
    setKeepAwakeSpy,
    saveLocalProgressSpy,
    realEpubMocks,
    fetchLatestGithubReleaseSpy,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mocks.getPlatform(),
    isNativePlatform: () => mocks.isNativePlatform(),
  },
  SystemBarsStyle: {
    Dark: 'DARK',
    Light: 'LIGHT',
    Default: 'DEFAULT',
  },
  SystemBars: {
    hide: () => mocks.hideSystemBarsSpy(),
    show: () => mocks.showSystemBarsSpy(),
    setStyle: (options: { style: string }) => mocks.setSystemBarsStyleSpy(options),
    setAnimation: vi.fn(async () => undefined),
  },
  registerPlugin: vi.fn((name: string) => {
    if (name === 'VolumeButtons') return { setEnabled: mocks.setVolumeButtonsSpy };
    if (name === 'ReaderChrome') {
      return {
        setEnabled: mocks.setReaderChromeSpy,
        setPageButtons: mocks.setPageButtonsSpy,
      };
    }
    if (name === 'KeepAwake') return { setEnabled: mocks.setKeepAwakeSpy };
    return { setEnabled: vi.fn(async () => undefined) };
  }),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: mocks.isNetworkConnected(),
      connectionType: mocks.isNetworkConnected() ? 'wifi' : 'none',
    })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  },
}));

const dbMocks = vi.hoisted(() => ({
  server: null as {
    id: string;
    displayName: string;
    baseUrl: string;
    credentialRef: string;
    kavitaVersion: string;
    lastConnectedAt: string;
  } | null,
  preferences: new Map<string, string>(),
  books: [] as Array<{
    id: string;
    serverId: string;
    seriesId: number;
    chapterId: number;
    title: string;
    author: string | null;
    series: string | null;
    pages: number;
    pagesRead: number;
    downloadPath: string | null;
    downloadStatus: string;
    fileSize: number | null;
    lastReadAt: string | null;
    remoteAvailable: boolean;
  }>,
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: vi.fn(async (keys: string[]) => {
      const out = new Map<string, string>();
      for (const key of keys) {
        const val = dbMocks.preferences.get(key);
        if (val !== undefined) out.set(key, val);
      }
      return out;
    }),
    setPreferences: vi.fn(async (entries: ReadonlyMap<string, string>) => {
      for (const [k, v] of entries) dbMocks.preferences.set(k, v);
    }),
    setPreference: vi.fn(async (key: string, value: string) => {
      dbMocks.preferences.set(key, value);
    }),
    getServer: vi.fn(async () => dbMocks.server),
    getBooks: vi.fn(async () => dbMocks.books),
    getBookById: vi.fn(async (id: string) => dbMocks.books.find((book) => book.id === id) ?? null),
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
    resetLocalDatabase: vi.fn(async () => undefined),
    getReadingState: vi.fn(async () => null),
    acceptRemoteProgress: vi.fn(async () => true),
    markDownloaded: vi.fn(async () => undefined),
    markBookCompleted: vi.fn(async () => undefined),
    removeDownload: vi.fn(async () => undefined),
    removeServer: vi.fn(async () => undefined),
    reconcileBooks: vi.fn(async () => undefined),
    saveLocalProgress: (...args: unknown[]) => mocks.saveLocalProgressSpy(...args),
    saveRemoteProgress: vi.fn(async () => true),
    saveServer: vi.fn(async () => undefined),
  };
});

vi.mock('../native/credentials', () => ({
  prepare: vi.fn(async () => undefined),
  getApiKey: vi.fn(async () => 'test-api-key'),
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('../github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: () => mocks.fetchLatestGithubReleaseSpy(),
  };
});

vi.mock('epubjs', async (importOriginal) => ({
  ...(await importOriginal()),
  default: vi.fn(() => {
    const sections = [{ href: 'chapter-1.xhtml', index: 0 }];
    const rendition = {
      hooks: {
        content: {
          register: vi.fn((cb: (contents: Contents) => void) => {
            mocks.realEpubMocks.contentHooks.push(cb);
          }),
        },
      },
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        mocks.realEpubMocks.listeners.set(event, listener);
      }),
      off: vi.fn((event: string) => {
        mocks.realEpubMocks.listeners.delete(event);
      }),
      started: Promise.resolve(),
      location: undefined as { start: { cfi: string } } | undefined,
      themes: { register: vi.fn(), select: vi.fn() },
      annotations: { highlight: vi.fn(), remove: vi.fn() },
      getContents: vi.fn(() => []),
      getRange: vi.fn(() => {
        throw new Error('no range');
      }),
      display: vi.fn(async () => {
        const initial: Location = {
          start: {
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            href: 'chapter-1.xhtml',
            index: 0,
            percentage: 0.1,
            displayed: { page: 1, total: 10 },
          },
        } as Location;
        mocks.realEpubMocks.activeLocation = initial;
        mocks.realEpubMocks.listeners.get('relocated')?.(initial);
      }),
      next: () => mocks.realEpubMocks.nextImpl(),
      prev: vi.fn(async () => undefined),
      currentLocation: vi.fn(() => mocks.realEpubMocks.activeLocation),
      resize: vi.fn(),
      destroy: vi.fn(),
    };
    const tasks: Array<(...args: unknown[]) => unknown> = [];
    const contentHook = {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as (...args: unknown[]) => unknown);
        }
      },
      deregister(fn: (...args: unknown[]) => unknown) {
        const index = tasks.indexOf(fn);
        if (index >= 0) tasks.splice(index, 1);
      },
      list() {
        return tasks;
      },
      async trigger(...args: unknown[]) {
        for (const task of tasks) await task(...args);
      },
    };
    return {
      renderTo: vi.fn((target: HTMLElement) => {
        const iframe = document.createElement('iframe');
        target.append(iframe);
        queueMicrotask(() => {
          if (!iframe.contentDocument) return;
          const contents = {
            document: iframe.contentDocument,
            window: {
              frameElement: iframe,
              getSelection: () => ({ isCollapsed: true, toString: () => '' }),
              addEventListener: vi.fn(),
              removeEventListener: vi.fn(),
            },
            on: vi.fn(),
          } as unknown as Contents;
          for (const cb of mocks.realEpubMocks.contentHooks) cb(contents);
        });
        return rendition;
      }),
      destroy: vi.fn(),
      packaging: { navPath: '', ncxPath: '' },
      spine: {
        hooks: { content: contentHook },
        sections,
        each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
          for (const s of sections) visit(s);
        }),
      },
      navigation: { toc: [{ label: 'Chapter 1', href: 'chapter-1.xhtml', subitems: [] }] },
    };
  }),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(async () => ''),
    clearCoverCache: vi.fn(async () => undefined),
    clearDownloadedBooks: vi.fn(async () => undefined),
    cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
    deleteDownloadedEpub: vi.fn(async () => undefined),
    downloadEpub: vi.fn(),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(),
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof ReaderSessionModule>();
  class DelegatingMockReaderSession {
    private real: ReaderSessionModule.ReaderSession | null = null;

    constructor(bookUrl: string) {
      if (mocks.shouldUseRealReaderSession()) {
        this.real = new actual.ReaderSession(bookUrl);
      }
    }

    async open(
      target: HTMLElement,
      cfi: string | null,
      xpath: string | null,
      percentage: number | null,
      appearance: Parameters<ReaderSessionModule.ReaderSession['open']>[4],
      onLocation: Parameters<ReaderSessionModule.ReaderSession['open']>[5],
      onTap: Parameters<ReaderSessionModule.ReaderSession['open']>[6],
      onSelection?: Parameters<ReaderSessionModule.ReaderSession['open']>[7],
      onKeyboardNavigation?: Parameters<ReaderSessionModule.ReaderSession['open']>[8],
      onIllustration?: Parameters<ReaderSessionModule.ReaderSession['open']>[9],
      onContentFocusChange?: Parameters<ReaderSessionModule.ReaderSession['open']>[10],
    ): Promise<void> {
      if (this.real) {
        await this.real.open(
          target,
          cfi,
          xpath,
          percentage,
          appearance,
          onLocation,
          onTap,
          onSelection,
          onKeyboardNavigation,
          onIllustration,
          onContentFocusChange,
        );
        return;
      }
      mocks.setKeyboardHandler(onKeyboardNavigation ?? null);
      mocks.setSelectionHandler(onSelection ?? null);
      mocks.setIllustrationHandler(onIllustration ?? null);
      const iframe = document.createElement('iframe');
      target.append(iframe);
      if (iframe.contentDocument) {
        if (onKeyboardNavigation) {
          iframe.contentDocument.addEventListener('keydown', onKeyboardNavigation, {
            passive: false,
          });
        }
        if (onContentFocusChange) {
          iframe.contentDocument.addEventListener('focusin', onContentFocusChange);
          iframe.contentDocument.addEventListener('focusout', onContentFocusChange);
        }
      }
      onLocation(
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          xpath: '/body/div[1]/p[1]',
          href: 'chapter-1.xhtml',
          percentage: 0.25,
          spineIndex: 0,
          pageIndex: 1,
          pageCount: 10,
        },
        'restore',
      );
    }
    async next(): Promise<void> {
      if (this.real) return this.real.next();
      await mocks.nextSpy();
    }
    async previous(): Promise<void> {
      if (this.real) return this.real.previous();
      await mocks.previousSpy();
    }
    tableOfContents() {
      if (this.real) return this.real.tableOfContents();
      return [{ label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] }];
    }
    getVisiblePassages() {
      if (this.real) return this.real.getVisiblePassages();
      return [];
    }
    clearTextSelection(): void {
      if (this.real) {
        this.real.clearTextSelection();
        return;
      }
      mocks.clearTextSelectionSpy();
    }
    updateHighlights(annotations: Array<{ cfi: string }>): void {
      this.real?.updateHighlights(annotations);
    }
    applyAppearance(
      appearance: Parameters<ReaderSessionModule.ReaderSession['applyAppearance']>[0],
    ): void {
      this.real?.applyAppearance(appearance);
    }
    async search(query: string) {
      if (this.real) return this.real.search(query);
      return [];
    }
    async display(href: string): Promise<void> {
      if (this.real) return this.real.display(href);
    }
    async displayCfi(cfi: string): Promise<boolean> {
      if (this.real) return this.real.displayCfi(cfi);
      return true;
    }
    async displayServerLocation(xpath: string): Promise<boolean> {
      if (this.real) return this.real.displayServerLocation(xpath);
      return true;
    }
    async displayServerPercentage(percentage: number): Promise<boolean> {
      if (this.real) return this.real.displayServerPercentage(percentage);
      return true;
    }
    destroy(): void {
      if (this.real) {
        this.real.destroy();
        this.real = null;
        return;
      }
      mocks.setKeyboardHandler(null);
      mocks.setSelectionHandler(null);
    }
  }
  return {
    ...actual,
    ReaderSession: DelegatingMockReaderSession,
  };
});

import App from '../../App.svelte';
import Reader from './Reader.svelte';

async function flushAll(): Promise<void> {
  await vi.dynamicImportSettled();
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}

describe('Reader and .app-stage keyboard and hardware button behavior', () => {
  let host: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.server = null;
    dbMocks.preferences.clear();
    dbMocks.books = [];
    mocks.fetchLatestGithubReleaseSpy.mockResolvedValue(null);
    mocks.setNetworkConnected(false);
    mocks.setUseRealReaderSession(false);
    mocks.realEpubMocks.activeLocation = undefined;
    mocks.realEpubMocks.contentHooks.length = 0;
    mocks.realEpubMocks.listeners.clear();
    mocks.realEpubMocks.nextImpl.mockReset();
    mocks.realEpubMocks.nextImpl.mockImplementation(async () => undefined);
    mocks.hideSystemBarsSpy.mockImplementation(async () => undefined);
    mocks.showSystemBarsSpy.mockImplementation(async () => undefined);
    mocks.setSystemBarsStyleSpy.mockImplementation(async () => undefined);
    mocks.setPageButtonsSpy.mockImplementation(async () => undefined);
    mocks.setKeepAwakeSpy.mockImplementation(async () => undefined);
    mocks.saveLocalProgressSpy.mockImplementation(async () => undefined);
    mocks.setPlatform('ios', true);
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = (() => {
        const anim = {
          currentTime: 0,
          playState: 'running',
          effect: null,
          finished: Promise.resolve(),
          onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
          cancel() {
            anim.playState = 'idle';
          },
          finish() {
            anim.playState = 'finished';
          },
        };
        queueMicrotask(() => {
          if (anim.playState !== 'idle') {
            anim.playState = 'finished';
            anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
          }
        });
        return anim as unknown as Animation;
      }) as typeof Element.prototype.animate;
    }
    host = document.createElement('div');
    document.body.innerHTML = '';
    document.body.append(host);
    document.body.focus();
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    host.remove();
  });

  it('scrolls onboarding and restores keyboard focus after clearing library search and filters', async () => {
    mocks.setPlatform('web', false);
    mounted = mount(App, { target: host });
    await flushAll();

    const stage = host.querySelector<HTMLElement>('.app-stage')!;
    expect(stage).toBeTruthy();
    Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(stage, 'scrollHeight', { value: 2000, configurable: true });
    stage.scrollTop = 0;
    document.body.focus();

    // Onboarding view: all 7 scroll keys (8 combinations) move .app-stage.scrollTop
    for (const [key, shiftKey, expected] of [
      ['PageDown', false, 350],
      ['PageUp', false, 0],
      [' ', false, 350],
      [' ', true, 0],
      ['ArrowDown', false, 40],
      ['ArrowUp', false, 0],
      ['End', false, 1600],
      ['Home', false, 0],
    ] as const) {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
      );
      expect(stage.scrollTop).toBe(expected);
    }

    unmount(mounted);
    mounted = null;

    // Library view with books
    dbMocks.server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.0',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    dbMocks.books = Array.from({ length: 20 }, (_, i) => ({
      id: `book-${i}`,
      serverId: 'primary',
      seriesId: i + 1,
      chapterId: i + 100,
      title: `Book Title ${i}`,
      author: `Author ${i}`,
      series: `Series ${i}`,
      pages: 300,
      pagesRead: 10,
      downloadPath: 'books/book.epub',
      downloadStatus: 'available',
      fileSize: 1024,
      lastReadAt: null,
      remoteAvailable: true,
    }));

    mounted = mount(App, { target: host });
    await flushAll();

    const libraryStage = host.querySelector<HTMLElement>('.app-stage')!;
    Object.defineProperty(libraryStage, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(libraryStage, 'scrollHeight', { value: 2400, configurable: true });
    libraryStage.scrollTop = 0;

    // Focus search, type query, then click Clear search -> immediately operable
    const searchInput = host.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.focus();
    searchInput.value = 'Book Title 1';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();

    const clearSearchButton = host.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
    expect(clearSearchButton).toBeTruthy();
    clearSearchButton.focus();
    flushSync(() => clearSearchButton.click());

    expect(document.activeElement).toBe(searchInput);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', cancelable: true }));
    expect(libraryStage.scrollTop).toBe(0);

    // Click Clear library filters -> immediately operable
    const clearFiltersButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="Clear library filters"]',
    )!;
    expect(clearFiltersButton).toBeTruthy();
    clearFiltersButton.focus();
    flushSync(() => clearFiltersButton.click());

    await flushAll();
    expect(document.activeElement?.id).toBe('library-results');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    expect(libraryStage.scrollTop).toBe(40);

    // Search with no matching books -> click Clear search and filters -> immediately operable
    searchInput.focus();
    searchInput.value = 'nonexistent-query-xyz';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();

    const clearEmptyStateButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Clear search and filters',
    )!;
    expect(clearEmptyStateButton).toBeTruthy();
    clearEmptyStateButton.focus();
    flushSync(() => clearEmptyStateButton.click());

    await flushAll();
    expect(document.activeElement?.id).toBe('library-results');
    expect(libraryStage.scrollTop).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', cancelable: true }));
    expect(libraryStage.scrollTop).toBe(350);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    expect(libraryStage.scrollTop).toBe(390);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', cancelable: true }));
    expect(libraryStage.scrollTop).toBe(40);
  });

  it('preserves releaseBanner inert coordination and suppresses .app-stage scroll forwarding while stageOverlayActive is true', async () => {
    mocks.setPlatform('android', true);
    mocks.setNetworkConnected(true);
    mocks.fetchLatestGithubReleaseSpy.mockResolvedValue({
      version: '0.9.0',
      title: 'Reader Update',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.9.0',
      downloadUrl: 'https://github.com/sgerner/turnleaf/releases/download/v0.9.0/turnleaf.apk',
    });
    dbMocks.server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.0',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    dbMocks.books = [
      {
        id: 'book-0',
        serverId: 'primary',
        seriesId: 1,
        chapterId: 100,
        title: 'Book Title 0',
        author: 'Author 0',
        series: 'Series 0',
        pages: 300,
        pagesRead: 10,
        downloadPath: 'books/book.epub',
        downloadStatus: 'available',
        fileSize: 1024,
        lastReadAt: null,
        remoteAvailable: true,
      },
    ];

    mounted = mount(App, { target: host });
    await flushAll();

    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    const stage = host.querySelector<HTMLElement>('.app-stage')!;
    expect(banner).toBeTruthy();
    expect(banner.inert).toBe(false);

    Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(stage, 'scrollHeight', { value: 2000, configurable: true });
    stage.scrollTop = 0;
    document.body.focus();

    // Body focus scrolls .app-stage even when release banner is visible
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', cancelable: true }));
    expect(stage.scrollTop).toBe(350);

    // Focusing a control inside releaseBanner does not forward Space to .app-stage
    const dismissButton = [...banner.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    )!;
    dismissButton.focus();
    const spaceOnDismiss = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    dismissButton.dispatchEvent(spaceOnDismiss);
    expect(spaceOnDismiss.defaultPrevented).toBe(false);
    expect(stage.scrollTop).toBe(350);

    // Opening Library settings activates stageOverlayActive -> banner becomes inert and stage scroll is suppressed
    const openSettingsButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    openSettingsButton.focus();
    openSettingsButton.click();
    await flushAll();
    expect(banner.inert).toBe(true);

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', cancelable: true }));
    expect(stage.scrollTop).toBe(350);

    // Closing Library settings restores banner interactivity, returns focus to Open settings, and restores stage scroll on body focus
    host.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    await flushAll();
    expect(banner.inert).toBe(false);
    expect(document.activeElement).toBe(openSettingsButton);

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    expect(stage.scrollTop).toBe(390);

    // Dismissing the release banner still works after overlay close
    dismissButton.click();
    await flushAll();
    expect(host.querySelector('.release-banner')).toBeNull();
  });

  it('turns pages with ArrowUp, ArrowDown, PageUp, PageDown, and Shift+Space on window and EPUB iframe with defaultPrevented, and blocks all open reader panels', async () => {
    const onSyncLatest = vi.fn(async () => ({
      xpath: '/body/div[2]/p[4]',
      percentage: 0.75,
      accept: vi.fn(async () => undefined),
    }));

    mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-1',
        title: 'Sample Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await flushAll();

    const helpText = host.querySelector('#reader-keyboard-help')?.textContent ?? '';
    expect(helpText).toContain('Up');
    expect(helpText).toContain('Down');
    expect(helpText).toContain('Shift+Space');
    expect(helpText).toContain('clear selected text');

    // Window keydown turns one page with defaultPrevented = true
    for (const [key, shiftKey, spy] of [
      ['ArrowDown', false, mocks.nextSpy],
      ['PageDown', false, mocks.nextSpy],
      ['ArrowUp', false, mocks.previousSpy],
      ['PageUp', false, mocks.previousSpy],
      [' ', true, mocks.previousSpy],
    ] as const) {
      spy.mockClear();
      const event = new KeyboardEvent('keydown', {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await flushAll();
      expect(spy).toHaveBeenCalledOnce();
    }

    // EPUB iframe keydown turns one page with defaultPrevented = true
    const iframe = host.querySelector('iframe')!;
    expect(iframe).toBeTruthy();
    for (const [key, spy] of [
      ['ArrowDown', mocks.nextSpy],
      ['PageDown', mocks.nextSpy],
      ['ArrowUp', mocks.previousSpy],
      ['PageUp', mocks.previousSpy],
    ] as const) {
      spy.mockClear();
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        view: iframe.contentWindow,
      });
      iframe.contentDocument!.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await flushAll();
      expect(spy).toHaveBeenCalledOnce();
    }

    // Shift+Arrow in EPUB iframe is left alone for text selection, and Escape clears active selection
    mocks.nextSpy.mockClear();
    mocks.previousSpy.mockClear();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      const shiftArrow = new KeyboardEvent('keydown', {
        key,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
        view: iframe.contentWindow,
      });
      iframe.contentDocument!.body.dispatchEvent(shiftArrow);
      expect(shiftArrow.defaultPrevented).toBe(false);
    }
    expect(mocks.nextSpy).not.toHaveBeenCalled();
    expect(mocks.previousSpy).not.toHaveBeenCalled();

    // Focused link inside EPUB iframe suppresses page-turn keys
    const epubLink = iframe.contentDocument!.createElement('a');
    epubLink.href = '#footnote';
    epubLink.textContent = 'Footnote 1';
    iframe.contentDocument!.body.append(epubLink);
    epubLink.focus();
    const keyOnLink = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
      view: iframe.contentWindow,
    });
    epubLink.dispatchEvent(keyOnLink);
    expect(keyOnLink.defaultPrevented).toBe(false);
    expect(mocks.nextSpy).not.toHaveBeenCalled();
    epubLink.remove();

    mocks.getSelectionHandler()?.({ cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:5)', text: 'Hello' });
    await flushAll();
    expect(host.querySelector('[aria-label="Selected text"]')).not.toBeNull();
    mocks.clearTextSelectionSpy.mockClear();
    const escapeSelection = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escapeSelection);
    await flushAll();
    expect(escapeSelection.defaultPrevented).toBe(true);
    expect(mocks.clearTextSelectionSpy).toHaveBeenCalledOnce();
    expect(host.querySelector('[aria-label="Selected text"]')).toBeNull();

    // Hardware page button turns pages even when appearance.volumeButtons is false
    mocks.nextSpy.mockClear();
    mocks.previousSpy.mockClear();
    const pageNext = new Event('turnleafPageButton');
    Object.assign(pageNext, { direction: 'next' });
    window.dispatchEvent(pageNext);
    await flushAll();
    expect(mocks.nextSpy).toHaveBeenCalledOnce();

    const pagePrev = new Event('turnleafPageButton');
    Object.assign(pagePrev, { direction: 'previous' });
    window.dispatchEvent(pagePrev);
    await flushAll();
    expect(mocks.previousSpy).toHaveBeenCalledOnce();

    // Volume button is ignored while appearance.volumeButtons is false
    mocks.nextSpy.mockClear();
    const volNextDisabled = new Event('turnleafVolumeButton');
    Object.assign(volNextDisabled, { direction: 'next' });
    window.dispatchEvent(volNextDisabled);
    expect(mocks.nextSpy).not.toHaveBeenCalled();

    // Reveal reader toolbar so we can open each of the 6 reader panels
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushAll();

    const panelTriggers = [
      {
        selector: '[aria-controls="reader-appearance"]',
        closeSelector: '[aria-label="Close reading appearance"]',
      },
      {
        selector: '[aria-controls="reader-contents"]',
        closeSelector: '[aria-label="Close table of contents"]',
      },
      {
        selector: '[aria-controls="reader-bookmarks"]',
        closeSelector: '[aria-label="Close bookmarks and history"]',
      },
      {
        selector: '[aria-controls="reader-annotations"]',
        closeSelector: '[aria-label="Close highlights and notes"]',
      },
      {
        selector: '[aria-controls="reader-search"]',
        closeSelector: '[aria-label="Close book search"]',
      },
      { selector: '[aria-label="Sync latest reading position"]', closeSelector: null },
    ];

    for (const panel of panelTriggers) {
      host.querySelector<HTMLButtonElement>(panel.selector)!.click();
      await flushAll();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      for (const key of [
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'PageUp',
        'PageDown',
        ' ',
      ]) {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      }
      const blockedPageBtn = new Event('turnleafPageButton');
      Object.assign(blockedPageBtn, { direction: 'next' });
      window.dispatchEvent(blockedPageBtn);
      expect(mocks.nextSpy).not.toHaveBeenCalled();
      expect(mocks.previousSpy).not.toHaveBeenCalled();

      if (panel.closeSelector) {
        host.querySelector<HTMLButtonElement>(panel.closeSelector)!.click();
      } else {
        // Close sync confirmation via Stay here button
        const stayButton = [...host.querySelectorAll('button')].find(
          (btn) => btn.textContent?.trim() === 'Stay here',
        )!;
        stayButton.click();
      }
      await flushAll();
    }
  });

  it.each(['ios', 'android'] as const)(
    'renders "Turn pages with volume buttons" in #reader-appearance and calls VolumeButtons.setEnabled on %s',
    async (platform) => {
      mocks.setPlatform(platform, true);
      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: 'book.epub',
          bookId: `book-${platform}`,
          title: 'Volume Test Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      await flushAll();

      host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      await flushAll();
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      await flushAll();

      const appearanceDialog = host.querySelector('#reader-appearance')!;
      expect(appearanceDialog).toBeTruthy();
      expect(appearanceDialog.textContent).toContain('Turn pages with volume buttons');

      const labels = [...appearanceDialog.querySelectorAll('label')];
      const volumeLabel = labels.find((label) =>
        label.textContent?.includes('Turn pages with volume buttons'),
      )!;
      const checkbox = volumeLabel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(checkbox.checked).toBe(false);

      mocks.setVolumeButtonsSpy.mockClear();
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAll();

      // While appearance dialog is still open, volume interception stays paused (false)
      expect(mocks.setVolumeButtonsSpy).toHaveBeenLastCalledWith({ enabled: false });

      // Closing the appearance dialog activates VolumeButtons.setEnabled({ enabled: true })
      host.querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!.click();
      await flushAll();
      expect(mocks.setVolumeButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

      // Dispatching turnleafVolumeButton now turns pages
      mocks.previousSpy.mockClear();
      const volUp = new Event('turnleafVolumeButton');
      Object.assign(volUp, { direction: 'previous' });
      window.dispatchEvent(volUp);
      expect(mocks.previousSpy).toHaveBeenCalledOnce();

      // Enable "Invert hardware page buttons" and verify volume & page buttons swap directions
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      await flushAll();

      const updatedDialog = host.querySelector('#reader-appearance')!;
      expect(updatedDialog.textContent).toContain('Invert hardware page buttons');
      const invertLabel = [...updatedDialog.querySelectorAll('label')].find((label) =>
        label.textContent?.includes('Invert hardware page buttons'),
      )!;
      const invertCheckbox = invertLabel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(invertCheckbox.checked).toBe(false);

      invertCheckbox.checked = true;
      invertCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAll();

      // While appearance dialog is open, hardware PageDown/PageUp scroll stays uninverted
      Object.defineProperty(updatedDialog, 'clientHeight', { value: 300, configurable: true });
      Object.defineProperty(updatedDialog, 'scrollHeight', { value: 1200, configurable: true });
      (updatedDialog as HTMLElement).scrollTop = 0;
      (updatedDialog as HTMLElement).focus();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      const modalPageDown = new Event('turnleafPageButton');
      Object.assign(modalPageDown, { direction: 'next' });
      window.dispatchEvent(modalPageDown);
      expect(mocks.nextSpy).not.toHaveBeenCalled();
      expect(mocks.previousSpy).not.toHaveBeenCalled();
      expect((updatedDialog as HTMLElement).scrollTop).toBe(263);

      const modalPageUp = new Event('turnleafPageButton');
      Object.assign(modalPageUp, { direction: 'previous' });
      window.dispatchEvent(modalPageUp);
      expect((updatedDialog as HTMLElement).scrollTop).toBe(0);

      // Close appearance dialog and verify inverted page turns for both volume and page buttons
      host.querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!.click();
      await flushAll();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      const invertedVolUp = new Event('turnleafVolumeButton');
      Object.assign(invertedVolUp, { direction: 'previous' });
      window.dispatchEvent(invertedVolUp);
      await flushAll();
      expect(mocks.nextSpy).toHaveBeenCalledOnce();
      expect(mocks.previousSpy).not.toHaveBeenCalled();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      const invertedVolDown = new Event('turnleafVolumeButton');
      Object.assign(invertedVolDown, { direction: 'next' });
      window.dispatchEvent(invertedVolDown);
      await flushAll();
      expect(mocks.previousSpy).toHaveBeenCalledOnce();
      expect(mocks.nextSpy).not.toHaveBeenCalled();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      const invertedPageUp = new Event('turnleafPageButton');
      Object.assign(invertedPageUp, { direction: 'previous' });
      window.dispatchEvent(invertedPageUp);
      await flushAll();
      expect(mocks.nextSpy).toHaveBeenCalledOnce();
      expect(mocks.previousSpy).not.toHaveBeenCalled();

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();
      const invertedPageDown = new Event('turnleafPageButton');
      Object.assign(invertedPageDown, { direction: 'next' });
      window.dispatchEvent(invertedPageDown);
      await flushAll();
      expect(mocks.previousSpy).toHaveBeenCalledOnce();
      expect(mocks.nextSpy).not.toHaveBeenCalled();
    },
  );

  it('preserves native/WebView Page Up/Down parity across focused controls, EPUB links, and open dialogs on Android', async () => {
    mocks.setPlatform('android', true);
    const onSyncLatest = vi.fn(async () => ({
      xpath: '/body/div[2]/p[4]',
      percentage: 0.75,
      accept: vi.fn(async () => undefined),
    }));

    mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-android-parity',
        title: 'Android Parity Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await flushAll();

    // Active reading with document.body focused enables native page-button interception
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    const assertPageKeysSuppressedWithWebViewPassThrough = async (target: HTMLElement) => {
      await flushAll();
      // Native MainActivity receives pageButtonsEnabled = false so PageUp/PageDown pass through to WebView
      expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: false });

      mocks.nextSpy.mockClear();
      mocks.previousSpy.mockClear();

      for (const key of ['PageDown', 'PageUp'] as const) {
        const domKey = new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ...(target.ownerDocument !== document ? { view: target.ownerDocument.defaultView } : {}),
        });
        target.dispatchEvent(domKey);
        expect(domKey.defaultPrevented).toBe(false);
      }

      for (const direction of ['next', 'previous'] as const) {
        const nativePageEvent = new Event('turnleafPageButton');
        Object.assign(nativePageEvent, { direction });
        window.dispatchEvent(nativePageEvent);
      }

      expect(mocks.nextSpy).not.toHaveBeenCalled();
      expect(mocks.previousSpy).not.toHaveBeenCalled();
    };

    // 1. Focused toolbar button pauses native interception and blocks both DOM and native PageUp/PageDown
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushAll();
    const contentsButton = host.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsButton.focus();
    await assertPageKeysSuppressedWithWebViewPassThrough(contentsButton);

    // Blurring back to document.body re-enables native page-button interception and parity page turns
    contentsButton.blur();
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    mocks.nextSpy.mockClear();
    const activeDomPageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(activeDomPageDown);
    expect(activeDomPageDown.defaultPrevented).toBe(true);
    await flushAll();
    expect(mocks.nextSpy).toHaveBeenCalledOnce();

    mocks.previousSpy.mockClear();
    const activeNativePageUp = new Event('turnleafPageButton');
    Object.assign(activeNativePageUp, { direction: 'previous' });
    window.dispatchEvent(activeNativePageUp);
    await flushAll();
    expect(mocks.previousSpy).toHaveBeenCalledOnce();

    // 2. Focused link inside EPUB iframe pauses native interception and blocks both DOM and native PageUp/PageDown
    const iframe = host.querySelector('iframe')!;
    const epubLink = iframe.contentDocument!.createElement('a');
    epubLink.href = '#footnote-2';
    epubLink.textContent = 'Footnote 2';
    iframe.contentDocument!.body.append(epubLink);
    epubLink.focus();
    iframe.contentDocument!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await assertPageKeysSuppressedWithWebViewPassThrough(epubLink);

    epubLink.blur();
    epubLink.remove();
    iframe.contentDocument!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    // 3. Focused selection banner button pauses native interception and blocks both DOM and native PageUp/PageDown
    mocks.getSelectionHandler()?.({ cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:5)', text: 'Selected' });
    await flushAll();
    const highlightButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="Selected text"] button',
    )!;
    highlightButton.focus();
    await assertPageKeysSuppressedWithWebViewPassThrough(highlightButton);

    mocks.getSelectionHandler()?.(null);
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    // 4. Open dialogs keep native page buttons enabled for panel scrolling unless a range or
    // multi-line editor holds focus; focusing a range slider pauses native interception so WebView owns it
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await flushAll();
    const fontSizeSlider = host.querySelector<HTMLInputElement>(
      '#reader-appearance input[type="range"]',
    )!;
    fontSizeSlider.focus();
    await assertPageKeysSuppressedWithWebViewPassThrough(fontSizeSlider);
    host.querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!.click();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await flushAll();
    const tocDialog = host.querySelector<HTMLElement>('#reader-contents')!;
    expect(tocDialog).toBeTruthy();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
    host.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    host.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await flushAll();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    const searchBody = host.querySelector<HTMLElement>('#reader-search .dialog-body')!;
    Object.defineProperty(searchBody, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(searchBody, 'scrollHeight', { value: 1200, configurable: true });
    searchBody.scrollTop = 0;
    searchInput.focus();
    await flushAll();
    // Single-line search input keeps native page buttons enabled and scrolls #reader-search
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
    mocks.nextSpy.mockClear();
    const searchPageDown = new Event('turnleafPageButton');
    Object.assign(searchPageDown, { direction: 'next' });
    window.dispatchEvent(searchPageDown);
    expect(mocks.nextSpy).not.toHaveBeenCalled();
    expect(searchBody.scrollTop).toBe(210);
    host.querySelector<HTMLButtonElement>('[aria-label="Close book search"]')!.click();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    host.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await flushAll();
    const closeNotesButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
    closeNotesButton.click();
    await flushAll();
    // closeAnnotations restores focus to the toolbar Notes button, keeping native page keys paused while focused
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: false });
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await flushAll();
    const stayHereButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Stay here',
    )!;
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
    stayHereButton.click();
    await flushAll();
    // closeSyncConfirmation restores focus to the toolbar first button, keeping native page keys paused while focused
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: false });
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('keeps native page buttons active across open reader dialogs and scrolls without turning pages while pausing on range sliders', async () => {
    mocks.setPlatform('android', true);

    mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-android-bridge-race',
        title: 'Android Bridge Race Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushAll();

    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    });

    // Native page buttons stay enabled when opening #reader-appearance so hardware page keys scroll the sheet.
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    const appearanceDialog = host.querySelector<HTMLElement>('#reader-appearance')!;
    expect(appearanceDialog).toBeTruthy();
    Object.defineProperty(appearanceDialog, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(appearanceDialog, 'scrollHeight', { value: 1200, configurable: true });
    appearanceDialog.scrollTop = 0;

    appearanceDialog.focus();
    mocks.nextSpy.mockClear();
    mocks.previousSpy.mockClear();

    const inFlightPageDown = new Event('turnleafPageButton');
    Object.assign(inFlightPageDown, { direction: 'next' });
    window.dispatchEvent(inFlightPageDown);

    expect(mocks.nextSpy).not.toHaveBeenCalled();
    expect(appearanceDialog.scrollTop).toBe(263);

    const inFlightPageUp = new Event('turnleafPageButton');
    Object.assign(inFlightPageUp, { direction: 'previous' });
    window.dispatchEvent(inFlightPageUp);

    expect(mocks.previousSpy).not.toHaveBeenCalled();
    expect(appearanceDialog.scrollTop).toBe(0);

    // Focusing a range slider inside the dialog pauses native page buttons and does not scroll on PageDown.
    await flushAll();
    const fontSizeSlider = appearanceDialog.querySelector<HTMLInputElement>('input[type="range"]')!;
    fontSizeSlider.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: false });
    const sliderPageDown = new Event('turnleafPageButton');
    Object.assign(sliderPageDown, { direction: 'next' });
    window.dispatchEvent(sliderPageDown);
    expect(appearanceDialog.scrollTop).toBe(0);
    expect(mocks.nextSpy).not.toHaveBeenCalled();

    // Close appearance, return focus to body, then open #reader-contents and scroll via hardware PageDown.
    host.querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!.click();
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    });
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });

    const tocDialog = host.querySelector<HTMLElement>('#reader-contents')!;
    const tocScroll = tocDialog.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(tocScroll, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(tocScroll, 'scrollHeight', { value: 1200, configurable: true });
    tocScroll.scrollTop = 0;

    const closeTocButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    )!;
    closeTocButton.focus();

    const tocInFlightPageDown = new Event('turnleafPageButton');
    Object.assign(tocInFlightPageDown, { direction: 'next' });
    window.dispatchEvent(tocInFlightPageDown);

    expect(mocks.nextSpy).not.toHaveBeenCalled();
    expect(tocScroll.scrollTop).toBe(210);
    await flushAll();
    expect(mocks.setPageButtonsSpy).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('flushes final page-turn progress synchronously before reader ownership clears and detaches EPUB iframe key/focus listeners on close', async () => {
    const NativeDownload = await import('../downloads/native-download');
    vi.mocked(NativeDownload.verifyDownloadedEpub).mockResolvedValue({
      relativePath: 'books/book-teardown.epub',
      nativeUri: 'file:///books/book-teardown.epub',
      webViewUrl: 'blob:teardown-epub',
      size: 2048,
    });

    mocks.setPlatform('android', true);
    mocks.setUseRealReaderSession(true);
    dbMocks.server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.0',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    dbMocks.books = [
      {
        id: 'book-teardown-integrated',
        serverId: 'primary',
        seriesId: 1,
        chapterId: 101,
        title: 'Integrated Teardown Book',
        author: 'Ada Lovelace',
        series: 'Systems',
        pages: 100,
        pagesRead: 10,
        downloadPath: 'books/book-teardown.epub',
        downloadStatus: 'available',
        fileSize: 2048,
        lastReadAt: '2026-03-01T00:00:00.000Z',
        remoteAvailable: true,
      },
    ];

    let resolveNext!: () => void;
    mocks.realEpubMocks.nextImpl.mockImplementationOnce(() => {
      mocks.realEpubMocks.activeLocation = {
        start: {
          cfi: 'epubcfi(/6/2!/4/2/9:0)',
          href: 'chapter-1.xhtml',
          index: 0,
          percentage: 0.4,
          displayed: { page: 5, total: 10 },
        },
      } as Location;
      return new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
    });

    const events: string[] = [];
    mocks.saveLocalProgressSpy.mockImplementation(async (_book: unknown, cfi: unknown) => {
      events.push(`saveLocalProgress:${String(cfi)}`);
    });

    const LibraryComponent = (await import('./Library.svelte')).default;
    mounted = mount(LibraryComponent, {
      target: host,
      props: {
        server: {
          ...dbMocks.server,
        },
        apiKey: 'test-api-key',
        theme: 'fennec',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onReaderOpenChange: (open: boolean) => {
          events.push(`readerOpen:${open}`);
        },
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    await flushAll();

    // Open the downloaded book into Reader backed by real ReaderSession.
    const continueButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Continue reading'),
    )!;
    expect(continueButton).toBeTruthy();
    continueButton.click();

    await vi.waitFor(() => {
      expect(host.querySelector('.reader-shell')).not.toBeNull();
      expect(host.querySelector('.reader-viewport iframe')).not.toBeNull();
    });
    await flushAll();

    const iframe = host.querySelector<HTMLIFrameElement>('.reader-viewport iframe')!;
    const iframeDoc = iframe.contentDocument!;
    expect(iframeDoc).toBeTruthy();

    // Reveal controls so Back button is clickable, then turn a page via the EPUB iframe's
    // non-passive keydown listener and immediately close the reader before rendition.next() settles.
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushAll();

    events.length = 0;
    const iframePageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
      view: iframe.contentWindow,
    });
    iframeDoc.dispatchEvent(iframePageDown);
    expect(iframePageDown.defaultPrevented).toBe(true);
    expect(events).toEqual([]);

    const backButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to library"]',
    )!;
    flushSync(() => {
      backButton.click();
    });

    // Final progress flush must happen synchronously before readerOpen:false clears ownership.
    expect(events).toEqual(['saveLocalProgress:epubcfi(/6/2!/4/2/9:0)', 'readerOpen:false']);
    await vi.waitFor(() => {
      expect(dbMocks.preferences.get('readerHistory:book-teardown-integrated')).toContain(
        'epubcfi(/6/2!/4/2/9:0)',
      );
    });

    // #313's iframe keydown and focus listeners must be detached after teardown.
    mocks.setPageButtonsSpy.mockClear();
    const postCloseKey = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
      view: iframe.contentWindow,
    });
    iframeDoc.dispatchEvent(postCloseKey);
    iframeDoc.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    iframeDoc.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(postCloseKey.defaultPrevented).toBe(false);
    expect(mocks.realEpubMocks.nextImpl).toHaveBeenCalledOnce();

    resolveNext();
    await flushAll();
    expect(events).toEqual(['saveLocalProgress:epubcfi(/6/2!/4/2/9:0)', 'readerOpen:false']);
  });

  it('scrolls #reader-image-viewer-caption on turnleafPageButton hardware events when an illustration is open without turning pages', async () => {
    mocks.setPlatform('android', true);

    mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-image-viewer-page-btn',
        title: 'Illustration Hardware Scroll Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAll();

    // Trigger ReaderSession illustration callback to open ReaderImageViewer
    const onIllustration = mocks.getIllustrationHandler();
    expect(onIllustration).toBeTypeOf('function');
    onIllustration!(
      {
        src: 'blob:hardware-scroll-illustration',
        alt: 'Cross-section diagram',
        caption: Array.from(
          { length: 18 },
          (_, idx) =>
            `Caption line ${idx + 1}: Detailed plate commentary for hardware page buttons.`,
        ).join(' '),
        naturalWidth: 1800,
        naturalHeight: 1400,
        revokeOnClose: false,
      },
      null,
    );
    await flushAll();

    const viewer = host.querySelector<HTMLElement>('#reader-image-viewer')!;
    expect(viewer).not.toBeNull();
    const stage = viewer.querySelector<HTMLElement>('.viewer-stage')!;
    const caption = viewer.querySelector<HTMLElement>('#reader-image-viewer-caption')!;
    expect(caption).not.toBeNull();

    // Simulate zoomed stage (overflow: hidden with larger scrollHeight) and overflowing caption
    Object.defineProperty(stage, 'clientHeight', { value: 420, configurable: true });
    Object.defineProperty(stage, 'scrollHeight', { value: 1400, configurable: true });
    Object.defineProperty(caption, 'clientHeight', { value: 120, configurable: true });
    Object.defineProperty(caption, 'scrollHeight', { value: 520, configurable: true });
    caption.scrollTop = 0;
    stage.focus();

    mocks.nextSpy.mockClear();
    mocks.previousSpy.mockClear();

    const hwNext = new Event('turnleafPageButton');
    Object.assign(hwNext, { direction: 'next' });
    window.dispatchEvent(hwNext);

    expect(mocks.nextSpy).not.toHaveBeenCalled();
    expect(caption.scrollTop).toBe(105);

    const hwPrev = new Event('turnleafPageButton');
    Object.assign(hwPrev, { direction: 'previous' });
    window.dispatchEvent(hwPrev);

    expect(mocks.previousSpy).not.toHaveBeenCalled();
    expect(caption.scrollTop).toBe(0);
  });
});
