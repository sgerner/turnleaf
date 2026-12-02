// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as ThemesModule from '../themes/themes';
import type { BookRecord, ServerConfig } from '../database/database';

const {
  verifyDownloadedEpubMock,
  downloadEpubMock,
  deleteDownloadedEpubMock,
  openSessionMock,
  destroySessionMock,
  getBooksSpy,
  getBookByIdSpy,
  markDownloadedSpy,
  removeDownloadSpy,
} = vi.hoisted(() => ({
  verifyDownloadedEpubMock: vi.fn(),
  downloadEpubMock: vi.fn(),
  deleteDownloadedEpubMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  getBooksSpy: vi.fn(),
  getBookByIdSpy: vi.fn(),
  markDownloadedSpy: vi.fn(),
  removeDownloadSpy: vi.fn(),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: false, connectionType: 'wifi' })),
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
  isServerBookDownloadPath: (path: string, serverId: string) =>
    path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: (...args: unknown[]) => deleteDownloadedEpubMock(...args),
  downloadEpub: (...args: unknown[]) => downloadEpubMock(...args),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: (...args: unknown[]) => verifyDownloadedEpubMock(...args),
}));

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

vi.mock('../reader/session', () => ({
  resolveReaderKeyboardAction: vi.fn(() => null),
  ReaderSession: class MockReaderSession {
    open = openSessionMock;
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    updateHighlights = vi.fn();
    destroy = destroySessionMock;
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  getBooksSpy.mockImplementation(actual.getBooks);
  getBookByIdSpy.mockImplementation(actual.getBookById);
  markDownloadedSpy.mockImplementation(actual.markDownloaded);
  removeDownloadSpy.mockImplementation(actual.removeDownload);
  return {
    ...actual,
    getBooks: (...args: Parameters<typeof actual.getBooks>) => getBooksSpy(...args),
    getBookById: (...args: Parameters<typeof actual.getBookById>) => getBookByIdSpy(...args),
    markDownloaded: (...args: Parameters<typeof actual.markDownloaded>) =>
      markDownloadedSpy(...args),
    removeDownload: (...args: Parameters<typeof actual.removeDownload>) =>
      removeDownloadSpy(...args),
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

const bookAlpha: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Ancillary Justice',
  author: 'Ann Leckie',
  series: 'Imperial Radch',
  descriptionHtml: '<p>Alpha</p>',
  format: 'epub',
  pages: 100,
  pagesRead: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: 'books/alpha.epub',
  downloadStatus: 'available',
  fileSize: 2048,
};

const bookBeta: BookRecord = {
  id: 'server-1:2:20',
  serverId: server.id,
  libraryId: 1,
  seriesId: 2,
  volumeId: 2,
  chapterId: 20,
  title: 'Binti',
  author: 'Nnedi Okorafor',
  series: 'Binti',
  descriptionHtml: '<p>Beta</p>',
  format: 'epub',
  pages: 90,
  pagesRead: 10,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: '2026-09-02T00:00:00.000Z',
  downloadPath: 'books/beta.epub',
  downloadStatus: 'available',
  fileSize: 1536,
};

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    flushSync();
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  flushSync();
  expect(await check()).toBe(true);
}

async function mountLibrary() {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
  document.body.appendChild(target);
  containers.push(target);
  let backHandler: (() => boolean) | null = null;
  const instance = mount(Library, {
    target,
    props: {
      server,
      apiKey: 'initial-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: vi.fn(),
      onServerDeleted: vi.fn(),
      onServerChange: vi.fn(),
      registerBackHandler: (handler) => {
        backHandler = handler;
        return () => {
          if (backHandler === handler) backHandler = null;
        };
      },
    },
  });
  mountedInstances.push(instance);
  return {
    target,
    instance,
    triggerHardwareBack: () => {
      expect(backHandler).not.toBeNull();
      return backHandler!();
    },
  };
}

beforeEach(async () => {
  const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: true,
  });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
  Element.prototype.animate = () => {
    let canceled = false;
    const animation = {
      currentTime: 0,
      playState: 'finished',
      effect: null,
      onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
      cancel: () => {
        canceled = true;
      },
      finish: () => {
        if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      },
      finished: Promise.resolve(),
    };
    queueMicrotask(() => {
      if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
    });
    return animation as unknown as Animation;
  };

  vi.clearAllMocks();
  getBooksSpy.mockImplementation(actualDb.getBooks);
  getBookByIdSpy.mockImplementation(actualDb.getBookById);
  markDownloadedSpy.mockImplementation(actualDb.markDownloaded);
  removeDownloadSpy.mockImplementation(actualDb.removeDownload);
  downloadEpubMock.mockResolvedValue({ relativePath: 'books/alpha.epub', size: 4096 });
  deleteDownloadedEpubMock.mockResolvedValue(undefined);
  verifyDownloadedEpubMock.mockImplementation(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  }));
  openSessionMock.mockResolvedValue(undefined);
  destroySessionMock.mockResolvedValue(undefined);

  await actualDb.saveServer(server);
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.restoreAllMocks();
});

