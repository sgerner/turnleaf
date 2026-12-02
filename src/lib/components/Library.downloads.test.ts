// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  reconcileBooks,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

interface MockDownloadCall {
  bookId: string;
  onProgress: ((percent: number) => void) | undefined;
  signal: AbortSignal | undefined;
  runId: string | undefined;
  onIrreversibleCommit: (() => void) | undefined;
  resolve: (value: {
    relativePath: string;
    nativeUri: string;
    webViewUrl: string;
    size: number;
  }) => void;
  reject: (reason?: unknown) => void;
}

const {
  networkListeners,
  backListeners,
  netState,
  exitAppMock,
  downloadCalls,
  deleteDownloadedEpubMock,
  verifyDownloadedEpubMock,
  MockEpubTransferError,
} = vi.hoisted(() => {
  class HoistedEpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
      readonly transportDenied = false,
    ) {
      super('The EPUB transfer failed.');
    }
  }
  return {
    networkListeners: new Set<(status: { connected: boolean; connectionType: string }) => void>(),
    backListeners: new Set<() => void>(),
    netState: { connected: true },
    exitAppMock: vi.fn(async () => {}),
    downloadCalls: [] as MockDownloadCall[],
    deleteDownloadedEpubMock: vi.fn(async (_path: string) => {}),
    verifyDownloadedEpubMock: vi.fn(async (path: string) => ({
      relativePath: path,
      nativeUri: `file://${path}`,
      webViewUrl: `blob:${path}`,
      size: 2048,
    })),
    MockEpubTransferError: HoistedEpubTransferError,
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: netState.connected,
      connectionType: netState.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') networkListeners.add(listener);
        return {
          remove: async () => {
            networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: () => void) => {
      if (event === 'backButton') backListeners.add(listener);
      return {
        remove: async () => {
          backListeners.delete(listener);
        },
      };
    }),
    exitApp: () => exitAppMock(),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: MockEpubTransferError,
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: (path: string) => deleteDownloadedEpubMock(path),
  downloadEpub: vi.fn(
    (
      _downloadUrl: string,
      _apiKey: string,
      bookId: string,
      onProgress?: (percent: number) => void,
      _serverOrigin?: string,
      options?: {
        signal?: AbortSignal;
        runId?: string;
        onIrreversibleCommit?: () => void;
      },
    ) =>
      new Promise<{
        relativePath: string;
        nativeUri: string;
        webViewUrl: string;
        size: number;
      }>((resolve, reject) => {
        downloadCalls.push({
          bookId,
          onProgress,
          signal: options?.signal,
          runId: options?.runId,
          onIrreversibleCommit: options?.onIrreversibleCommit,
          resolve,
          reject,
        });
      }),
  ),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
}));

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(anchor: Comment, props: { title: string }) {
    const el = document.createElement('div');
    el.setAttribute('data-testid', 'mounted-reader');
    el.textContent = props.title;
    anchor.parentNode?.insertBefore(el, anchor);
    return {};
  },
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
  kavitaVersion: '0.8.9',
  lastConnectedAt: '2026-04-12T00:00:00.000Z',
};

function makeBook(overrides: Partial<BookRecord> = {}): BookRecord {
  const chapterId = overrides.chapterId ?? 101;
  return {
    id: `server-1:${chapterId}:${chapterId}`,
    serverId: 'server-1',
    libraryId: 1,
    seriesId: chapterId,
    volumeId: chapterId,
    chapterId,
    title: `Book ${chapterId}`,
    series: `Series ${chapterId}`,
    author: 'Ada Lovelace',
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-04-12T00:00:00.000Z',
    lastReadAt: null,
    downloadStatus: 'none',
    downloadPath: null,
    fileSize: null,
    ...overrides,
  };
}

import { KavitaClient } from '../kavita/client';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { createBackButtonStack } from '../native/back-button';
import Library from './Library.svelte';

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flushSync();
}

