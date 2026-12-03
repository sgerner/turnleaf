// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord, ServerConfig } from '../database/database';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
} from '../reader/session';
import type * as ThemesModule from '../themes/themes';

const events = vi.hoisted(() => [] as string[]);
const networkListeners = vi.hoisted(() => [] as Array<(status: { connected: boolean }) => void>);
const appStateListeners = vi.hoisted(() => [] as Array<(state: { isActive: boolean }) => void>);

const mocks = vi.hoisted(() => ({
  native: false,
  openRestored: false,
  onReaderLocation: null as
    | ((
        location: ReaderLocation,
        origin: ReaderLocationOrigin,
        returnTarget?: ReaderLinkReturnTarget,
      ) => void)
    | null,
  networkConnected: true,
  pendingCount: 0,
  books: [] as BookRecord[],
  preferences: new Map<string, string>(),
  cacheCover: vi.fn(async () => 'blob:cover'),
  flushProgress: vi.fn(async () => {
    events.push('flushProgress');
  }),
  getBookSeries: vi.fn(async () => {
    events.push('getBookSeries');
    return [];
  }),
  getSeriesDetail: vi.fn(async () => ({
    chapters: [],
    specials: [],
    volumes: [],
    storylineChapters: [],
    incomplete: false,
  })),
  testConnection: vi.fn(async () => ({
    version: '0.8.8',
    bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
  })),
  reconcileBooks: vi.fn(async () => {
    events.push('reconcileBooks');
    return new Map<string, string>();
  }),
  downloadEpub: vi.fn(async () => ({
    relativePath: 'epubs/primary-42-101.epub',
    webViewUrl: 'blob:updated-epub',
    size: 220_000,
    transferredSize: 220_000,
  })),
  deleteDownloadedEpub: vi.fn(async () => undefined),
  markDownloaded: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = (await importOriginal()) as {
    Capacitor: Record<string, unknown>;
  } & Record<string, unknown>;
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => mocks.native,
      getPlatform: () => (mocks.native ? 'android' : 'web'),
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: mocks.networkConnected,
      connectionType: mocks.networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (_event: string, listener: (status: { connected: boolean }) => void) => {
        networkListeners.push(listener);
        return { remove: async () => undefined };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') appStateListeners.push(listener);
      return { remove: async () => undefined };
    }),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/download-chapter',
  EpubTransferError: class extends Error {
    status?: number;
    connectionFailed = false;
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  isServerBookDownloadPath: (path: string, serverId: string) =>
    path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
  cacheCover: (...args: unknown[]) => mocks.cacheCover(...(args as [])),
  clearCoverCache: vi.fn(async () => undefined),
  clearDownloadedBooks: vi.fn(async () => undefined),
  cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
  deleteDownloadedEpub: (...args: unknown[]) => mocks.deleteDownloadedEpub(...(args as [])),
  downloadEpub: (...args: unknown[]) => mocks.downloadEpub(...(args as [])),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async () => ({ webViewUrl: 'blob:epub', size: 153_600 })),
}));

vi.mock('../kavita/client', () => ({
  KavitaError: class extends Error {
    kind: string;
    status?: number;
    transportDenied: boolean;
    constructor(message: string, kind = 'network', status?: number, transportDenied = false) {
      super(message);
      this.kind = kind;
      if (status !== undefined) this.status = status;
      this.transportDenied = transportDenied;
    }
  },
  KavitaClient: class {
    baseUrl: string;
    apiKey: string;
    constructor(baseUrl: string, apiKey: string) {
      this.baseUrl = baseUrl;
      this.apiKey = apiKey;
    }
    coverUrl(seriesId: number): string {
      return `${this.baseUrl}/cover/${seriesId}`;
    }
    coverUrls(target: unknown): string[] {
      return [`${this.baseUrl}/cover/${String(target)}`];
    }
    downloadUrl(chapterId: number): string {
      return `${this.baseUrl}/download/${chapterId}`;
    }
    getCover = vi.fn(async () => new Blob(['cover']));
    getBookSeries = mocks.getBookSeries;
    getSeriesDetail = mocks.getSeriesDetail;
    testConnection = mocks.testConnection;
    getProgress = vi.fn(async () => null);
    saveProgress = vi.fn(async () => undefined);
  },
}));