describe('Library single-book getBookById recovery paths', () => {
  it('refreshes only the missing book with getBookById instead of reloading all books during open recovery', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    await actualDb.reconcileBooks(server.id, [bookAlpha, bookBeta]);

    const { target } = await mountLibrary();
    await waitForCondition(
      () => target.querySelectorAll<HTMLButtonElement>('[data-book-open]').length === 2,
    );

    // Clear initial mount getBooks call so we measure only recovery queries
    getBooksSpy.mockClear();
    getBookByIdSpy.mockClear();

    // First verifyDownloadedEpub returns null (missing local file); second succeeds after re-download
    verifyDownloadedEpubMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ relativePath: 'books/alpha.epub', webViewUrl: 'blob:alpha' });

    const alphaOpenButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ).find((button) => button.getAttribute('aria-label')?.includes(bookAlpha.title));
    expect(alphaOpenButton).toBeDefined();
    alphaOpenButton!.click();

    await waitForCondition(() => openSessionMock.mock.calls.length === 1);

    expect(removeDownloadSpy).toHaveBeenCalledWith(bookAlpha.id);
    expect(getBookByIdSpy).toHaveBeenCalledTimes(1);
    expect(getBookByIdSpy).toHaveBeenCalledWith(bookAlpha.id, { includeDescription: false });
    expect(getBooksSpy).not.toHaveBeenCalled();
    expect(downloadEpubMock).toHaveBeenCalledTimes(1);
  });

  it('recovers a persisted download via getBookById without calling getBooks or deleting the EPUB', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    await actualDb.reconcileBooks(server.id, [
      { ...bookAlpha, downloadPath: null, downloadStatus: 'none', fileSize: null },
      bookBeta,
    ]);

    const { target } = await mountLibrary();
    await waitForCondition(
      () => target.querySelectorAll<HTMLButtonElement>('[data-book-open]').length === 2,
    );

    getBooksSpy.mockClear();
    getBookByIdSpy.mockClear();

    // Simulate markDownloaded persisting the row before throwing a post-commit bridge error
    markDownloadedSpy.mockImplementationOnce(async (id: string, path: string, size: number) => {
      await actualDb.markDownloaded(id, path, size);
      throw new Error('Bridge callback lost after commit');
    });

    const alphaOpenButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ).find((button) => button.getAttribute('aria-label')?.includes(bookAlpha.title));
    expect(alphaOpenButton).toBeDefined();
    alphaOpenButton!.click();

    await waitForCondition(() => openSessionMock.mock.calls.length === 1);

    expect(getBookByIdSpy).toHaveBeenCalledTimes(1);
    expect(getBookByIdSpy).toHaveBeenCalledWith(bookAlpha.id, { includeDescription: false });
    expect(getBooksSpy).not.toHaveBeenCalled();
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();
  });

  it('cleans up an unpersisted file or flags unconfirmed status via getBookById without calling getBooks', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    await actualDb.reconcileBooks(server.id, [
      { ...bookAlpha, downloadPath: null, downloadStatus: 'none', fileSize: null },
      bookBeta,
    ]);

    const { target } = await mountLibrary();
    await waitForCondition(
      () => target.querySelectorAll<HTMLButtonElement>('[data-book-open]').length === 2,
    );

    getBooksSpy.mockClear();
    getBookByIdSpy.mockClear();

    // Case 1: markDownloaded fails without persisting -> getBookById returns unmarked row -> orphan file deleted
    markDownloadedSpy.mockRejectedValueOnce(new Error('SQLITE_FULL'));

    const getAlphaButton = () =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('[data-book-open]')).find((button) =>
        button.getAttribute('aria-label')?.includes(bookAlpha.title),
      )!;

    getAlphaButton().click();
    await waitForCondition(
      () =>
        deleteDownloadedEpubMock.mock.calls.length === 1 &&
        !getAlphaButton().disabled &&
        Boolean(target.textContent?.includes('Turnleaf could not save the book on this device.')),
    );

    expect(getBookByIdSpy).toHaveBeenCalledTimes(1);
    expect(getBookByIdSpy).toHaveBeenCalledWith(bookAlpha.id, { includeDescription: false });
    expect(getBooksSpy).not.toHaveBeenCalled();
    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith('books/alpha.epub');
    expect(target.textContent).toContain(bookBeta.title);

    // Case 2: markDownloaded fails AND getBookById rejects -> status unconfirmed, file preserved
    getBookByIdSpy.mockClear();
    deleteDownloadedEpubMock.mockClear();
    markDownloadedSpy.mockRejectedValueOnce(new Error('SQLITE_IOERR'));
    getBookByIdSpy.mockRejectedValueOnce(new Error('SQLITE_BUSY'));

    getAlphaButton().click();
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'The download finished, but its saved status could not be checked. Refresh before retrying.',
        ),
      ),
    );

    expect(getBookByIdSpy).toHaveBeenCalledTimes(1);
    expect(getBookByIdSpy).toHaveBeenCalledWith(bookAlpha.id, { includeDescription: false });
    expect(getBooksSpy).not.toHaveBeenCalled();
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();
  });

  it('moves focus off body during async Retry download disabled state and restores focus across disabled openers, Escape, and hardware Back', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    await actualDb.reconcileBooks(server.id, [
      { ...bookAlpha, downloadPath: null, downloadStatus: 'none', fileSize: null },
      bookBeta,
    ]);

    const { target, triggerHardwareBack } = await mountLibrary();
    await waitForCondition(
      () => target.querySelectorAll<HTMLButtonElement>('[data-book-open]').length === 2,
    );

    // 1. Trigger a failed leftover cleanup so the recovery alert with Retry cleanup mounts.
    downloadEpubMock.mockResolvedValueOnce({ relativePath: 'books/alpha.epub', size: 4096 });
    markDownloadedSpy.mockRejectedValueOnce(new Error('Database busy'));
    deleteDownloadedEpubMock.mockRejectedValueOnce(new Error('File busy'));
    const getAlphaOpen = () =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('[data-book-open]')).find((button) =>
        button.getAttribute('aria-label')?.includes(bookAlpha.title),
      )!;
    getAlphaOpen().click();

    await waitForCondition(() =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('button')).some((btn) =>
        btn.textContent?.includes('Retry cleanup'),
      ),
    );
    const retryCleanupBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Retry cleanup'),
    )!;
    retryCleanupBtn.focus();
    expect(document.activeElement).toBe(retryCleanupBtn);

    // Hold the async retry cleanup in flight: retryCleanupBtn stays mounted and becomes disabled,
    // and focus must immediately move to #library-results instead of lingering on document.body!
    let resolveCleanup!: () => void;
    deleteDownloadedEpubMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    );
    retryCleanupBtn.click();
    await waitForCondition(() => retryCleanupBtn.disabled === true);
    const libraryResults = target.querySelector<HTMLElement>('section#library-results')!;
    expect(document.activeElement).toBe(libraryResults);
    expect(document.activeElement).not.toBe(document.body);

    resolveCleanup();
    await waitForCondition(
      () =>
        !Array.from(target.querySelectorAll('button')).some((btn) =>
          btn.textContent?.includes('Retry cleanup'),
        ),
    );
    expect(document.activeElement).not.toBe(document.body);

    // 2. Hardware Back from inside #library-filter-panel restores focus to the filter toggle button.
    const filterToggle = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    filterToggle.click();
    flushSync();
    const sortSelect = target.querySelector<HTMLSelectElement>('#library-filter-panel select')!;
    sortSelect.focus();
    expect(document.activeElement).toBe(sortSelect);

    triggerHardwareBack();
    flushSync();
    await waitForCondition(() => target.querySelector('#library-filter-panel') === null);
    expect(document.activeElement).toBe(filterToggle);

    // 3. Open Settings, disable its opener while Settings is open, and dismiss via hardware Back -> #library-search fallback.
    const settingsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    settingsBtn.focus();
    settingsBtn.click();
    flushSync();
    await waitForCondition(() => target.querySelector('[role="dialog"]') !== null);

    settingsBtn.disabled = true;
    triggerHardwareBack();
    flushSync();
    await waitForCondition(() => target.querySelector('[role="dialog"]') === null);
    expect(document.activeElement).toBe(target.querySelector('#library-search'));
    settingsBtn.disabled = false;
  });
});