describe('Library abortable downloads, card cancel, sticky tray, and modal guards', () => {
  let target: HTMLDivElement;
  let component: Record<string, unknown> | null = null;
  let onServerChange = vi.fn();

  beforeEach(async () => {
    vi.restoreAllMocks();
    clearDiagnostics();
    networkListeners.clear();
    backListeners.clear();
    downloadCalls.length = 0;
    deleteDownloadedEpubMock.mockReset().mockResolvedValue(undefined);
    verifyDownloadedEpubMock.mockReset().mockImplementation(async (path: string) => ({
      relativePath: path,
      nativeUri: `file://${path}`,
      webViewUrl: `blob:${path}`,
      size: 2048,
    }));
    exitAppMock.mockReset().mockResolvedValue(undefined);
    netState.connected = true;
    onServerChange = vi.fn();
    vi.stubGlobal('localStorage', new MemoryStorage());
    Element.prototype.animate ??= () => {
      let canceled = false;
      const animation = {
        currentTime: 0,
        playState: 'finished',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel: () => {
          canceled = true;
        },
      };
      queueMicrotask(() => {
        if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      });
      return animation as unknown as Animation;
    };
    vi.spyOn(KavitaClient.prototype, 'getBookSeries').mockResolvedValue([
      {
        id: 101,
        libraryId: 1,
        name: 'Alpha Book',
        format: 3,
        pages: 200,
        pagesRead: 0,
        created: '2026-04-12T00:00:00.000Z',
        latestReadDate: '',
      },
      {
        id: 102,
        libraryId: 1,
        name: 'Saved Book',
        format: 3,
        pages: 200,
        pagesRead: 50,
        created: '2026-04-12T00:00:00.000Z',
        latestReadDate: '2026-04-12T01:00:00.000Z',
      },
    ]);
    vi.spyOn(KavitaClient.prototype, 'getSeriesDetail').mockImplementation(async (seriesId) => ({
      volumes: [
        {
          id: seriesId,
          chapters: [
            {
              id: seriesId,
              volumeId: seriesId,
              title: seriesId === 101 ? 'Alpha Book' : 'Saved Book',
              titleName: seriesId === 101 ? 'Alpha Book' : 'Saved Book',
              pages: 200,
              pagesRead: seriesId === 102 ? 50 : 0,
              summary: '',
              writers: [{ name: 'Ada Lovelace' }],
              files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 4096 }],
            },
          ],
        },
      ],
      specials: [],
      chapters: [],
      storylineChapters: [],
    }));
    vi.spyOn(KavitaClient.prototype, 'saveProgress').mockResolvedValue(undefined);
    vi.spyOn(KavitaClient.prototype, 'getProgress').mockResolvedValue({
      volumeId: 101,
      chapterId: 101,
      pageNum: 0,
      seriesId: 101,
      libraryId: 1,
      bookScrollId: null,
    });
    vi.spyOn(KavitaClient.prototype, 'getCover').mockRejectedValue(new Error('no cover'));

    await saveServer(server);
    await reconcileBooks(server.id, [
      makeBook({ chapterId: 101, title: 'Alpha Book' }),
      makeBook({
        chapterId: 102,
        title: 'Saved Book',
        pagesRead: 50,
        lastReadAt: '2026-04-12T01:00:00.000Z',
        downloadStatus: 'available',
        downloadPath: 'books/server-1-102-102.epub',
        fileSize: 4096,
      }),
    ]);

    target = document.createElement('div');
    target.className = 'app-stage';
    document.body.append(target);
  });

  afterEach(() => {
    if (component) unmount(component);
    component = null;
    target.remove();
    vi.unstubAllGlobals();
  });

  async function mountLibrary(): Promise<void> {
    const backStack = createBackButtonStack({
      exitApp: () => {
        void exitAppMock();
      },
    });
    backListeners.add(() => {
      backStack.dispatch();
    });
    component = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'api-key',
        theme: 'fennec',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange,
        onServerDeleted: vi.fn(),
        registerBackHandler: backStack.register,
      },
    });
    await flushAsync();
  }

  it('keeps grid and list cards enabled during active downloads, shows percent text, and cancels on second activation, tray Cancel, or Back without dropping focus to document.body', async () => {
    await mountLibrary();

    const alphaCard = target.querySelector<HTMLElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    ) as HTMLButtonElement;
    alphaCard.focus();
    alphaCard.click();
    flushSync();

    expect(downloadCalls).toHaveLength(1);
    expect(alphaCard.disabled).toBe(false);
    expect(document.activeElement).toBe(alphaCard);
    expect(alphaCard.getAttribute('aria-label')).toContain('Cancel download for Alpha Book');

    downloadCalls[0]!.onProgress?.(42);
    flushSync();

    const cardBadge = target.querySelector<HTMLElement>(
      '[data-book-id="server-1:101:101"] [role="progressbar"]',
    );
    expect(cardBadge?.textContent).toContain('42%');
    const tray = target.querySelector<HTMLElement>('[data-download-tray]');
    expect(tray?.textContent).toContain('Downloading Alpha Book');
    expect(tray?.textContent).toContain('42%');

    // Second click on active card cancels immediately and keeps focus on the card
    alphaCard.click();
    flushSync();
    expect(downloadCalls[0]!.signal?.aborted).toBe(true);
    expect(target.querySelector('[data-download-tray]')).toBeNull();
    expect(document.activeElement).toBe(alphaCard);
    expect(alphaCard.getAttribute('aria-label')).toContain('Open Alpha Book');

    // Switch to List view, start download again, and cancel via sticky tray button
    const listButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    listButton.click();
    flushSync();

    const listAlphaCard = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    listAlphaCard.focus();
    listAlphaCard.click();
    flushSync();

    expect(downloadCalls).toHaveLength(2);
    expect(listAlphaCard.disabled).toBe(false);
    expect(document.activeElement).toBe(listAlphaCard);
    downloadCalls[1]!.onProgress?.(67);
    flushSync();
    expect(target.querySelector('[data-book-id="server-1:101:101"]')?.textContent).toContain('67%');

    const trayCancel = target.querySelector<HTMLButtonElement>('[data-download-tray-action]')!;
    trayCancel.focus();
    trayCancel.click();
    flushSync();
    expect(downloadCalls[1]!.signal?.aborted).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // Start third download and cancel via unoccluded Android Back without exiting app
    listAlphaCard.click();
    flushSync();
    expect(downloadCalls).toHaveLength(3);
    for (const listener of backListeners) listener();
    flushSync();
    expect(downloadCalls[2]!.signal?.aborted).toBe(true);
    expect(exitAppMock).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('aborts active downloads immediately on network loss and separates secondary notices from download/retry feedback', async () => {
    await mountLibrary();

    const alphaCard = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    alphaCard.click();
    flushSync();
    expect(downloadCalls).toHaveLength(1);

    // Mark another book as read during active transfer -> general message updates without hiding download tray
    const savedActions = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:102:102"] [data-book-actions]',
    )!;
    savedActions.click();
    await flushAsync(2);
    const markReadBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Mark as read'),
    )!;
    markReadBtn.click();
    await flushAsync(2);
    const confirmMarkReadBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Mark as read')!;
    confirmMarkReadBtn.click();
    await flushAsync();

    expect(target.textContent).toContain('Saved Book marked as read.');
    expect(target.querySelector('[data-download-tray]')?.textContent).toContain(
      'Downloading Alpha Book',
    );

    // Network drops mid-transfer -> session aborts immediately and retry notice stays in tray
    netState.connected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    await flushAsync();

    expect(downloadCalls[0]!.signal?.aborted).toBe(true);
    const tray = target.querySelector<HTMLElement>('[data-download-tray]');
    expect(tray).not.toBeNull();
    expect(tray!.getAttribute('role')).toBe('alert');
    expect(tray!.textContent).toContain(
      'Turnleaf could not connect to Kavita to download this book.',
    );
    const retryBtn = tray!.querySelector<HTMLButtonElement>('[data-download-tray-action]')!;
    expect(retryBtn.textContent?.trim()).toBe('Retry download');
    expect(retryBtn.disabled).toBe(true);

    const diagnostics = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(diagnostics).toContain('detail=download-connection');

    // Clear cover cache while retry alert is active -> tray retry alert remains intact
    const settingsBtn = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!;
    settingsBtn.click();
    await flushAsync(2);
    const clearCacheBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Clear cover cache'),
    )!;
    clearCacheBtn.click();
    await flushAsync();
    expect(target.textContent).toContain('Cover cache cleared.');
    expect(target.querySelector('[data-download-tray]')?.textContent).toContain(
      'Turnleaf could not connect to Kavita to download this book.',
    );
  });

  it('blocks undownloaded open, download, Continue reading, and Sync furthest read while offline and announces unavailable offline', async () => {
    netState.connected = false;
    await mountLibrary();

    const alphaOpen = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    expect(alphaOpen.disabled).toBe(true);
    expect(alphaOpen.getAttribute('aria-label')).toContain('unavailable offline');

    // Book actions for undownloaded book remains focusable while open is disabled, and disables network actions
    const alphaActions = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-actions]',
    )!;
    alphaActions.focus();
    alphaOpen.click();
    await flushAsync(2);
    expect(downloadCalls).toHaveLength(0);
    expect(document.activeElement).toBe(alphaActions);

    expect(alphaActions.getAttribute('aria-label')).toContain('unavailable offline');
    alphaActions.click();
    await flushAsync(2);

    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    const downloadAndOpenBtn = Array.from(dialog.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Download and open'),
    )!;
    const downloadOfflineBtn = Array.from(dialog.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Download for offline'),
    )!;
    const syncFurthestBtn = Array.from(dialog.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Sync furthest read'),
    )!;
    expect(downloadAndOpenBtn.disabled).toBe(true);
    expect(downloadOfflineBtn.disabled).toBe(true);
    expect(syncFurthestBtn.disabled).toBe(true);

    target.querySelector<HTMLButtonElement>('[aria-label="Close book actions"]')!.click();
    await flushAsync(2);

    // Continue reading whose local file went missing while offline clears stale path, restores focus, and starts no transfer
    verifyDownloadedEpubMock.mockResolvedValueOnce(null as never);
    const continueBtn = target.querySelector<HTMLButtonElement>('[data-continue-reading]')!;
    continueBtn.focus();
    continueBtn.click();
    await flushAsync();

    expect(downloadCalls).toHaveLength(0);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('allows deleting another downloaded book during an active transfer and aborts active transfers on Change server address', async () => {
    await mountLibrary();

    const alphaOpen = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    alphaOpen.click();
    flushSync();
    expect(downloadCalls).toHaveLength(1);

    // Delete Saved Book (102) while Alpha Book (101) is still downloading
    target
      .querySelector<HTMLButtonElement>('[data-book-id="server-1:102:102"] [data-book-actions]')!
      .click();
    await flushAsync(2);
    const removeBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Remove download'),
    )!;
    removeBtn.click();
    await flushAsync();

    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith('books/server-1-102-102.epub');
    expect(downloadCalls[0]!.signal?.aborted).toBe(false);
    const booksAfterDelete = await getBooks(server.id);
    expect(booksAfterDelete.find((b) => b.chapterId === 102)?.downloadPath).toBeNull();

    // Open Settings and click Change server address -> aborts active transfer before leaving
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushAsync(2);
    const changeAddressBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Change server address'),
    )!;
    expect(changeAddressBtn.disabled).toBe(false);
    changeAddressBtn.click();
    flushSync();

    expect(downloadCalls[0]!.signal?.aborted).toBe(true);
    await flushAsync(2);
    expect(target.querySelector('#settings-server-url')).not.toBeNull();
  });

  it('saves downloads finishing under Settings (z-50) or Book actions (z-40) without mounting Reader, and routes Back to Settings first', async () => {
    await mountLibrary();

    const alphaOpen = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    alphaOpen.click();
    flushSync();
    expect(downloadCalls).toHaveLength(1);

    // Open Settings (z-50) while Alpha Book download is in flight
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushAsync(2);
    expect(target.querySelector('#library-settings-title')).not.toBeNull();

    // Finish download while Settings is open -> saves book offline without mounting Reader behind Settings
    downloadCalls[0]!.resolve({
      relativePath: 'books/server-1-101-101.epub',
      nativeUri: 'file://books/server-1-101-101.epub',
      webViewUrl: 'blob:books/server-1-101-101.epub',
      size: 8192,
    });
    await flushAsync();

    expect(target.querySelector('[data-testid="mounted-reader"]')).toBeNull();
    expect(target.querySelector('#library-settings-title')).not.toBeNull();
    const saved = await getBooks(server.id);
    expect(saved.find((b) => b.chapterId === 101)?.downloadPath).toBe(
      'books/server-1-101-101.epub',
    );

    // Pressing Android Back closes Settings (z-50) first instead of exiting
    for (const listener of backListeners) listener();
    await flushAsync(2);
    expect(target.querySelector('#library-settings-title')).toBeNull();
    expect(exitAppMock).not.toHaveBeenCalled();
  });

  it('honors onIrreversibleCommit in beginEpubDownloadSession so post-commit server-edit cleanup unlinks the published file cleanly', async () => {
    await mountLibrary();

    const alphaOpen = target.querySelector<HTMLButtonElement>(
      '[data-book-id="server-1:101:101"] [data-book-open]',
    )!;
    alphaOpen.click();
    flushSync();
    expect(downloadCalls).toHaveLength(1);

    // Cross the irreversible native commit point right before Change server address cancels at the UI layer.
    downloadCalls[0]!.onIrreversibleCommit?.();
    expect(downloadCalls[0]!.signal?.aborted).toBe(false);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushAsync(2);
    const changeAddressBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Change server address'),
    )!;
    changeAddressBtn.click();
    flushSync();

    // Signal was not aborted after irreversible commit, so downloadEpub resolves normally and Library cleans up the server-edit file.
    expect(downloadCalls[0]!.signal?.aborted).toBe(false);
    downloadCalls[0]!.resolve({
      relativePath: 'books/server-1-101-101.epub',
      nativeUri: 'file://books/server-1-101-101.epub',
      webViewUrl: 'blob:books/server-1-101-101.epub',
      size: 8192,
    });
    await flushAsync(4);

    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith('books/server-1-101-101.epub');
    const saved = await getBooks(server.id);
    expect(saved.find((b) => b.chapterId === 101)?.downloadPath).toBeNull();
  });
});