vi.mock('../sync/sync', () => ({
  cancelProgressFlush: vi.fn(),
  flushProgress: (...args: unknown[]) => mocks.flushProgress(...(args as [])),
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getBooks: vi.fn(async () => mocks.books.map((item) => ({ ...item }))),
    getPreferences: vi.fn(async (keys: readonly string[]) => {
      const map = new SvelteMap<string, string>();
      for (const key of keys) {
        const val = mocks.preferences.get(key);
        if (val !== undefined) map.set(key, val);
      }
      return map;
    }),
    setPreference: vi.fn(async (key: string, value: string) => {
      mocks.preferences.set(key, value);
    }),
    setPreferences: vi.fn(async (entries: ReadonlyMap<string, string>) => {
      for (const [key, value] of entries) mocks.preferences.set(key, value);
    }),
    getSyncStatus: vi.fn(async () => ({
      pendingCount: mocks.pendingCount,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    })),
    reconcileBooks: (...args: unknown[]) => mocks.reconcileBooks(...(args as [])),
    markDownloaded: (...args: unknown[]) => mocks.markDownloaded(...(args as [])),
    saveServer: vi.fn(async () => undefined),
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ReaderSession: class {
      open = vi.fn(
        async (
          _container: HTMLElement,
          _cfi: string | null,
          _xpath: string | null,
          _percentage: number | null,
          _appearance: unknown,
          onLocation: (
            location: ReaderLocation,
            origin: ReaderLocationOrigin,
            returnTarget?: ReaderLinkReturnTarget,
          ) => void,
        ) => {
          mocks.onReaderLocation = onLocation;
          return mocks.openRestored;
        },
      );
      destroy = vi.fn();
      tableOfContents = vi.fn(() => []);
      updateHighlights = vi.fn();
      applyAppearance = vi.fn();
    },
  };
});

