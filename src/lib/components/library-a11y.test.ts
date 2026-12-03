// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CapacitorCoreModule from '@capacitor/core';
import type * as DatabaseModule from '../database/database';
import type { BookRecord, ServerConfig, StoredReadingState } from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as KavitaClientModule from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import type * as CredentialsModule from '../native/credentials';
import type * as ReleasesModule from '../github/releases';
import type * as ThemesModule from '../themes/themes';

const mocks = vi.hoisted(() => ({
  platform: 'web' as 'web' | 'ios' | 'android',
  backListener: null as (() => void) | null,
  books: [] as BookRecord[],
  connected: false,
  preferences: new Map<string, string>(),
  localReadingState: null as StoredReadingState | null,
  remoteProgress: null as KavitaProgress | null,
  getProgressImpl: null as ((chapterId: number) => Promise<KavitaProgress | null>) | null,
  verifyEpubImpl: null as
    (() => Promise<{ relativePath: string; size: number; webViewUrl: string } | null>) | null,
  releaseBanner: null as {
    version: string;
    title: string;
    releaseUrl: string;
    downloadUrl: string | null;
  } | null,
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => false,
      getPlatform: () => mocks.platform,
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: mocks.connected,
      connectionType: mocks.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (eventName: string, callback: () => void) => {
      if (eventName === 'backButton') mocks.backListener = callback;
      return {
        remove: async () => {
          if (eventName === 'backButton' && mocks.backListener === callback) {
            mocks.backListener = null;
          }
        },
      };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getServer: vi.fn(async (): Promise<ServerConfig> => ({
      id: 'srv-1',
      displayName: 'Local Kavita',
      baseUrl: 'https://kavita.example',
      credentialRef: 'cred-1',
      kavitaVersion: '0.8.0',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    })),
    getBooks: vi.fn(async () => mocks.books),
    getBookById: vi.fn(async (id: string) => mocks.books.find((book) => book.id === id) ?? null),
    getPreferences: vi.fn(async () => new Map(mocks.preferences)),
    setPreference: vi.fn(async (key: string, value: string) => {
      mocks.preferences.set(key, value);
    }),
    setPreferences: vi.fn(async (entries: ReadonlyMap<string, string>) => {
      for (const [key, value] of entries) {
        mocks.preferences.set(key, value);
      }
    }),
    removePreference: vi.fn(async (key: string) => {
      mocks.preferences.delete(key);
    }),
    getSyncStatus: vi.fn(async () => ({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    })),
    getReadingState: vi.fn(async () => mocks.localReadingState),
    acceptRemoteProgress: vi.fn(async () => true),
    isBookDownloadOutdated: vi.fn(() => false),
    markDownloaded: vi.fn(async () => {}),
    markBookCompleted: vi.fn(async () => {}),
    removeDownload: vi.fn(async () => {}),
    removeDownloads: vi.fn(async () => {}),
    removeServer: vi.fn(async () => {}),
    reconcileBooks: vi.fn(async () => {}),
    saveLocalProgress: vi.fn(async () => {}),
    saveRemoteProgress: vi.fn(async () => true),
    saveServer: vi.fn(async () => {}),
    resetLocalDatabase: vi.fn(async () => {}),
  };
});

vi.mock('../native/credentials', async (importOriginal) => {
  const actual = await importOriginal<typeof CredentialsModule>();
  return {
    ...actual,
    prepare: vi.fn(async () => {}),
    getApiKey: vi.fn(async () => 'test-api-key'),
    saveApiKey: vi.fn(async () => {}),
    removeApiKey: vi.fn(async () => {}),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: vi.fn(async () => mocks.releaseBanner),
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError: class EpubTransferError extends Error {},
    bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    cacheCover: vi.fn(async () => ''),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    deleteDownloadedEpubs: vi.fn(async (paths: readonly string[]) => ({
      removedPaths: [...new Set(paths)],
      failedPaths: [],
    })),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/srv-1-1-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(async () => {
      if (mocks.verifyEpubImpl) return mocks.verifyEpubImpl();
      return {
        relativePath: 'books/srv-1-1-1.epub',
        size: 1024,
        webViewUrl: 'blob:test-book',
      };
    }),
  };
});

vi.mock('../kavita/client', async (importOriginal) => {
  const actual = await importOriginal<typeof KavitaClientModule>();
  return {
    ...actual,
    KavitaClient: class {
      coverUrl(seriesId: number): string {
        return `https://kavita.example/cover/${seriesId}`;
      }
      coverUrls(target: unknown): string[] {
        return [`https://kavita.example/cover/${encodeURIComponent(String(target))}`];
      }
      async getCover(): Promise<Blob> {
        return new Blob();
      }
      async getBookSeries(): Promise<never[]> {
        return [];
      }
      async getProgress(chapterId: number): Promise<KavitaProgress | null> {
        if (mocks.getProgressImpl) return mocks.getProgressImpl(chapterId);
        return mocks.remoteProgress;
      }
    },
  };
});

import AppShell from '../../App.svelte';
import Library from './Library.svelte';

if (typeof Element !== 'undefined' && !Element.prototype.animate) {
  Element.prototype.animate = () => {
    const animation = {
      onfinish: null as (() => void) | null,
      cancel() {},
      finished: Promise.resolve(),
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  };
}

function makeBooks(count: number): BookRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const padded = String(index + 1).padStart(4, '0');
    return {
      id: `book-${padded}`,
      serverId: 'srv-1',
      libraryId: 1,
      seriesId: index + 1,
      volumeId: index + 1,
      chapterId: index + 1,
      title: `Catalog Book ${padded}`,
      author: index % 2 === 0 ? 'Ursula Le Guin' : 'Octavia Butler',
      series: `Series ${String(Math.floor(index / 5) + 1).padStart(3, '0')}`,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 200,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: index === 0 ? '/books/book-0001.epub' : null,
      downloadStatus: index === 0 ? 'downloaded' : 'none',
      fileSize: index === 0 ? 1024 : null,
      remoteAvailable: true,
    };
  });
}

