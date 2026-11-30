// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  getPreferences,
  getServer,
  reconcileBooks,
  resetLocalDatabase,
  saveServer,
  setPreferences,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

let networkConnected = true;
const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: networkConnected,
      connectionType: networkConnected ? 'wifi' : 'none',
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
    addListener: vi.fn(async () => ({
      remove: async () => {},
    })),
    exitApp: vi.fn(async () => {}),
  },
}));

const {
  clearCoverCacheMock,
  clearDownloadedBooksMock,
  deleteDownloadedEpubMock,
  downloadEpubMock,
  listDownloadedEpubFilesMock,
  openSessionMock,
  removeApiKeyMock,
  saveApiKeyMock,
  updateHighlightsMock,
  verifyDownloadedEpubMock,
} = vi.hoisted(() => ({
  clearCoverCacheMock: vi.fn(async () => {}),
  clearDownloadedBooksMock: vi.fn(async () => {}),
  deleteDownloadedEpubMock: vi.fn(async (_path: string) => {}),
  downloadEpubMock: vi.fn(),
  listDownloadedEpubFilesMock: vi.fn(async (): Promise<string[]> => []),
  openSessionMock: vi.fn(async () => {}),
  removeApiKeyMock: vi.fn(async (_ref: string) => {}),
  saveApiKeyMock: vi.fn(async (_ref: string, _key: string) => {}),
  updateHighlightsMock: vi.fn(),
  verifyDownloadedEpubMock: vi.fn(),
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: clearCoverCacheMock,
  clearDownloadedBooks: clearDownloadedBooksMock,
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: deleteDownloadedEpubMock,
  downloadEpub: downloadEpubMock,
  listDownloadedEpubFiles: listDownloadedEpubFilesMock,
  verifyDownloadedEpub: verifyDownloadedEpubMock,
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: saveApiKeyMock,
  removeApiKey: removeApiKeyMock,
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = openSessionMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = updateHighlightsMock;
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

const primaryServer: ServerConfig = {
  id: 'primary',
  displayName: 'Primary Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'kavita-api-key',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const validBytes = 2 * 1_048_576; // 2.0 MB

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await check()).toBe(true);
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function mountLibrary(
  server: ServerConfig = primaryServer,
  options: {
    onServerDeleted?: () => void;
  } = {},
) {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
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
      onServerDeleted: options.onServerDeleted ?? vi.fn(),
      onChangeServerAddress: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === text || button.getAttribute('aria-label') === text,
  );
}

beforeEach(() => {
  networkConnected = true;
  networkListeners.clear();
  vi.clearAllMocks();
  listDownloadedEpubFilesMock.mockResolvedValue([]);
  verifyDownloadedEpubMock.mockImplementation(async (relativePath: string) => ({
    relativePath,
    nativeUri: `file://${relativePath}`,
    webViewUrl: `capacitor://localhost/_capacitor_file_/${relativePath}`,
    size: validBytes,
  }));
  clearDownloadedBooksMock.mockResolvedValue(undefined);
  deleteDownloadedEpubMock.mockResolvedValue(undefined);
  downloadEpubMock.mockResolvedValue({
    relativePath: 'books/primary-1-10.epub',
    nativeUri: 'file://books/primary-1-10.epub',
    webViewUrl: 'capacitor://localhost/_capacitor_file_/books/primary-1-10.epub',
    size: validBytes,
  });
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
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Post-reset offline EPUB verification, orphan cleanup, and server deletion', () => {
  it('re-links valid size-matched .epub files after resetLocalDatabase, prunes orphan and size-mismatched files, shows storage totals, and opens offline without network transfers', async () => {
    await saveServer(primaryServer);
    await resetLocalDatabase();
    await expect(getServer()).resolves.toBeNull();

    // Reconnect to the same Kavita catalog while books/*.epub still exist on disk
    await saveServer(primaryServer);

    listDownloadedEpubFilesMock.mockResolvedValue([
      'books/primary-1-10.epub', // valid & matches remote 2.0 MB
      'books/primary-1-11.epub', // size mismatch (local 1024 vs remote 4096)
      'books/primary-99-999.epub', // orphan unreferenced file
    ]);
    verifyDownloadedEpubMock.mockImplementation(async (relativePath: string) => {
      if (relativePath === 'books/primary-1-10.epub') {
        return {
          relativePath,
          nativeUri: `file://${relativePath}`,
          webViewUrl: `capacitor://localhost/_capacitor_file_/${relativePath}`,
          size: validBytes,
        };
      }
      if (relativePath === 'books/primary-1-11.epub') {
        return {
          relativePath,
          nativeUri: `file://${relativePath}`,
          webViewUrl: `capacitor://localhost/_capacitor_file_/${relativePath}`,
          size: 1024,
        };
      }
      return null;
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Earthsea',
            format: 3,
            pages: 220,
            pagesRead: 0,
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'A Wizard of Earthsea',
                  titleName: 'A Wizard of Earthsea',
                  pages: 220,
                  pagesRead: 0,
                  format: 3,
                  writers: [{ name: 'Ursula K. Le Guin' }],
                  files: [{ id: 100, format: 3, extension: '.epub', bytes: validBytes }],
                },
                {
                  id: 11,
                  volumeId: 1,
                  title: 'The Tombs of Atuan',
                  titleName: 'The Tombs of Atuan',
                  pages: 180,
                  pagesRead: 0,
                  format: 3,
                  writers: [{ name: 'Ursula K. Le Guin' }],
                  files: [{ id: 101, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();

    await waitForCondition(async () => {
      const saved = await getBooks(primaryServer.id);
      const restored = saved.find((book) => book.id === 'primary:1:10');
      return restored?.downloadPath === 'books/primary-1-10.epub';
    });

    expect(deleteDownloadedEpubMock.mock.calls.map(([path]) => path).sort()).toEqual([
      'books/primary-1-11.epub',
      'books/primary-99-999.epub',
    ]);

    const savedBooks = await getBooks(primaryServer.id);
    expect(savedBooks.find((book) => book.id === 'primary:1:10')).toMatchObject({
      downloadPath: 'books/primary-1-10.epub',
      downloadStatus: 'available',
      fileSize: validBytes,
    });
    expect(savedBooks.find((book) => book.id === 'primary:1:11')).toMatchObject({
      downloadPath: null,
      downloadStatus: 'none',
    });

    // Verify Downloaded storage in Settings reflects only the 2.0 MB restored book
    const settingsButton = findButton(target, 'Open settings');
    expect(settingsButton).toBeDefined();
    settingsButton!.click();
    flushSync();

    await waitForCondition(
      () => document.body.textContent?.includes('Downloaded storage') === true,
    );
    expect(document.body.textContent).toContain('2.0 MB');

    const closeButton = findButton(document.body, 'Close');
    closeButton?.click();
    flushSync();

    // Go offline and verify the restored book opens directly without network transfers
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    fetchSpy.mockClear();
    downloadEpubMock.mockClear();

    const openButtons = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')];
    const wizardCardOpen = openButtons.find((btn) =>
      btn.closest('article')?.textContent?.includes('A Wizard of Earthsea'),
    );
    expect(wizardCardOpen).toBeDefined();
    wizardCardOpen!.click();

    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips orphan .epub deletion during partial or failed catalog refreshes and preserves retained offline books', async () => {
    const retainedOfflineBook: BookRecord = {
      id: 'primary:5:50',
      serverId: primaryServer.id,
      libraryId: 1,
      seriesId: 5,
      volumeId: 5,
      chapterId: 50,
      title: 'Removed From Kavita',
      author: 'Octavia E. Butler',
      series: null,
      descriptionHtml: null,
      format: 'epub',
      pages: 200,
      pagesRead: 30,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: 'books/primary-5-50.epub',
      downloadStatus: 'available',
      fileSize: validBytes,
    };
    await saveServer(primaryServer);
    await reconcileBooks(primaryServer.id, [retainedOfflineBook]);

    listDownloadedEpubFilesMock.mockResolvedValue([
      'books/primary-5-50.epub',
      'books/primary-88-888.epub',
    ]);

    // 1. Partial refresh (volume detail omits chapters / triggers incomplete snapshot)
    let mode: 'partial' | 'error' | 'complete' = 'partial';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (mode === 'error') {
        return new Response('Gateway Timeout', { status: 504 });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Earthsea',
            format: 3,
            pages: 220,
            pagesRead: 0,
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        if (mode === 'partial') {
          // Null volumes alongside an array collection marks detail.incomplete = true
          return jsonResponse({ chapters: [], volumes: null });
        }
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'A Wizard of Earthsea',
                  titleName: 'A Wizard of Earthsea',
                  pages: 220,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 100, format: 3, extension: '.epub', bytes: validBytes }],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita returned some incomplete details')),
    );
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();

    // 2. Failed refresh
    mode = 'error';
    findButton(target, 'Refresh library')?.click();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Showing your saved library')),
    );
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();

    // 3. Complete refresh prunes truly unreferenced orphan while keeping retained offline book
    mode = 'complete';
    findButton(target, 'Refresh library')?.click();
    await waitForCondition(() => deleteDownloadedEpubMock.mock.calls.length === 1);
    expect(deleteDownloadedEpubMock).toHaveBeenCalledExactlyOnceWith('books/primary-88-888.epub');

    const saved = await getBooks(primaryServer.id);
    expect(saved.find((book) => book.id === 'primary:5:50')).toMatchObject({
      downloadPath: 'books/primary-5-50.epub',
      remoteAvailable: false,
    });
  });

  it('preserves already-tracked outdated and lineage-remapped downloads during post-snapshot EPUB verification', async () => {
    const priorRemappedBook: BookRecord = {
      id: 'primary:42:100',
      serverId: primaryServer.id,
      libraryId: 1,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      descriptionHtml: null,
      format: 'epub',
      pages: 200,
      pagesRead: 25,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: '2026-09-02T00:00:00.000Z',
      downloadPath: 'books/primary-42-100.epub',
      downloadStatus: 'available',
      fileSize: 153_600,
      remoteFileSize: 153_600,
      downloadedBytes: 153_600,
      downloadedPages: 200,
      chapterKey: 'isbn:9780441478125',
    };
    const priorInPlaceBook: BookRecord = {
      id: 'primary:43:200',
      serverId: primaryServer.id,
      libraryId: 1,
      seriesId: 43,
      volumeId: 430,
      chapterId: 200,
      title: 'The Dispossessed',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      descriptionHtml: null,
      format: 'epub',
      pages: 300,
      pagesRead: 10,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: '2026-09-02T00:00:00.000Z',
      downloadPath: 'books/primary-43-200.epub',
      downloadStatus: 'available',
      fileSize: 180_000,
      remoteFileSize: 180_000,
      downloadedBytes: 180_000,
      downloadedPages: 300,
    };
    await saveServer(primaryServer);
    await reconcileBooks(primaryServer.id, [priorRemappedBook, priorInPlaceBook]);

    listDownloadedEpubFilesMock.mockResolvedValue([
      'books/primary-42-100.epub',
      'books/primary-43-200.epub',
    ]);
    verifyDownloadedEpubMock.mockImplementation(async (relativePath: string) => ({
      relativePath,
      nativeUri: `file://${relativePath}`,
      webViewUrl: `capacitor://localhost/_capacitor_file_/${relativePath}`,
      size: relativePath === 'books/primary-42-100.epub' ? 153_600 : 180_000,
    }));

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          { id: 42, libraryId: 1, name: 'Hainish Cycle', format: 3, pages: 220, pagesRead: 0 },
          { id: 43, libraryId: 1, name: 'Hainish Cycle II', format: 3, pages: 320, pagesRead: 0 },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 42) {
          return jsonResponse({
            volumes: [
              {
                id: 420,
                chapters: [
                  {
                    id: 101,
                    volumeId: 420,
                    title: 'The Left Hand of Darkness',
                    titleName: 'The Left Hand of Darkness',
                    pages: 220,
                    pagesRead: 0,
                    format: 3,
                    isbn: '978-0-441-47812-5',
                    writers: [{ name: 'Ursula K. Le Guin' }],
                    files: [{ id: 1001, format: 3, extension: '.epub', bytes: 220_000 }],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({
          volumes: [
            {
              id: 430,
              chapters: [
                {
                  id: 200,
                  volumeId: 430,
                  title: 'The Dispossessed',
                  titleName: 'The Dispossessed',
                  pages: 320,
                  pagesRead: 10,
                  format: 3,
                  writers: [{ name: 'Ursula K. Le Guin' }],
                  files: [{ id: 2001, format: 3, extension: '.epub', bytes: 260_000 }],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    await mountLibrary();

    await waitForCondition(async () => {
      const saved = await getBooks(primaryServer.id);
      return saved.some((book) => book.id === 'primary:42:101');
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();
    const saved = await getBooks(primaryServer.id);
    expect(saved.find((book) => book.id === 'primary:42:101')).toMatchObject({
      downloadPath: 'books/primary-42-100.epub',
      downloadStatus: 'available',
      downloadedBytes: 153_600,
      remoteFileSize: 220_000,
      downloadOutdated: true,
    });
    expect(saved.find((book) => book.id === 'primary:43:200')).toMatchObject({
      downloadPath: 'books/primary-43-200.epub',
      downloadStatus: 'available',
      downloadedBytes: 180_000,
      remoteFileSize: 260_000,
      downloadOutdated: true,
    });
  });

  it('disables Delete server during an active download, surfaces an error banner if books directory deletion fails, and purges server-scoped state when idle', async () => {
    const remoteBook: BookRecord = {
      id: 'primary:1:10',
      serverId: primaryServer.id,
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      title: 'A Wizard of Earthsea',
      author: 'Ursula K. Le Guin',
      series: 'Earthsea',
      descriptionHtml: null,
      format: 'epub',
      pages: 220,
      pagesRead: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: validBytes,
    };
    await saveServer(primaryServer);
    await reconcileBooks(primaryServer.id, [remoteBook]);
    await setPreferences(
      new Map([
        ['libraryAuthor', 'Ursula K. Le Guin'],
        ['librarySeries', 'Earthsea'],
        [
          'readerBookmarks:primary:1:10',
          '[{"cfi":"epubcfi(/6/2)","label":"Chapter 1","createdAt":"2026-09-01T00:00:00.000Z"}]',
        ],
        [
          'readerAnnotations:primary:1:10',
          '[{"id":"ann-1","cfi":"epubcfi(/6/2)","text":"Quote","note":"Prior note","color":"amber","createdAt":"2026-09-01T00:00:00.000Z","updatedAt":"2026-09-01T00:00:00.000Z"}]',
        ],
        [
          'readerHistory:primary:1:10',
          '[{"cfi":"epubcfi(/6/4)","xpath":null,"percentage":0.5,"chapterTitle":"Ch 2"}]',
        ],
        ['uiTheme', 'vintage'],
        ['uiMode', 'dark'],
        ['appearance', '{"fontSize":120}'],
        ['syncFurthest', 'true'],
        ['librarySort', 'title'],
        ['libraryView', 'list'],
        ['locale', 'en'],
        ['libraryDownloadedOnly', 'false'],
        ['libraryHideCompleted', 'true'],
      ]),
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          { id: 1, libraryId: 1, name: 'Earthsea', format: 3, pages: 220, pagesRead: 0 },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'A Wizard of Earthsea',
                  titleName: 'A Wizard of Earthsea',
                  pages: 220,
                  pagesRead: 0,
                  format: 3,
                  writers: [{ name: 'Ursula K. Le Guin' }],
                  files: [{ id: 100, format: 3, extension: '.epub', bytes: validBytes }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Health') {
        return new Response('0.8.5', { status: 200 });
      }
      return jsonResponse({});
    });

    const downloadGate = deferred<{
      relativePath: string;
      nativeUri: string;
      webViewUrl: string;
      size: number;
    }>();
    downloadEpubMock.mockImplementationOnce(() => downloadGate.promise);

    let serverDeletedCalls = 0;
    const { target } = await mountLibrary(primaryServer, {
      onServerDeleted: () => {
        serverDeletedCalls += 1;
      },
    });

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Start an active download by clicking Open on an undownloaded book
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => downloadEpubMock.mock.calls.length === 1);

    // Open Settings while download is in progress: Delete server must be disabled
    findButton(target, 'Open settings')!.click();
    flushSync();
    const deleteServerBtnDuringDownload = findButton(document.body, 'Delete server');
    expect(deleteServerBtnDuringDownload).toBeDefined();
    expect(deleteServerBtnDuringDownload!.disabled).toBe(true);
    deleteServerBtnDuringDownload!.click();
    flushSync();
    expect(findButton(document.body, 'Delete now')).toBeUndefined();
    expect(clearDownloadedBooksMock).not.toHaveBeenCalled();
    findButton(document.body, 'Close')?.click();
    flushSync();

    // Finish the download (and close the opened reader back to Library)
    downloadGate.resolve({
      relativePath: 'books/primary-1-10.epub',
      nativeUri: 'file://books/primary-1-10.epub',
      webViewUrl: 'capacitor://localhost/_capacitor_file_/books/primary-1-10.epub',
      size: validBytes,
    });
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    findButton(target, 'Show reading controls')?.click();
    flushSync();
    const backButton = findButton(target, 'Back to library');
    expect(backButton).toBeDefined();
    backButton!.click();
    flushSync();
    await waitForCondition(() => Boolean(findButton(target, 'Open settings')));

    // Simulate filesystem failure when deleting Directory.Data/books/
    clearDownloadedBooksMock.mockRejectedValueOnce(new Error('Disk I/O error'));
    findButton(target, 'Open settings')!.click();
    flushSync();

    const deleteServerBtn = findButton(document.body, 'Delete server');
    expect(deleteServerBtn).toBeDefined();
    expect(deleteServerBtn!.disabled).toBe(false);
    deleteServerBtn!.click();
    flushSync();

    const deleteNowBtn = findButton(document.body, 'Delete now');
    expect(deleteNowBtn).toBeDefined();
    deleteNowBtn!.click();

    await waitForCondition(() =>
      Boolean(
        document.body.querySelector('#settings-key-error')?.textContent?.includes('Disk I/O error'),
      ),
    );
    const errorAlert = document.body.querySelector('#settings-key-error');
    expect(errorAlert?.getAttribute('role')).toBe('alert');
    expect(removeApiKeyMock).not.toHaveBeenCalled();
    await expect(getServer()).resolves.toMatchObject({ id: 'primary' });
    expect(serverDeletedCalls).toBe(0);

    // Retry when idle & healthy: removes Directory.Data/books/ recursively and purges server-scoped state
    clearDownloadedBooksMock.mockResolvedValueOnce(undefined);
    findButton(document.body, 'Delete server')!.click();
    flushSync();
    findButton(document.body, 'Delete now')!.click();

    await waitForCondition(() => serverDeletedCalls === 1);
    expect(clearDownloadedBooksMock).toHaveBeenCalledTimes(2);
    expect(removeApiKeyMock).toHaveBeenCalledExactlyOnceWith('kavita-api-key');
    await expect(getServer()).resolves.toBeNull();

    // Connect a replacement Kavita server via Onboarding (preserving id = 'primary')
    const Onboarding = (await import('./Onboarding.svelte')).default;
    const onboardingTarget = document.createElement('div');
    document.body.appendChild(onboardingTarget);
    containers.push(onboardingTarget);
    let connectedReplacement: ServerConfig | null = null;
    const onboardingInstance = mount(Onboarding, {
      target: onboardingTarget,
      props: {
        onConnected: (nextServer) => {
          connectedReplacement = nextServer;
        },
      },
    });
    mountedInstances.push(onboardingInstance);

    const inputs = [...onboardingTarget.querySelectorAll<HTMLInputElement>('input')];
    const urlInput = inputs.find((input) => input.type === 'url')!;
    const keyInput = inputs.find((input) => input.type === 'password')!;
    urlInput.value = 'https://replacement-kavita.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    onboardingTarget
      .querySelector('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => connectedReplacement !== null);
    expect(connectedReplacement!.id).toBe('primary');

    // Global preferences remain intact while author, series, bookmarks, notes, and history are cleared
    const prefsAfterReplacement = await getPreferences([
      'libraryAuthor',
      'librarySeries',
      'readerBookmarks:primary:1:10',
      'readerAnnotations:primary:1:10',
      'readerHistory:primary:1:10',
      'uiTheme',
      'uiMode',
      'appearance',
      'syncFurthest',
      'librarySort',
      'libraryView',
      'libraryHideCompleted',
    ]);
    expect(prefsAfterReplacement.has('libraryAuthor')).toBe(false);
    expect(prefsAfterReplacement.has('librarySeries')).toBe(false);
    expect(prefsAfterReplacement.has('readerBookmarks:primary:1:10')).toBe(false);
    expect(prefsAfterReplacement.has('readerAnnotations:primary:1:10')).toBe(false);
    expect(prefsAfterReplacement.has('readerHistory:primary:1:10')).toBe(false);
    expect(prefsAfterReplacement.get('uiTheme')).toBe('vintage');
    expect(prefsAfterReplacement.get('appearance')).toBe('{"fontSize":120}');

    // Mount Library for replacement server and verify author/series filters are reset and Reader loads zero prior annotations/bookmarks/history
    openSessionMock.mockClear();
    updateHighlightsMock.mockClear();
    const replacementMount = await mountLibrary(connectedReplacement!);
    await waitForCondition(() =>
      Boolean(replacementMount.target.querySelector('[data-book-open]')),
    );

    const selects = [...replacementMount.target.querySelectorAll<HTMLSelectElement>('select')];
    for (const select of selects) {
      if ([...select.options].some((opt) => opt.value === 'all')) {
        expect(select.value).toBe('all');
      }
    }

    // Open colliding book primary:1:10 on replacement server
    replacementMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);

    // Reveal Reader controls and open Marks panel to confirm zero prior bookmarks/history/notes
    findButton(replacementMount.target, 'Show reading controls')?.click();
    flushSync();
    const marksButton = findButton(replacementMount.target, 'Marks, bookmarks and history');
    expect(marksButton).toBeDefined();
    marksButton!.click();
    flushSync();
    expect(document.body.textContent).not.toContain('Chapter 1');
    expect(document.body.textContent).not.toContain('Ch 2');
    expect(document.body.textContent).not.toContain('Prior note');
  });
});