const server: ServerConfig = {
  id: 'primary',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example.com',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const baseBook: BookRecord = {
  id: 'primary:42:101',
  serverId: 'primary',
  libraryId: 1,
  seriesId: 42,
  volumeId: 420,
  chapterId: 101,
  title: 'Outdated Downloaded Book',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
  descriptionHtml: null,
  format: 'epub',
  pages: 25,
  pagesRead: 4,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: '2026-09-02T00:00:00.000Z',
  downloadPath: 'epubs/primary-42-100.epub',
  downloadStatus: 'available',
  fileSize: 153_600,
  remoteFileSize: 220_000,
  downloadedBytes: 153_600,
  downloadedPages: 10,
  downloadOutdated: true,
  hasLocalData: true,
  remoteAvailable: true,
};

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function animateStub() {
    let canceled = false;
    let finishHandler: ((event: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      currentTime: 0,
      cancel() {
        canceled = true;
      },
      finish() {
        if (!canceled) finishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      },
      get onfinish() {
        return finishHandler;
      },
      set onfinish(handler: ((event: AnimationPlaybackEvent) => void) | null) {
        finishHandler = handler;
        if (handler) {
          queueMicrotask(() => {
            if (!canceled && finishHandler === handler) {
              handler(new Event('finish') as AnimationPlaybackEvent);
            }
          });
        }
      },
    };
    return animation as unknown as Animation;
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flushSync();
}

describe('Library and Reader lineage UX', () => {
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(() => {
    events.length = 0;
    networkListeners.length = 0;
    appStateListeners.length = 0;
    mocks.native = false;
    mocks.openRestored = false;
    mocks.onReaderLocation = null;
    mocks.networkConnected = true;
    mocks.pendingCount = 0;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    mocks.books = [];
    mocks.preferences.clear();
    vi.clearAllMocks();
    mocks.cacheCover.mockImplementation(async () => 'blob:cover');
    mocks.flushProgress.mockImplementation(async () => {
      events.push('flushProgress');
    });
    mocks.getBookSeries.mockImplementation(async () => {
      events.push('getBookSeries');
      return [];
    });
    mocks.reconcileBooks.mockImplementation(async () => {
      events.push('reconcileBooks');
      return new Map<string, string>();
    });
    if (!Element.prototype.animate) {
      Element.prototype.animate = () =>
        ({
          cancel: () => undefined,
          finish: () => undefined,
          onfinish: null,
          finished: Promise.resolve(),
        }) as unknown as Animation;
    }
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (instance) await unmount(instance);
    instance = null;
    target.remove();
  });

  it('flushes pending progress before refresh on startup, reconnect, and API key updates, then retries afterward', async () => {
    const { default: Library } = await import('./Library.svelte');
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'initial-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();

    // Startup order: flushProgress -> getBookSeries -> reconcileBooks -> flushProgress
    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);

    // Reconnect order
    events.length = 0;
    networkListeners[0]?.({ connected: false });
    networkListeners[0]?.({ connected: true });
    await settle();
    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);

    // API key update order
    events.length = 0;
    const settingsButton = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsButton).not.toBeNull();
    settingsButton!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'replacement-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = keyInput!.closest('form');
    expect(form).not.toBeNull();
    form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();

    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);
  });

  it('displays retained non-downloaded annotated books and offers one-tap Update download for outdated books', async () => {
    const annotatedRemovedBook: BookRecord = {
      ...baseBook,
      id: 'primary:99:900',
      seriesId: 99,
      chapterId: 900,
      title: 'Vanished Annotated Novel',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteFileSize: null,
      downloadedBytes: null,
      downloadedPages: null,
      downloadOutdated: false,
      hasLocalData: true,
      remoteAvailable: false,
    };
    mocks.books = [baseBook, annotatedRemovedBook];

    const { default: Library } = await import('./Library.svelte');
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();

    expect(target.textContent).toContain('Vanished Annotated Novel');
    expect(target.textContent).toContain('Unavailable on Kavita · Notes saved');
    expect(target.textContent).toContain('Outdated Downloaded Book');
    expect(target.textContent).toContain('Update available');

    const actionsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Book actions for Outdated Downloaded Book, by Ursula K. Le Guin, Hainish Cycle, update available"]',
    );
    expect(actionsBtn).not.toBeNull();
    actionsBtn!.click();
    flushSync();

    const updateButton = [...target.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Update download'),
    );
    expect(updateButton).toBeDefined();
    updateButton!.click();
    await settle();

    expect(mocks.downloadEpub).toHaveBeenCalledOnce();
    expect(mocks.markDownloaded).toHaveBeenCalledWith(
      'primary:42:101',
      'epubs/primary-42-101.epub',
      220_000,
      {
        downloadedBytes: 220_000,
        downloadedPages: 25,
      },
    );
    expect(mocks.deleteDownloadedEpub).toHaveBeenCalledWith('epubs/primary-42-100.epub');
  });

  it('rekeys active Reader preferences when bookId remaps during an open session', async () => {
    mocks.preferences.set(
      'readerBookmarks:primary:42:100',
      '[{"id":"epubcfi(/6/2)|ch1.xhtml","cfi":"epubcfi(/6/2)","href":"ch1.xhtml","percentage":0.2,"label":"Chapter 1","savedAt":"2026-09-01T00:00:00.000Z"}]',
    );
    const { default: Reader } = await import('./Reader.svelte');

    const props = $state({
      bookUrl: 'blob:book',
      bookId: 'primary:42:100',
      title: 'Remapped Reader Book',
      onBack: () => undefined,
      onRelocated: () => undefined,
    });
    instance = mount(Reader, { target, props });
    await settle();

    // Simulate reconcileBooks migrating preferences in DB and Library updating Reader's bookId prop
    mocks.preferences.set(
      'readerBookmarks:primary:43:102',
      mocks.preferences.get('readerBookmarks:primary:42:100')!,
    );
    mocks.preferences.delete('readerBookmarks:primary:42:100');
    props.bookId = 'primary:43:102';
    await settle();

    expect(mocks.preferences.has('readerBookmarks:primary:42:100')).toBe(false);
    expect(mocks.preferences.get('readerBookmarks:primary:43:102')).toContain('Chapter 1');
  });

  it('keeps an intentionally cleared return stack across bookId rekey and skips background resume sync during an active excursion', async () => {
    mocks.native = true;
    mocks.openRestored = true;
    mocks.preferences.set(
      'readerReturnStack:primary:42:100',
      '[{"cfi":"epubcfi(/6/4!/4/2)","href":"ch2.xhtml"}]',
    );
    const onSyncLatest = vi.fn(async () => ({
      xpath: '//body/DocFragment[3]/body/p[1]',
      percentage: 0.85,
      accept: async () => undefined,
    }));
    const { default: Reader } = await import('./Reader.svelte');

    const props = $state({
      bookUrl: 'blob:book',
      bookId: 'primary:42:100',
      title: 'Excursion Rekey Reader Book',
      initialCfi: null as string | null,
      initialXPath: '//body/DocFragment[2]/body/p[1]',
      initialPercentage: 0.35,
      onBack: () => undefined,
      onRelocated: () => undefined,
      onSyncLatest,
    });
    instance = mount(Reader, { target, props });
    await settle();

    mocks.onReaderLocation?.(
      {
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '//body/DocFragment[2]/body/p[1]',
        href: 'ch2.xhtml',
        percentage: 0.35,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 4,
      },
      'restore',
    );
    await settle();

    // Enter a gated excursion via an internal link without committing progress
    mocks.onReaderLocation?.(
      {
        cfi: 'epubcfi(/6/6!/4/2)',
        xpath: '//body/DocFragment[3]/body/p[1]',
        href: 'endnotes.xhtml',
        percentage: 0.9,
        spineIndex: 2,
        pageIndex: 0,
        pageCount: 2,
      },
      'link',
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'ch2.xhtml' },
    );
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    // Native app resume must not run background syncLatestLocation(false) over an active excursion
    for (const listener of appStateListeners) {
      listener({ isActive: true });
    }
    await settle();
    expect(onSyncLatest).not.toHaveBeenCalled();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    // Clear the return stack via Stay, then remap bookId while DB migrated a stale pre-clear stack
    const stayBtn = [
      ...(target
        .querySelector('[aria-label="Reading excursion controls"]')
        ?.querySelectorAll('button') ?? []),
    ].find((btn) => btn.textContent?.includes('Stay'));
    expect(stayBtn).toBeDefined();
    stayBtn!.click();
    await settle();
    expect(mocks.preferences.get('readerReturnStack:primary:42:100')).toBe('[]');

    mocks.preferences.set(
      'readerReturnStack:primary:43:102',
      '[{"cfi":"epubcfi(/6/4!/4/2)","href":"ch2.xhtml"}]',
    );
    mocks.preferences.delete('readerReturnStack:primary:42:100');
    props.bookId = 'primary:43:102';
    await settle();

    expect(mocks.preferences.get('readerReturnStack:primary:43:102')).toBe('[]');
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
  });

  it('hides a removed-from-server book after deleting its download when no notes or progress remain', async () => {
    const vanishedDownloadOnly: BookRecord = {
      ...baseBook,
      id: 'primary:88:800',
      seriesId: 88,
      chapterId: 800,
      title: 'Vanished Download Only Book',
      remoteAvailable: false,
      downloadPath: 'epubs/vanished-only.epub',
      downloadStatus: 'available',
      fileSize: 120_000,
      remoteFileSize: 120_000,
      downloadedBytes: 120_000,
      downloadedPages: 120,
      hasLocalData: true,
    };
    mocks.books = [vanishedDownloadOnly];
    mocks.reconcileBooks.mockImplementation(async () => new Map());
    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'turnleaf',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();

    expect(target.textContent).toContain('Vanished Download Only Book');
    expect(target.textContent).toContain('Unavailable on Kavita · Saved offline');

    const actionsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Book actions for Vanished Download Only Book, by Ursula K. Le Guin, Hainish Cycle, removed from server"]',
    );
    expect(actionsBtn).not.toBeNull();
    actionsBtn!.click();
    flushSync();

    // Simulate removeDownload pruning the unretained vanished row in storage
    mocks.books = [];

    const removeBtn = [...target.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Remove download'),
    );
    expect(removeBtn).toBeDefined();
    removeBtn!.click();
    flushSync();

    expect(mocks.deleteDownloadedEpub).not.toHaveBeenCalled();
    const confirmDialog = target.querySelector('[role="alertdialog"]');
    expect(confirmDialog).not.toBeNull();
    const confirmRemoveBtn = [...confirmDialog!.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Remove permanently'),
    );
    expect(confirmRemoveBtn).toBeDefined();
    confirmRemoveBtn!.click();
    await settle();

    expect(mocks.deleteDownloadedEpub).toHaveBeenCalledWith('epubs/vanished-only.epub');
    expect(target.textContent).not.toContain('Vanished Download Only Book');
    expect(target.textContent).not.toContain('Unavailable on Kavita · Notes saved');
  });

  it('waits for native WebView navigator.onLine before syncing on reconnect and ignores duplicate connected events', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const { default: Library } = await import('./Library.svelte');
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();
    expect(events).toEqual([]);

    // Android ConnectivityManager reports wifi connected before WebView updates navigator.onLine
    mocks.networkConnected = true;
    networkListeners[0]?.({ connected: true });
    await settle();
    expect(events).toEqual([]);

    // WebView updates navigator.onLine and dispatches window 'online', followed by mobile-data connected event
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    window.dispatchEvent(new Event('online'));
    networkListeners[0]?.({ connected: true });
    await settle();

    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);
  });

  it('retries native reconnect sync and refresh after a transient network error during interface bring-up', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const { KavitaError } = await import('../kavita/client');
    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();
    expect(events).toEqual([]);

    let failFirstAttempt = true;
    mocks.flushProgress.mockImplementation(async () => {
      events.push('flushProgress');
      if (failFirstAttempt) {
        throw new AggregateError([new KavitaError('Transient route unreachable', 'network')]);
      }
    });
    mocks.getBookSeries.mockImplementation(async () => {
      events.push('getBookSeries');
      if (failFirstAttempt) {
        throw new KavitaError('Transient route unreachable', 'network');
      }
      return [];
    });

    vi.useFakeTimers();
    mocks.networkConnected = true;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    networkListeners[0]?.({ connected: true });
    await vi.advanceTimersByTimeAsync(50);

    expect(events).toEqual(['flushProgress', 'getBookSeries']);

    failFirstAttempt = false;
    await vi.advanceTimersByTimeAsync(500);

    expect(events).toEqual([
      'flushProgress',
      'getBookSeries',
      'flushProgress',
      'getBookSeries',
      'reconcileBooks',
      'flushProgress',
    ]);
  });

  it('ignores spurious Android onLost disconnect callbacks when another network remains active during cellular-to-wifi handoff', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const { KavitaError } = await import('../kavita/client');
    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();
    expect(events).toEqual([]);

    vi.useFakeTimers();

    // 1) Cellular connects while WebView navigator.onLine is still false, then Wi-Fi takes over
    // and Android fires onLost(cellular) -> { connected: false } while Network.getStatus() is true
    mocks.networkConnected = true;
    networkListeners[0]?.({ connected: true });
    networkListeners[0]?.({ connected: false });
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toEqual([]);

    // 2) First progress upload over cellular resets mid-handoff right as another spurious onLost fires
    let failFirstUpload = true;
    mocks.flushProgress.mockImplementation(async () => {
      events.push('flushProgress');
      if (failFirstUpload) {
        failFirstUpload = false;
        throw new AggregateError([new KavitaError('Cellular socket reset', 'network')]);
      }
    });

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    window.dispatchEvent(new Event('online'));
    networkListeners[0]?.({ connected: false });
    await vi.advanceTimersByTimeAsync(50);

    // Refresh completed without being aborted and retry flushed progress on Wi-Fi
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);
  });

  it('keeps polling native WebView navigator.onLine beyond 5 seconds and recovers stale pluginConnected on window online', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerChange: () => undefined,
        onServerDeleted: () => undefined,
      },
    });
    await settle();
    expect(events).toEqual([]);

    vi.useFakeTimers();

    // Native plugin connects, but WebView takes 8 seconds to flip navigator.onLine without firing window 'online'
    mocks.networkConnected = true;
    networkListeners[0]?.({ connected: true });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(events).toEqual([]);

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);

    // Go genuinely offline, then recover via window 'online' even if NetworkPlugin callback has not fired yet
    events.length = 0;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    networkListeners[0]?.({ connected: false });
    await vi.advanceTimersByTimeAsync(350);

    mocks.networkConnected = true;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toEqual(['flushProgress', 'getBookSeries', 'reconcileBooks', 'flushProgress']);
  });

  it('preserves in-flight offline disk cover reads when duplicate native offline events fire after startup', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    mocks.books = [{ ...baseBook }];

    let resolveCover!: (uri: string) => void;
    mocks.cacheCover.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveCover = resolve;
        }),
    );

    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerDeleted: () => undefined,
        onServerChange: () => undefined,
      },
    });
    await settle();
    expect(mocks.cacheCover).toHaveBeenCalledTimes(1);

    // Duplicate offline callbacks arrive while cacheCover is still reading from disk
    networkListeners[0]?.({ connected: false });
    window.dispatchEvent(new Event('offline'));
    await settle();

    resolveCover('https://localhost/_capacitor_file_/data/covers/42.jpg');
    await settle();

    const coverImg = target.querySelector<HTMLImageElement>('img[src*="_capacitor_file_"]');
    expect(coverImg?.getAttribute('src')).toBe(
      'https://localhost/_capacitor_file_/data/covers/42.jpg',
    );
  });

  it('schedules a native reconnect retry when flushProgress stops early on transportDenied with pending items', async () => {
    mocks.native = true;
    mocks.networkConnected = false;
    mocks.pendingCount = 1;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    mocks.books = [{ ...baseBook }];

    const { KavitaError } = await import('../kavita/client');
    const { default: Library } = await import('./Library.svelte');

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: () => undefined,
        onModeChange: () => undefined,
        onApiKeyChange: () => undefined,
        onServerDeleted: () => undefined,
        onServerChange: () => undefined,
      },
    });
    await settle();
    expect(events).toEqual([]);

    vi.useFakeTimers();

    let flushAttempts = 0;
    mocks.flushProgress.mockImplementation(async () => {
      flushAttempts += 1;
      if (flushAttempts === 1) {
        events.push('flushProgress:stopped');
        return;
      }
      mocks.pendingCount = 0;
      events.push('flushProgress:completed');
    });
    let seriesAttempts = 0;
    mocks.getBookSeries.mockImplementation(async () => {
      seriesAttempts += 1;
      if (seriesAttempts === 1) {
        throw new KavitaError('No network connection.', 'network', undefined, true);
      }
      events.push('getBookSeries');
      return [];
    });

    mocks.networkConnected = true;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    networkListeners[0]?.({ connected: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.pendingCount).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.pendingCount).toBe(0);
    expect(events).toContain('flushProgress:completed');
    expect(events).toContain('getBookSeries');
    expect(events).toContain('reconcileBooks');
  });
});