const defaultServer: ServerConfig = {
  id: 'srv-1',
  displayName: 'Local Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

function mountLibrary(target: HTMLElement): Record<string, unknown> {
  return mount(Library, {
    target,
    props: {
      server: defaultServer,
      apiKey: 'test-api-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: vi.fn(),
      onServerChange: vi.fn(),
      onServerDeleted: vi.fn(),
    },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
    await tick();
  }
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  await tick();
}

describe('Library virtualized focus, feed semantics, sticky banner, and modal isolation', () => {
  let mountedComponent: Record<string, unknown> | null = null;

  beforeEach(() => {
    document.body.innerHTML = '';
    mocks.platform = 'web';
    mocks.backListener = null;
    mocks.connected = true;
    mocks.books = makeBooks(500);
    mocks.preferences = new Map([['syncFurthest', 'false']]);
    mocks.localReadingState = null;
    mocks.remoteProgress = null;
    mocks.releaseBanner = null;
  });

  afterEach(async () => {
    if (mountedComponent) {
      await unmount(mountedComponent);
      mountedComponent = null;
    }
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('traverses 100% of a 500-book catalog via focusin without Tab keydown events while keeping card count bounded and preserving button identity', async () => {
    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientHeight', { value: 800, configurable: true });
    document.body.append(stage);

    mountedComponent = mountLibrary(stage);
    await settle();

    const feed = stage.querySelector<HTMLElement>('#library-results');
    expect(feed).not.toBeNull();
    expect(feed?.getAttribute('role')).toBe('feed');
    expect(feed?.getAttribute('aria-busy')).toBe('false');

    Object.defineProperty(feed!, 'clientWidth', { value: 500, configurable: true });
    flushSync(() => {
      window.dispatchEvent(new Event('resize'));
    });
    await settle();

    const visitedIndices: number[] = [];
    for (let index = 0; index < 500; index += 1) {
      const card = feed!.querySelector<HTMLElement>(`article[data-book-index="${index}"]`);
      expect(card).not.toBeNull();
      expect(card!.getAttribute('aria-posinset')).toBe(String(index + 1));
      expect(card!.getAttribute('aria-setsize')).toBe('500');
      const titleId = card!.getAttribute('aria-labelledby');
      expect(titleId).toBeTruthy();
      expect(document.getElementById(titleId!)?.textContent?.trim()).toBe(
        `Catalog Book ${String(index + 1).padStart(4, '0')}`,
      );

      const openButton = card!.querySelector<HTMLButtonElement>('[data-book-open]')!;
      const actionsButton = card!.querySelector<HTMLButtonElement>('[data-book-actions]')!;

      openButton.focus();
      expect(openButton.isConnected).toBe(true);
      expect(document.activeElement).toBe(openButton);

      actionsButton.focus();
      expect(actionsButton.isConnected).toBe(true);
      expect(document.activeElement).toBe(actionsButton);

      const mountedCards = feed!.querySelectorAll('article');
      expect(mountedCards.length).toBeGreaterThanOrEqual(4);
      expect(mountedCards.length).toBeLessThanOrEqual(21);

      visitedIndices.push(index);
    }

    expect(visitedIndices).toHaveLength(500);
    expect(visitedIndices[0]).toBe(0);
    expect(visitedIndices[499]).toBe(499);

    // Reverse focus traversal without Tab keydown also reaches the beginning cleanly.
    for (let index = 499; index >= 490; index -= 1) {
      const card = feed!.querySelector<HTMLElement>(`article[data-book-index="${index}"]`);
      expect(card).not.toBeNull();
      const openButton = card!.querySelector<HTMLButtonElement>('[data-book-open]')!;
      openButton.focus();
      expect(document.activeElement).toBe(openButton);
    }
  }, 15_000);

  it('maintains 1-based aria-posinset and aria-setsize across grid, list, and filtered states and supports page-jump shortcuts', async () => {
    mocks.books = makeBooks(40);
    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientHeight', { value: 800, configurable: true });
    document.body.append(stage);

    mountedComponent = mountLibrary(stage);
    await settle();

    const feed = stage.querySelector<HTMLElement>('#library-results')!;
    const firstOpen = feed.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-open]',
    )!;
    firstOpen.focus();

    // PageDown jumps forward a viewport page of rows.
    firstOpen.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    await settle();
    const afterPageDownIndex = Number(
      document.activeElement?.closest<HTMLElement>('[data-book-index]')?.dataset.bookIndex,
    );
    expect(afterPageDownIndex).toBeGreaterThan(0);

    // End jumps to the final book.
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
    );
    await settle();
    expect(
      document.activeElement?.closest<HTMLElement>('[data-book-index]')?.dataset.bookIndex,
    ).toBe('39');

    // Home jumps back to the first book.
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
    );
    await settle();
    expect(
      document.activeElement?.closest<HTMLElement>('[data-book-index]')?.dataset.bookIndex,
    ).toBe('0');

    // Switch to List view and verify aria-posinset / aria-setsize.
    const listToggle = Array.from(stage.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    listToggle.click();
    await settle();

    const listArticles = Array.from(feed.querySelectorAll<HTMLElement>('article'));
    expect(listArticles.length).toBeGreaterThan(0);
    for (const article of listArticles) {
      const idx = Number(article.dataset.bookIndex);
      expect(article.getAttribute('aria-posinset')).toBe(String(idx + 1));
      expect(article.getAttribute('aria-setsize')).toBe('40');
    }

    // Filter to Octavia Butler (20 books) and verify aria-setsize / aria-posinset update.
    const searchInput = stage.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'Octavia';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const filteredArticles = Array.from(feed.querySelectorAll<HTMLElement>('article'));
    expect(filteredArticles.length).toBeGreaterThan(0);
    expect(filteredArticles[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(filteredArticles[0]?.getAttribute('aria-setsize')).toBe('20');

    // With hideCompleted enabled by default, marking the first filtered book as read focuses the adjacent card.
    const firstFilteredActions = stage.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-actions]',
    )!;
    firstFilteredActions.focus();
    firstFilteredActions.click();
    await settle();
    stage
      .querySelector<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button:nth-of-type(4)',
      )
      ?.focus();
    Array.from(
      stage.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    )
      .find((btn) => btn.textContent?.includes('Mark as read'))!
      .click();
    await settle();
    const markReadAlert = stage.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const bookActionsModal = stage.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    expect(markReadAlert.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(bookActionsModal.parentElement?.inert).toBe(true);
    expect(bookActionsModal.parentElement?.getAttribute('aria-hidden')).toBe('true');
    Array.from(markReadAlert.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Mark as read')!
      .click();
    await settle();
    expect(document.activeElement).toBe(
      stage.querySelector<HTMLButtonElement>('article[data-book-index="0"] [data-book-open]'),
    );
    expect(document.activeElement?.getAttribute('aria-label')).toContain('Catalog Book 0004');

    // Narrow to a single unread book and mark it as read to verify empty-state recovery focus.
    searchInput.value = 'Catalog Book 0004';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const loneActions = stage.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-actions]',
    )!;
    loneActions.focus();
    loneActions.click();
    await settle();
    Array.from(
      stage.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    )
      .find((btn) => btn.textContent?.includes('Mark as read'))!
      .click();
    await settle();
    Array.from(stage.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Mark as read')!
      .click();
    await settle();

    expect(document.activeElement?.tagName).toBe('BUTTON');
    expect(document.activeElement?.textContent).toContain('Clear');
  });

  it('distinguishes non-overlapping flex sibling releaseBanner from overlapping banner offset and isolates background siblings across Library dialogs', async () => {
    mocks.platform = 'android';
    mocks.connected = true;
    mocks.books = makeBooks(30);
    mocks.releaseBanner = {
      version: '0.4.0',
      title: 'Accessibility release',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.4.0',
      downloadUrl: 'https://github.com/sgerner/turnleaf/releases/download/v0.4.0/turnleaf.apk',
    };
    mocks.localReadingState = {
      cfi: 'epubcfi(/6/2!/4/2:0)',
      xpath: '/body/p[1]',
      percentage: 0.25,
      localUpdatedAt: '2026-02-01T00:00:00.000Z',
      syncedLocalUpdatedAt: null,
      serverUpdatedAt: null,
      pendingSync: true,
      syncRevision: 1,
    };
    mocks.remoteProgress = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 120,
      bookScrollId: '/body/p[9]',
      lastModifiedUtc: '2026-02-02T00:00:00.000Z',
    };

    const host = document.createElement('div');
    document.body.append(host);
    mountedComponent = mount(AppShell, { target: host });
    await settle();

    const stage = host.querySelector<HTMLElement>('.app-stage')!;
    const banner = host.querySelector<HTMLElement>('[data-release-banner]')!;
    expect(banner).not.toBeNull();
    expect(stage.contains(banner)).toBe(false);

    const feed = stage.querySelector<HTMLElement>('#library-results')!;
    const listTop = 320;
    let stageTop = 112;
    Object.defineProperty(stage, 'clientHeight', { value: 700, configurable: true });
    stage.dataset.stickyBannerHeight = '112';
    vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, stageTop, 800, 700),
    );
    vi.spyOn(banner, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 112));
    vi.spyOn(feed, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, stageTop + listTop - stage.scrollTop, 800, 6000),
    );
    window.dispatchEvent(new Event('resize'));
    await settle();

    // Non-overlapping flex sibling (banner 0..112, stage 112..812): row 0 at scrollTop 260 is at y=172 (uncovered), so scrollTop stays 260.
    stage.scrollTop = 260;
    const row0Open = feed.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-open]',
    )!;
    row0Open.focus();
    await settle();
    expect(stage.scrollTop).toBe(260);

    // Overlapping banner (banner 0..112 over stage 0..700): focusing row 0 subtracts 112px overlap (320 - 112 = 208).
    stageTop = 0;
    window.dispatchEvent(new Event('resize'));
    await settle();
    row0Open.blur();
    row0Open.focus();
    await settle();
    expect(stage.scrollTop).toBe(208);

    const libraryMain = stage.querySelector<HTMLElement>('main')!;

    // 1. Settings DialogShell: isolates both releaseBanner (inert={stageOverlayActive} + modal isolation) and libraryMain; restores both cleanly on close.
    const settingsOpener = stage.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!;
    settingsOpener.focus();
    settingsOpener.click();
    await settle();

    expect(banner.inert).toBe(true);
    expect(banner.hasAttribute('inert')).toBe(true);
    expect(banner.getAttribute('aria-hidden')).toBe('true');
    expect(libraryMain.inert).toBe(true);
    expect(libraryMain.hasAttribute('inert')).toBe(true);
    expect(libraryMain.getAttribute('aria-hidden')).toBe('true');

    const viewDiagnosticsBtn = Array.from(
      stage.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((btn) => btn.textContent?.includes('View diagnostics'))!;
    viewDiagnosticsBtn.click();
    await settle();
    const diagnosticsTextarea = stage.querySelector<HTMLTextAreaElement>(
      '[role="dialog"] textarea[readonly]',
    )!;
    expect(diagnosticsTextarea).not.toBeNull();
    diagnosticsTextarea.focus();
    expect(document.activeElement).toBe(diagnosticsTextarea);

    stage.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await settle();
    expect(banner.inert).toBe(false);
    expect(banner.hasAttribute('inert')).toBe(false);
    expect(banner.hasAttribute('aria-hidden')).toBe(false);
    expect(libraryMain.inert).toBe(false);
    expect(libraryMain.hasAttribute('inert')).toBe(false);
    expect(libraryMain.hasAttribute('aria-hidden')).toBe(false);
    expect(document.activeElement).toBe(settingsOpener);

    // 2. Book actions dialog: open and close via Escape and Android Back.
    const actionsOpener = feed.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-actions]',
    )!;
    actionsOpener.focus();
    actionsOpener.click();
    await settle();

    expect(banner.hasAttribute('inert')).toBe(true);
    expect(libraryMain.hasAttribute('inert')).toBe(true);
    const actionsDialog = stage.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    actionsDialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(banner.hasAttribute('inert')).toBe(false);
    expect(libraryMain.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(actionsOpener);

    // Reopen Book actions and close via backdrop click.
    actionsOpener.click();
    await settle();
    const actionsBackdrop = stage.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!.parentElement!;
    actionsBackdrop.click();
    await settle();
    expect(document.activeElement).toBe(actionsOpener);

    // 3. Conflict dialog: triggered when opening book-0001 with divergent local & remote progress; close via Android Back.
    const openBookBtn = feed.querySelector<HTMLButtonElement>(
      'article[data-book-index="0"] [data-book-open]',
    )!;
    openBookBtn.focus();
    openBookBtn.click();
    await settle();

    const conflictDialog = stage.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="sync-conflict-title"]',
    );
    expect(conflictDialog).not.toBeNull();
    expect(banner.hasAttribute('inert')).toBe(true);
    expect(libraryMain.hasAttribute('inert')).toBe(true);

    mocks.backListener?.();
    await settle();
    expect(banner.hasAttribute('inert')).toBe(false);
    expect(libraryMain.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(openBookBtn);

    // 4. Transition from Book actions -> Open book -> Sync conflict -> Cancel restores focus to Book actions trigger.
    actionsOpener.focus();
    actionsOpener.click();
    await settle();
    const menuOpenBookBtn = Array.from(
      stage.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    ).find((btn) => btn.textContent?.includes('Open book'))!;
    menuOpenBookBtn.focus();
    menuOpenBookBtn.click();
    await settle();

    const conflictFromMenu = stage.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="sync-conflict-title"]',
    );
    expect(conflictFromMenu).not.toBeNull();
    expect(banner.hasAttribute('inert')).toBe(true);
    expect(libraryMain.hasAttribute('inert')).toBe(true);

    const cancelConflictBtn = Array.from(
      conflictFromMenu!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelConflictBtn.click();
    await settle();

    expect(banner.hasAttribute('inert')).toBe(false);
    expect(libraryMain.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(actionsOpener);
  });

  it('preserves newer user focus across delayed Actions opens and handles changed or removed conflict openers', async () => {
    mocks.books = makeBooks(3).map((book, idx) =>
      idx < 2
        ? {
            ...book,
            downloadPath: `/books/${book.id}.epub`,
            downloadStatus: 'downloaded' as const,
            fileSize: 1024,
          }
        : book,
    );
    mocks.connected = true;
    mocks.localReadingState = {
      cfi: 'epubcfi(/6/4!/4/2:0)',
      xpath: '/body/div[1]/p[2]',
      percentage: 0.25,
      localUpdatedAt: '2026-01-02T00:00:00.000Z',
      syncedLocalUpdatedAt: null,
      serverUpdatedAt: null,
      pendingSync: true,
      syncRevision: 1,
    };
    const conflictRemote: KavitaProgress = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 150,
      bookScrollId: '/body/div[1]/p[99]',
      lastModifiedUtc: '2026-01-03T00:00:00.000Z',
    };
    mocks.remoteProgress = conflictRemote;

    const createDeferredProgress = () => {
      let resolve!: (value: KavitaProgress | null) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<KavitaProgress | null>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    document.body.append(stage);
    mountedComponent = mount(AppShell, { target: stage });
    await settle();

    const searchInput = stage.querySelector<HTMLInputElement>('#library-search')!;
    const getCardActions = (index: number) =>
      stage.querySelector<HTMLButtonElement>(
        `article[data-book-index="${index}"] [data-book-actions]`,
      )!;
    const getCardOpen = (index: number) =>
      stage.querySelector<HTMLButtonElement>(
        `article[data-book-index="${index}"] [data-book-open]`,
      )!;
    const clickMenuAction = (label: string) => {
      const btn = Array.from(
        stage.querySelectorAll<HTMLButtonElement>(
          '[role="dialog"][aria-labelledby="book-actions-title"] button',
        ),
      ).find((candidate) => candidate.textContent?.includes(label))!;
      btn.focus();
      btn.click();
    };
    const cancelConflict = () => {
      const dialog = stage.querySelector<HTMLElement>(
        '[role="dialog"][aria-labelledby="sync-conflict-title"]',
      );
      expect(dialog).not.toBeNull();
      const cancelBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find(
        (candidate) => candidate.textContent?.trim() === 'Cancel',
      )!;
      cancelBtn.click();
    };

    try {
      // 1. Failed delayed Actions open after user moves focus does NOT restore the old opener or leak it into a subsequent conflict dialog.
      let rejectVerify!: (reason?: unknown) => void;
      mocks.verifyEpubImpl = () =>
        new Promise((_resolve, reject) => {
          rejectVerify = reject;
        });

      const book1Actions = getCardActions(0);
      book1Actions.focus();
      book1Actions.click();
      await settle();
      clickMenuAction('Open book');
      await settle();
      expect(document.activeElement).toBe(book1Actions);

      searchInput.focus();
      expect(document.activeElement).toBe(searchInput);

      rejectVerify(new Error('corrupt archive'));
      mocks.verifyEpubImpl = null;
      await settle();
      expect(document.activeElement).toBe(searchInput);

      // Subsequent conflict opened from Book 2 captures Book 2's opener, not Book 1's old Actions opener.
      mocks.remoteProgress = {
        ...conflictRemote,
        seriesId: 2,
        volumeId: 2,
        chapterId: 2,
      };
      let pending = createDeferredProgress();
      mocks.getProgressImpl = null;
      const book2Open = getCardOpen(1);
      book2Open.focus();
      book2Open.click();
      await settle();
      cancelConflict();
      await settle();
      expect(document.activeElement).toBe(book2Open);

      mocks.remoteProgress = conflictRemote;

      // 2. Delayed Actions-to-conflict with changed opener preserves the user's newer focus on Cancel.
      pending = createDeferredProgress();
      mocks.getProgressImpl = () => pending.promise;

      book1Actions.focus();
      book1Actions.click();
      await settle();
      clickMenuAction('Open book');
      await settle();

      searchInput.focus();
      expect(document.activeElement).toBe(searchInput);

      pending.resolve(conflictRemote);
      await settle();
      cancelConflict();
      await settle();
      expect(document.activeElement).toBe(searchInput);

      // 3. Delayed Actions-to-conflict where user filters out Book 1 (removing the original opener while searchInput has newer focus) preserves searchInput.
      pending = createDeferredProgress();
      mocks.getProgressImpl = () => pending.promise;

      const actionsBeforeFilter = getCardActions(0);
      actionsBeforeFilter.focus();
      actionsBeforeFilter.click();
      await settle();
      clickMenuAction('Open book');
      await settle();

      searchInput.focus();
      searchInput.value = 'Catalog Book 0002';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      expect(actionsBeforeFilter.isConnected).toBe(false);
      expect(document.activeElement).toBe(searchInput);

      pending.resolve(conflictRemote);
      await settle();
      cancelConflict();
      await settle();
      expect(document.activeElement).toBe(searchInput);

      // Reset search filter.
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();

      // 4. Delayed Actions-to-conflict where the original opener is removed without user moving focus falls back cleanly to #library-results instead of a detached node or body.
      pending = createDeferredProgress();
      mocks.getProgressImpl = () => pending.promise;

      const removableActions = getCardActions(0);
      removableActions.focus();
      removableActions.click();
      await settle();
      clickMenuAction('Open book');
      await settle();
      expect(document.activeElement).toBe(removableActions);

      removableActions.remove();
      expect(removableActions.isConnected).toBe(false);

      pending.resolve(conflictRemote);
      await settle();
      cancelConflict();
      await settle();

      const resultsRegion = stage.querySelector<HTMLElement>('#library-results')!;
      expect(resultsRegion.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      mocks.getProgressImpl = null;
      mocks.verifyEpubImpl = null;
    }
  });
});
