// @vitest-environment jsdom

import type * as EpubJsModule from 'epubjs';
import type { Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { Network } from '@capacitor/network';
import { flushSync, mount, onDestroy, unmount } from 'svelte';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import * as DatabaseModule from '../database/database';
import type { ReaderLocation } from '../reader/session';
import { createLibraryFingerprint, serializeServerIdentityBinding } from '../kavita/connection';
import { createStartupNetworkHandoff } from '../kavita/reachability';
import {
  getBooks,
  getPendingSync,
  getReadingState,
  getSyncStatus,
  markDownloaded,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { cacheCover } from '../downloads/native-download';
import {
  NATIVE_NETWORK_SETTLE_DELAY_MS,
  getSettledNativeTransportGeneration,
  isNativeNetworkConnected,
  probeNativeNetworkStatus,
  resetNativeNetworkTracker,
} from '../native/network';

const epubMocks = vi.hoisted(() => {
  type HookTask = (...args: unknown[]) => unknown;
  function createMockSpineContentHook() {
    const tasks: HookTask[] = [];
    return {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as HookTask);
          else if (Array.isArray(entry)) {
            for (const nested of entry) {
              if (typeof nested === 'function') tasks.push(nested as HookTask);
            }
          }
        }
      },
      deregister(fn: HookTask) {
        const index = tasks.indexOf(fn);
        if (index >= 0) tasks.splice(index, 1);
      },
      list() {
        return tasks;
      },
      async trigger(...args: unknown[]) {
        const promises: Promise<unknown>[] = [];
        for (const task of tasks) {
          const result = task(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            promises.push(Promise.resolve(result));
          }
        }
        return Promise.all(promises);
      },
      clear() {
        tasks.length = 0;
        return tasks;
      },
    };
  }

  const sections = [
    { href: 'ch1.xhtml', index: 0 },
    { href: 'ch2.xhtml', index: 1 },
    { href: 'ch3.xhtml', index: 2 },
  ];
  const rendition = {
    hooks: { content: { register: vi.fn() }, unloaded: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined as Location | undefined,
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    display: vi.fn(async () => {}),
    next: vi.fn(async () => {}),
    prev: vi.fn(async () => {}),
    currentLocation: vi.fn((): Location | undefined => undefined),
    getRange: vi.fn(),
    getContents: vi.fn((): unknown[] => []),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  const spine = {
    hooks: { content: createMockSpineContentHook() },
    sections: sections.map((section) => ({ ...section })),
    each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
      for (const section of spine.sections) visit(section);
    }),
  };
  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    packaging: { navPath: '', ncxPath: '' },
    spine,
    navigation: { toc: [] },
  };
  return {
    book,
    rendition,
    reset: () => {
      rendition.hooks.content.register.mockReset();
      rendition.hooks.unloaded.register.mockReset();
      rendition.on.mockReset();
      rendition.off.mockReset();
      rendition.location = undefined;
      rendition.display.mockReset().mockImplementation(async () => {});
      rendition.next.mockReset().mockImplementation(async () => {});
      rendition.prev.mockReset().mockImplementation(async () => {});
      rendition.currentLocation.mockReset().mockReturnValue(undefined);
      rendition.getRange.mockReset();
      rendition.getContents.mockReset().mockReturnValue([]);
      rendition.resize.mockReset();
      rendition.destroy.mockReset();
      spine.hooks.content = createMockSpineContentHook();
      spine.sections = sections.map((section) => ({ ...section }));
      book.renderTo.mockClear();
      book.destroy.mockClear();
    },
  };
});

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<typeof EpubJsModule>();
  return {
    ...actual,
    default: vi.fn(() => epubMocks.book),
  };
});

const readerMocks = vi.hoisted(() => {
  let onLocationHandler:
    | ((
        location: SessionModule.ReaderLocation,
        origin: SessionModule.ReaderLocationOrigin,
        returnTarget?: SessionModule.ReaderLinkReturnTarget,
      ) => void)
    | null = null;
  let RealSessionClass: typeof SessionModule.ReaderSession | null = null;
  let delegateToRealSession = false;
  let lastOpenedCfi: string | null = null;
  const flushPendingLocation = vi.fn();

  class MockReaderSession {
    private readonly real: SessionModule.ReaderSession | null;

    constructor(bookUrl: string) {
      this.real = delegateToRealSession && RealSessionClass ? new RealSessionClass(bookUrl) : null;
    }

    open = vi.fn(async (...args: unknown[]) => {
      lastOpenedCfi = (args[1] as string | null | undefined) ?? null;
      if (this.real) {
        return (this.real.open as (...inner: unknown[]) => Promise<void>)(...args);
      }
      onLocationHandler = args[5] as typeof onLocationHandler;
    });
    next = vi.fn(async () => {
      if (this.real) return this.real.next();
    });
    previous = vi.fn(async () => {
      if (this.real) return this.real.previous();
    });
    display = vi.fn(async (href: string) => {
      if (this.real) return this.real.display(href);
    });
    displayCfi = vi.fn(async (cfi: string) => {
      if (this.real) return this.real.displayCfi(cfi);
      return true;
    });
    tableOfContents = () => (this.real ? this.real.tableOfContents() : []);
    getVisiblePassages = () => (this.real ? this.real.getVisiblePassages() : []);
    clearTextSelection = vi.fn(() => {
      this.real?.clearTextSelection();
    });
    updateHighlights = vi.fn((annotations: Array<{ cfi: string }>) => {
      this.real?.updateHighlights(annotations);
    });
    applyAppearance = vi.fn(
      (appearance: Parameters<SessionModule.ReaderSession['applyAppearance']>[0]) => {
        this.real?.applyAppearance(appearance);
      },
    );
    displayServerLocation = vi.fn(async (xpath: string) =>
      this.real ? this.real.displayServerLocation(xpath) : true,
    );
    displayServerPercentage = vi.fn(async (percentage: number) =>
      this.real ? this.real.displayServerPercentage(percentage) : true,
    );
    resize = vi.fn();
    flushPendingLocation = () => {
      if (this.real) {
        this.real.flushPendingLocation();
        return;
      }
      flushPendingLocation();
    };
    flushPendingNavigation = () => {
      this.real?.flushPendingNavigation();
    };
    destroy = vi.fn(() => {
      if (this.real) {
        this.real.destroy();
        return;
      }
      flushPendingLocation();
    });
  }

  return {
    MockReaderSession,
    flushPendingLocation,
    setRealSessionClass: (ctor: typeof SessionModule.ReaderSession) => {
      RealSessionClass = ctor;
    },
    useRealSession: (enabled: boolean) => {
      delegateToRealSession = enabled;
    },
    getLastOpenedCfi: () => lastOpenedCfi,
    emitLocation: (
      location: SessionModule.ReaderLocation,
      origin: SessionModule.ReaderLocationOrigin = 'navigation',
    ) => {
      onLocationHandler?.(location, origin);
    },
    reset: () => {
      onLocationHandler = null;
      delegateToRealSession = false;
      lastOpenedCfi = null;
      flushPendingLocation.mockReset();
    },
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  readerMocks.setRealSessionClass(actual.ReaderSession);
  return {
    ...actual,
    ReaderSession: readerMocks.MockReaderSession,
  };
});

let saveLocalProgressInterceptor:
  | ((
      original: typeof DatabaseModule.saveLocalProgress,
      ...args: Parameters<typeof DatabaseModule.saveLocalProgress>
    ) => Promise<void>)
  | null = null;

const nativeRuntime = vi.hoisted(() => ({
  enabled: false,
  inDatabase: false,
  getSyncStatusGate: null as (() => Promise<void>) | null,
  restoreDatabaseMocks: null as (() => void) | null,
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => nativeRuntime.enabled && !nativeRuntime.inDatabase,
      getPlatform: () => (nativeRuntime.enabled ? 'android' : 'web'),
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      get: vi.fn(),
      request: vi.fn(),
    },
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrap = <Args extends unknown[], Result>(
    fn: (...args: Args) => Result,
  ): ((...args: Args) => Result) => {
    return (...args: Args): Result => {
      const previous = nativeRuntime.inDatabase;
      nativeRuntime.inDatabase = true;
      try {
        return fn(...args);
      } finally {
        nativeRuntime.inDatabase = previous;
      }
    };
  };
  const wrapped: Record<string, unknown> = {};
  const restorers: Array<() => void> = [];
  for (const [key, value] of Object.entries(actual)) {
    if (typeof value === 'function') {
      const baseImpl = wrap(value as (...args: unknown[]) => unknown);
      const fnMock = vi.fn(baseImpl);
      wrapped[key] = fnMock;
      restorers.push(() => {
        fnMock.mockReset().mockImplementation(baseImpl);
      });
    } else {
      wrapped[key] = value;
    }
  }
  const saveLocalProgressBase = wrap(actual.saveLocalProgress);
  const saveLocalProgressImpl = (...args: Parameters<typeof DatabaseModule.saveLocalProgress>) =>
    saveLocalProgressInterceptor
      ? saveLocalProgressInterceptor(saveLocalProgressBase, ...args)
      : saveLocalProgressBase(...args);
  const saveLocalProgressMock = vi.fn(saveLocalProgressImpl);
  wrapped.saveLocalProgress = saveLocalProgressMock;
  restorers.push(() => {
    saveLocalProgressMock.mockReset().mockImplementation(saveLocalProgressImpl);
  });
  const getSyncStatusBase = wrap(actual.getSyncStatus);
  const getSyncStatusImpl = async (serverId: string) => {
    await nativeRuntime.getSyncStatusGate?.();
    return getSyncStatusBase(serverId);
  };
  const getSyncStatusMock = vi.fn(getSyncStatusImpl);
  wrapped.getSyncStatus = getSyncStatusMock;
  wrapped.getSyncStatusBase = getSyncStatusBase;
  restorers.push(() => {
    getSyncStatusMock.mockReset().mockImplementation(getSyncStatusImpl);
  });
  nativeRuntime.restoreDatabaseMocks = () => {
    for (const restore of restorers) restore();
  };
  return wrapped;
});

let latestMockReaderProps: {
  initialCfi: string | null;
  onBack: () => void;
  onRelocated: (location: ReaderLocation) => void;
  onRetryDownload?: (() => Promise<void>) | undefined;
} | null = null;

interface CapturedReaderProps {
  initialCfi?: string | null;
  onBack: () => void;
  onRelocated?: (location: {
    cfi: string;
    xpath: string | null;
    percentage: number;
    spineIndex: number;
  }) => void;
  onSyncLatest?: (manual: boolean) => Promise<{
    xpath: string | null;
    percentage: number | null;
    accept?: () => Promise<void>;
  } | null>;
}

let latestReaderProps: CapturedReaderProps | null = null;
let useRealReader = false;

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{ default: (anchor: Comment, props: unknown) => unknown }>();
  return {
    default: function WrappedReader(
      anchor: Comment,
      props: CapturedReaderProps & {
        initialCfi: string | null;
        onBack: () => void;
        onRelocated: (location: ReaderLocation) => void;
        onRetryDownload?: (() => Promise<void>) | undefined;
      } & Record<string, unknown>,
    ) {
      if (useRealReader) {
        return actual.default(anchor, props);
      }
      const capturedProps = {
        initialCfi: props.initialCfi,
        onBack: props.onBack,
        onRelocated: props.onRelocated,
        onRetryDownload: props.onRetryDownload,
      };
      latestReaderProps = props;
      latestMockReaderProps = capturedProps;
      const marker = document.createElement('div');
      marker.dataset.mockReader = 'true';
      anchor.before(marker);
      onDestroy(() => {
        marker.remove();
        if (latestReaderProps === props) latestReaderProps = null;
        if (latestMockReaderProps === capturedProps) latestMockReaderProps = null;
      });
      return actual.default(anchor, props);
    },
  };
});

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
const appStateListeners = new Set<(state: { isActive: boolean }) => void>();
let networkConnected = true;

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
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') appStateListeners.add(listener);
      return {
        remove: async () => {
          appStateListeners.delete(listener);
        },
      };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

const verifyDownloadedEpubMock = vi.fn(async (path: string) => ({
  relativePath: path,
  webViewUrl: `blob:${path}`,
}));

const clearCoverCacheMock = vi.fn(async () => {});
const clearDownloadedBooksMock = vi.fn(async () => {});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: (...args: unknown[]) => clearCoverCacheMock(...(args as [])),
    clearDownloadedBooks: (...args: unknown[]) => clearDownloadedBooksMock(...(args as [])),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
  };
});

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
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

const seededBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seriesListItem(pagesRead = 0) {
  return {
    id: 1,
    libraryId: 1,
    name: seededBook.title,
    format: 3,
    pages: 100,
    pagesRead,
  };
}

function seriesDetailPayload(pagesRead = 0) {
  return {
    volumes: [
      {
        id: 1,
        chapters: [
          {
            id: 10,
            volumeId: 1,
            title: seededBook.title,
            titleName: seededBook.title,
            pages: 100,
            pagesRead,
            format: 3,
            files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
          },
        ],
      },
    ],
  };
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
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
  options: {
    apiKey?: string;
    onApiKeyChange?: (next: string) => void;
    onServerChange?: (server: ServerConfig, apiKey: string) => void;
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
      apiKey: options.apiKey ?? 'initial-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: options.onApiKeyChange ?? vi.fn(),
      onServerDeleted: vi.fn(),
      onServerChange: options.onServerChange ?? vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

beforeEach(async () => {
  latestReaderProps = null;
  useRealReader = false;
  nativeRuntime.enabled = false;
  nativeRuntime.getSyncStatusGate = null;
  nativeRuntime.restoreDatabaseMocks?.();
  networkConnected = true;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  resetNativeNetworkTracker();
  saveLocalProgressInterceptor = null;
  latestMockReaderProps = null;
  networkListeners.clear();
  appStateListeners.clear();
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(CapacitorHttp.get).mockReset();
  vi.mocked(Network.getStatus).mockReset();
  vi.mocked(Network.getStatus).mockImplementation(async () => ({
    connected: networkConnected,
    connectionType: networkConnected ? 'wifi' : 'none',
  }));
  vi.mocked(Network.addListener).mockReset();
  vi.mocked(Network.addListener).mockImplementation(
    async (
      event: string,
      listener: (status: {
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
      }) => void,
    ) => {
      if (event === 'networkStatusChange') {
        networkListeners.add(
          listener as (status: { connected: boolean; connectionType: string }) => void,
        );
      }
      return {
        remove: async () => {
          networkListeners.delete(
            listener as (status: { connected: boolean; connectionType: string }) => void,
          );
        },
      };
    },
  );
  verifyDownloadedEpubMock.mockClear();
  readerMocks.reset();
  clearCoverCacheMock.mockClear();
  clearDownloadedBooksMock.mockClear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  if (!Element.prototype.animate) {
    Element.prototype.animate = () => {
      const animation = {
        cancel: () => undefined,
        finish: () => undefined,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        finished: Promise.resolve(),
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    };
  }
  const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
  await saveServer(server, {
    serverIdentityBinding: serializeServerIdentityBinding({
      serverId: server.id,
      accountKey: '1:reader',
      libraryFingerprint: createLibraryFingerprint(initialLibraries),
      libraries: initialLibraries,
      verifiedAt: '2026-09-01T00:00:00.000Z',
    }),
    pendingIdentityGate: null,
  });
  await reconcileBooks(server.id, [seededBook]);
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  nativeRuntime.getSyncStatusGate = null;
  nativeRuntime.enabled = false;
  nativeRuntime.inDatabase = false;
  resetNativeNetworkTracker();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Library concurrent progress uploads and catalog refreshes', () => {
  it('does not start another refresh for a connected event while already online', async () => {
    let seriesRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesRequests += 1;
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Android can report a new connected network during a Wi-Fi-to-cellular handoff.
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(seriesRequests).toBe(1);
  });

  it('starts saveProgress on online mount without awaiting catalog pagination and retains local progress', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[4]', 0.4);

    const requestOrder: string[] = [];
    const releaseDetail = deferred<void>();
    const progressUploaded = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress' || url.pathname.startsWith('/api/Series/')) {
        requestOrder.push(url.pathname);
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploaded.resolve();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        await releaseDetail.promise;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();
    await progressUploaded.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(requestOrder[0]).toBe('/api/Reader/progress');
    expect(await getPendingSync(server.id)).toEqual([]);

    releaseDetail.resolve();
    await waitForCondition(() => requestOrder.includes('/api/Series/series-detail'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const booksAfterReconcile = await getBooks(server.id);
    expect(booksAfterReconcile[0]?.pagesRead).toBe(40);
  });

  it('uploads queued progress during a brief reconnect window and cancels only catalog refresh on disconnect', async () => {
    networkConnected = false;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.55, 2);

    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/2)', '//body/p[2]', 0.3, 1);

    const catalogSignals: AbortSignal[] = [];
    const progressSignals: Array<AbortSignal | undefined> = [];
    const secondUploadGate = deferred<void>();
    const secondUploadStarted = deferred<void>();
    let uploadCalls = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadCalls += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (uploadCalls === 2) {
          secondUploadStarted.resolve();
          await secondUploadGate.promise;
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        if (init?.signal) catalogSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy).not.toHaveBeenCalled();

    // Brief reconnection window begins
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }

    await secondUploadStarted.promise;
    await waitForCondition(() => catalogSignals.length === 1);
    expect(uploadCalls).toBe(2);

    // Network drops mid-refresh (within 2-second window): catalog refresh aborts, in-flight upload does not
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(catalogSignals[0]?.aborted).toBe(true);
    expect(progressSignals[1]?.aborted).toBe(false);

    secondUploadGate.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('awaits active syncWork in updateApiKey before switching keys, then runs syncProgress and refresh concurrently while preserving notice', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.6, 1);

    const oldUploadStarted = deferred<void>();
    const finishOldUpload = deferred<Response>();
    const stalledNewKeyCatalogDetail = deferred<void>();
    const newKeyUploadCompleted = deferred<void>();
    const observedCalls: Array<{ path: string; apiKey: string | null }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const key = headers.get('x-api-key');
      observedCalls.push({ path: url.pathname, apiKey: key });

      if (url.pathname === '/api/Reader/progress') {
        if (key === 'expired-key') {
          oldUploadStarted.resolve();
          return finishOldUpload.promise;
        }
        if (key === 'valid-replacement-key') {
          newKeyUploadCompleted.resolve();
          return new Response(null, { status: 204 });
        }
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/api/Health') {
        return jsonResponse({ version: '0.8.4' });
      }
      if (url.pathname === '/api/Series/v2') {
        if (key === 'expired-key') {
          return jsonResponse([], 401);
        }
        return jsonResponse([seriesListItem(60)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        await stalledNewKeyCatalogDetail.promise;
        return jsonResponse(seriesDetailPayload(60));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const onApiKeyChange = vi.fn();
    const { target } = await mountLibrary({
      apiKey: 'expired-key',
      onApiKeyChange,
    });

    await oldUploadStarted.promise;

    // Open settings and submit replacement key while old upload is still in flight
    const settingsButton = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsButton).not.toBeNull();
    settingsButton!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'valid-replacement-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = keyInput!.closest('form');
    expect(form).not.toBeNull();
    form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      observedCalls.some(
        (call) => call.path === '/api/Library/libraries' && call.apiKey === 'valid-replacement-key',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Neither new-key upload nor new-key catalog refresh may start before old syncWork settles
    expect(onApiKeyChange).not.toHaveBeenCalled();
    expect(
      observedCalls.some(
        (call) => call.path === '/api/Reader/progress' && call.apiKey === 'valid-replacement-key',
      ),
    ).toBe(false);

    // Finish old upload with 401 auth rejection
    finishOldUpload.resolve(jsonResponse({}, 401));

    // New key activates and persists a fail-closed identity gate until catalog + account verify
    await waitForCondition(() => onApiKeyChange.mock.calls.length === 1);
    expect(onApiKeyChange).toHaveBeenCalledWith('valid-replacement-key');
    expect(target.textContent).toContain('API key updated.');
    expect(
      observedCalls.some(
        (call) => call.path === '/api/Reader/progress' && call.apiKey === 'valid-replacement-key',
      ),
    ).toBe(false);

    // Once catalog detail resolves and proves continuity, queued progress flushes with the new key
    stalledNewKeyCatalogDetail.resolve();
    await newKeyUploadCompleted.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Catalog refresh preserved the newer 'API key updated.' status notice
    expect(target.textContent).toContain('API key updated.');
  });

  it('preserves authentication failure notices from runProgressSync when refreshCatalog runs concurrently or after abort', async () => {
    networkConnected = false;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    let seriesAttempt = 0;
    const releaseAbortedCleanup = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesAttempt += 1;
        if (seriesAttempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                void releaseAbortedCleanup.promise.then(() =>
                  reject(new DOMException('Aborted', 'AbortError')),
                );
              },
              { once: true },
            );
          });
        }
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ apiKey: 'revoked-key' });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Connect, then disconnect while first catalog refresh is still unwinding
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() => seriesAttempt === 1);

    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    // Reconnect immediately: syncProgress fails with 401 before the second refreshCatalog begins
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'Kavita rejected the saved auth key. Update it in Settings to sync reading progress.',
        ),
      ),
    );

    // Let the aborted refresh finish unwinding so the queued second refreshCatalog starts and completes
    releaseAbortedCleanup.resolve();
    await waitForCondition(() => seriesAttempt === 2);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(target.textContent).toContain(
      'Kavita rejected the saved auth key. Update it in Settings to sync reading progress.',
    );
  });

  it('pauses automatic progress uploads while opening a book or resolving a reading conflict', async () => {
    let progressSaveCount = 0;
    const verifyGate = deferred<{ relativePath: string; webViewUrl: string }>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressSaveCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 75,
          bookScrollId: '//body/p[75]',
          lastModifiedUtc: '2026-09-08T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Queue a new local relocation while online right before opening the book
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);

    // Start opening the book while online (resolvingOpenProgress = true while verifyGate is pending)
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();

    // Trigger background & reconnect events while resolvingOpenProgress is active
    for (const listener of appStateListeners) listener({ isActive: false });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressSaveCount).toBe(0);

    // Complete verification -> conflict modal opens because pending local (//body/p[2]) and remote (//body/p[75]) diverged
    verifyGate.resolve({ relativePath: 'books/book-1.epub', webViewUrl: 'blob:book-1' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));

    // Trigger background & reconnect events while conflict modal is open
    for (const listener of appStateListeners) listener({ isActive: false });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressSaveCount).toBe(0);
  });

  it('replays deferred syncProgress when resolvingOpenProgress, conflict, and acceptingRemoteProgress guards clear', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    const uploadedChapters: number[] = [];
    const verifyGate = deferred<{ relativePath: string; webViewUrl: string }>();
    const acceptGate = deferred<boolean>();
    const acceptSpy = vi.spyOn(DatabaseModule, 'acceptRemoteProgress');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { chapterId?: number };
        if (body.chapterId !== undefined) uploadedChapters.push(body.chapterId);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 75,
          bookScrollId: '//body/DocFragment[3]/body/p[75]',
          lastModifiedUtc: '2026-09-08T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                ...seriesDetailPayload(0).volumes[0]!.chapters,
                {
                  id: 11,
                  volumeId: 1,
                  title: secondBook.title,
                  titleName: secondBook.title,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.querySelector(`[data-book-id="${seededBook.id}"] [data-book-open]`)),
    );
    // Wait for initial mount refresh to settle before queueing offline-style local updates
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Queue pending progress for both books right before opening seededBook
    await saveLocalProgress(
      seededBook,
      'epubcfi(/6/4!/4/2)',
      '//body/DocFragment[1]/body/p[2]',
      0.25,
      0,
    );
    await saveLocalProgress(
      secondBook,
      'epubcfi(/6/6!/4/4)',
      '//body/DocFragment[2]/body/p[4]',
      0.4,
      1,
    );
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);

    // 1. Guard: resolvingOpenProgress
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${seededBook.id}"] [data-book-open]`)!
      .click();
    flushSync();

    // Backgrounding defers syncProgress while resolvingOpenProgress is active and refreshes pendingCount
    for (const listener of appStateListeners) listener({ isActive: false });
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('2 reading progress updates waiting to sync.')),
    );
    expect(uploadedChapters).toEqual([]);

    // 2. Guard transitions seamlessly to conflict modal without premature upload
    verifyGate.resolve({ relativePath: 'books/book-1.epub', webViewUrl: 'blob:book-1' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));
    expect(uploadedChapters).toEqual([]);

    // 3. Guard transitions from conflict to acceptingRemoteProgress when choosing "Continue from Kavita"
    const realAccept = DatabaseModule.acceptRemoteProgress;
    acceptSpy.mockImplementationOnce(async (...args) => {
      await acceptGate.promise;
      return realAccept(...args);
    });

    const continueKavitaBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Continue from Kavita'),
    );
    expect(continueKavitaBtn).not.toBeUndefined();
    continueKavitaBtn!.click();
    flushSync();

    // Still guarded while acceptRemoteProgress is in flight
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploadedChapters).toEqual([]);

    // Once acceptingRemoteProgress clears, the deferred upload replays for secondBook (chapter 11)
    acceptGate.resolve(true);
    await waitForCondition(() => uploadedChapters.includes(11));
    expect(uploadedChapters).toEqual([11]);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('flushes immediately on spineIndex chapter change and drains local writes on closeReader without blocking focus on slow uploads', async () => {
    const uploadedPages: number[] = [];
    const exitUploadGate = deferred<void>();
    let blockNextUpload = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { pageNum?: number };
        if (body.pageNum !== undefined) uploadedPages.push(body.pageNum);
        if (blockNextUpload) await exitUploadGate.promise;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({ pageNum: 0, bookScrollId: null });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    // First relocation in spineIndex 0 arms the 2,500 ms timer without uploading immediately
    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      xpath: '//body/DocFragment[1]/body/p[1]',
      href: 'ch1.xhtml',
      percentage: 0.1,
      spineIndex: 0,
      pageIndex: 0,
      pageCount: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(uploadedPages).toEqual([]);

    // Changing spineIndex to 1 cancels the 2,500 ms timer and uploads immediately
    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/4!/4/2/1:0)',
      xpath: '//body/DocFragment[2]/body/p[1]',
      href: 'ch2.xhtml',
      percentage: 0.3,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 5,
    });
    await waitForCondition(() => uploadedPages.length === 1);
    expect(uploadedPages).toEqual([2]);

    // Queue a final link jump harvested on exit while network upload is slow
    blockNextUpload = true;
    let pendingExitLocation: SessionModule.ReaderLocation | null = {
      cfi: 'epubcfi(/6/6!/4/8/1:0)',
      xpath: '//body/DocFragment[3]/body/p[4]',
      href: 'ch3.xhtml',
      percentage: 0.55,
      spineIndex: 2,
      pageIndex: 2,
      pageCount: 6,
    };
    readerMocks.flushPendingLocation.mockImplementation(() => {
      if (pendingExitLocation) {
        const next = pendingExitLocation;
        pendingExitLocation = null;
        readerMocks.emitLocation(next, 'link');
      }
    });

    // Reveal controls and click Back to trigger closeReader()
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();

    // Local SQLite/storage write finished and focus returned to library card while upload is still in flight
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    const savedBooks = await getBooks(server.id);
    expect(savedBooks[0]?.pagesRead).toBe(3);
    await waitForCondition(
      () => document.activeElement === target.querySelector('[data-book-open]'),
    );
    expect(uploadedPages).toEqual([2, 3]);

    exitUploadGate.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('captures pending reader locations via the flush hook before syncProgress runs on appStateChange', async () => {
    const uploadedXPaths: Array<string | null> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { bookScrollId?: string | null };
        uploadedXPaths.push(body.bookScrollId ?? null);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({ pageNum: 0, bookScrollId: null });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    let pendingPauseLocation: SessionModule.ReaderLocation | null = {
      cfi: 'epubcfi(/6/4!/4/10/1:0)',
      xpath: '//body/DocFragment[2]/body/p[5]',
      href: 'ch2.xhtml',
      percentage: 0.45,
      spineIndex: 1,
      pageIndex: 2,
      pageCount: 5,
    };
    readerMocks.flushPendingLocation.mockImplementation(() => {
      if (pendingPauseLocation) {
        const next = pendingPauseLocation;
        pendingPauseLocation = null;
        readerMocks.emitLocation(next, 'link');
      }
    });

    for (const listener of appStateListeners) listener({ isActive: false });

    await waitForCondition(() => uploadedXPaths.length === 1);
    expect(uploadedXPaths).toEqual(['//body/DocFragment[2]/body/p[5]']);
  });

  it('updates syncStatus.pendingCount and shows the warning banner after offline saves, markDone, and catalog refreshes', async () => {
    const removedBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:12',
      chapterId: 12,
      title: 'The Tombs of Atuan',
      downloadPath: null,
      downloadStatus: 'none',
      remoteAvailable: false,
    };
    const thirdBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:13',
      chapterId: 13,
      title: 'The Farthest Shore',
    };
    await reconcileBooks(server.id, [seededBook, thirdBook, removedBook]);
    await saveLocalProgress(
      removedBook,
      'epubcfi(/6/2!/4/2)',
      '//body/DocFragment[1]/body/p[1]',
      0.2,
      0,
    );
    // Reconcile without removedBook so removedBook becomes remoteAvailable=false while retaining pendingSync
    await reconcileBooks(server.id, [seededBook, thirdBook]);

    networkConnected = false;
    const uploadGate = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        await uploadGate.promise;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                ...seriesDetailPayload(0).volumes[0]!.chapters,
                {
                  id: 12,
                  volumeId: 1,
                  title: removedBook.title,
                  titleName: removedBook.title,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                },
                {
                  id: 13,
                  volumeId: 1,
                  title: thirdBook.title,
                  titleName: thirdBook.title,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 3, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 3);

    // Initially pendingCount is 0 because removedBook has remoteAvailable=false
    expect(target.textContent).not.toContain('waiting to sync.');

    // 1. Offline reader save + exit updates syncStatus.pendingCount and displays the warning banner
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${seededBook.id}"] [data-book-open]`)!
      .click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/2!/4/6/1:0)',
      xpath: '//body/DocFragment[1]/body/p[3]',
      href: 'ch1.xhtml',
      percentage: 0.2,
      spineIndex: 0,
      pageIndex: 1,
      pageCount: 5,
    });
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('1 reading progress update waiting to sync.')),
    );

    // 2. Marking another downloaded book done while offline updates syncStatus.pendingCount immediately
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${thirdBook.id}"] [data-book-actions]`)!
      .click();
    flushSync();
    const markReadButton = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Mark as read'),
    );
    expect(markReadButton).not.toBeUndefined();
    markReadButton!.click();
    flushSync();
    const confirmMarkReadButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).not.toBeUndefined();
    confirmMarkReadButton!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('2 reading progress updates waiting to sync.')),
    );

    // 3. Reconnecting refreshes the catalog (restoring removedBook remoteAvailable=true) while uploadGate holds
    // syncProgress in flight, updating syncStatus.pendingCount from 2 -> 3
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('3 reading progress updates waiting to sync.')),
    );

    uploadGate.resolve();
  });

  it('normalizes zoneless conflict timestamps and hides sentinel dates in the conflict dialog', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      let remoteTimestamp = '2026-09-08T14:30:00.1234567';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Reader/get-progress') {
          return jsonResponse({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 62,
            bookScrollId: '//body/p[62]',
            lastModifiedUtc: remoteTimestamp,
          });
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([seriesListItem(0)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(0));
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
        return jsonResponse({});
      });

      const firstMount = await mountLibrary();
      await waitForCondition(() => Boolean(firstMount.target.querySelector('[data-book-open]')));
      await new Promise((resolve) => setTimeout(resolve, 20));

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
      firstMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();

      await waitForCondition(() =>
        Boolean(firstMount.target.textContent?.includes('Continue from Kavita')),
      );
      const expectedFormatted = new Date('2026-09-08T14:30:00.123Z').toLocaleString();
      const dialog = firstMount.target.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain(`Page 62 of 100 · ${expectedFormatted}`);

      const continueKavitaButton = [...dialog!.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Continue from Kavita'),
      )!;
      continueKavitaButton.click();
      flushSync();
      await waitForCondition(
        async () =>
          (await getBooks(server.id)).find((b) => b.id === seededBook.id)?.lastReadAt ===
          '2026-09-08T14:30:00.123Z',
      );

      await unmount(firstMount.instance);
      mountedInstances.pop();
      firstMount.target.remove();
      containers.pop();

      // Reopen with a 0001-01-01 sentinel timestamp: separator and date must be hidden.
      remoteTimestamp = '0001-01-01T00:00:00';
      const secondMount = await mountLibrary();
      await waitForCondition(() => Boolean(secondMount.target.querySelector('[data-book-open]')));
      await new Promise((resolve) => setTimeout(resolve, 20));

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.3, 1);
      secondMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();

      await waitForCondition(() =>
        Boolean(secondMount.target.textContent?.includes('Continue from Kavita')),
      );
      const sentinelDialog = secondMount.target.querySelector('[role="dialog"]');
      const kavitaTerm = [...sentinelDialog!.querySelectorAll('dt')].find(
        (dt) => dt.textContent?.trim() === 'Kavita',
      );
      const kavitaDetail = kavitaTerm?.nextElementSibling?.textContent?.trim();
      expect(kavitaDetail).toBe('Page 62 of 100');
      expect(kavitaDetail).not.toContain('·');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('keeps the latest reading progress when retrying a reader download', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') return jsonResponse(seriesDetailPayload(0));
      if (
        url.pathname === '/api/Image/chapter-cover' ||
        url.pathname === '/api/Image/volume-cover' ||
        url.pathname === '/api/Image/series-cover'
      ) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => latestMockReaderProps !== null);

    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/12)',
      xpath: '//body/DocFragment[2]/body/p[12]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.65,
      spineIndex: 64,
      pageIndex: 2,
      pageCount: 5,
    });
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 65);
    expect(latestMockReaderProps?.onRetryDownload).toBeDefined();

    await latestMockReaderProps!.onRetryDownload!();

    await expect(getBooks(server.id)).resolves.toMatchObject([
      expect.objectContaining({ id: seededBook.id, pagesRead: 65 }),
    ]);
  });

  it('recomputes visible catalog progress from reader updates after close', async () => {
    networkConnected = false;
    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => latestMockReaderProps !== null);

    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/10)',
      xpath: '//body/p[10]',
      href: 'ch1.xhtml',
      percentage: 0.45,
      spineIndex: 44,
      pageIndex: 1,
      pageCount: 4,
    });
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 45);
    latestMockReaderProps!.onBack();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    expect(target.textContent).toContain('Continue reading');
    expect(target.textContent).toContain('45%');
    expect(
      target.querySelector('article [role="progressbar"]')?.getAttribute('aria-valuenow'),
    ).toBe('45');
  });

  it('persists the final queued reader location through close and reopen, then ignores a stale reader after a connection switch', async () => {
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    const firstWriteStarted = deferred<void>();
    const releaseFirstWrite = deferred<void>();
    const persistedCfis: string[] = [];
    saveLocalProgressInterceptor = async (original, book, cfi, xpath, percentage, spineIndex) => {
      persistedCfis.push(cfi);
      if (persistedCfis.length === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      await original(book, cfi, xpath, percentage, spineIndex);
    };

    const onServerChange = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://replacement.example') {
        if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') return jsonResponse({ version: '0.8.8' });
        if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem()]);
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload());
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      return jsonResponse({}, 401);
    });

    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(latestMockReaderProps));
    const firstReaderProps = latestMockReaderProps!;
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/4[ch2-p1]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[1]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.5,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 7,
    });
    await firstWriteStarted.promise;
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/10[ch2-p4]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[4]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.5714,
      spineIndex: 1,
      pageIndex: 1,
      pageCount: 7,
    });
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/18[ch2-p8]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[8]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.6428,
      spineIndex: 1,
      pageIndex: 2,
      pageCount: 7,
    });

    latestMockReaderProps!.onBack();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(target.querySelector('[data-mock-reader="true"]')).not.toBeNull();
    releaseFirstWrite.resolve();
    await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

    const finalCfi = 'epubcfi(/6/4!/4/18[ch2-p8]/1:0)';
    expect(persistedCfis).toEqual(['epubcfi(/6/4!/4/4[ch2-p1]/1:0)', finalCfi]);
    await expect(getReadingState(seededBook.id)).resolves.toMatchObject({
      cfi: finalCfi,
      xpath: '//body/DocFragment[2]/body/p[8]',
      percentage: 0.6428,
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(
      () =>
        Boolean(target.querySelector('[data-mock-reader="true"]')) &&
        latestMockReaderProps !== firstReaderProps,
    );
    expect(latestMockReaderProps?.initialCfi).toBe(finalCfi);
    const staleReaderProps = latestMockReaderProps!;
    staleReaderProps.onBack();
    await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const changeServerButton = Array.from(target.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Change server address',
    );
    expect(changeServerButton).toBeDefined();
    changeServerButton!.click();
    flushSync();
    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://replacement.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-server-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedKey).toBe('replacement-server-key');
    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);

    staleReaderProps.onRelocated({
      cfi: 'epubcfi(/6/4!/4/22[stale-after-rotation]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[11]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.8,
      spineIndex: 1,
      pageIndex: 3,
      pageCount: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(persistedCfis).not.toContain('epubcfi(/6/4!/4/22[stale-after-rotation]/1:0)');
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
  });

  it('rotates server identity and isolates queued progress when switching to a different server origin', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const replacementProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://replacement.example') {
        if (url.pathname === '/api/Reader/progress') {
          replacementProgressCalls.push(`${url.origin}${url.pathname}`);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([seriesListItem(0)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(0));
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      // Old server rejects requests immediately without 5xx backoff, keeping queued progress pending
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    );
    expect(changeBtn).toBeDefined();
    changeBtn!.click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://replacement.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-server-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedKey).toBe('replacement-server-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Old-server queued progress and reading state must never be applied to the replacement server
    expect(replacementProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    const replacementBooks = await getBooks(rotatedServer.id);
    expect(replacementBooks[0]?.pagesRead).toBe(0);
  });

  it('verifies catalog identity before reusing queued progress on same-origin subpath updates and rotates when catalog differs', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.7, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const detailGate = deferred<void>();
    const progressPaths: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (
        url.pathname === '/kavita/api/Reader/progress' ||
        url.pathname === '/other/api/Reader/progress'
      ) {
        progressPaths.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      if (url.pathname.endsWith('/api/Account/refresh-account')) {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/kavita/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/kavita/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/kavita/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/kavita/api/Series/series-detail') {
        await detailGate.promise;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/other/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/other/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/other/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Unrelated Replacement Book',
            format: 3,
            pages: 320,
            pagesRead: 0,
          },
        ]);
      }
      if (url.pathname === '/other/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'Unrelated Replacement Book',
                  titleName: 'Unrelated Replacement Book',
                  pages: 320,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      // Root subpath rejects requests immediately without 5xx backoff
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    // 1. Same-origin subpath migration to the SAME Kavita catalog:
    // queued progress must wait until catalog identity is verified, then upload cleanly
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    let urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/kavita';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    // While series-detail is still in flight, queued progress has NOT been sent yet
    expect(progressPaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);

    detailGate.resolve();
    await waitForCondition(() => progressPaths.includes('/kavita/api/Reader/progress'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    // 2. Queue new local progress, then change subpath on the same origin to a DIFFERENT Kavita instance:
    // catalog mismatch rotates server identity and never uploads old-server progress
    const migratedBook = (await getBooks(server.id))[0]!;
    await saveLocalProgress(migratedBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.85, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);
    progressPaths.length = 0;

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/other';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.baseUrl).toBe('https://kavita.example/other');
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressPaths).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
    const otherBooks = await getBooks(rotated.id);
    expect(otherBooks[0]?.title).toBe('Unrelated Replacement Book');
    expect(otherBooks[0]?.pagesRead).toBe(0);
    await expect(getReadingState(`${rotated.id}:1:10`)).resolves.toBeNull();
  });

  it('rotates server namespace and isolates queued progress on same-address key replacement when catalog matches but account identity differs', async () => {
    const accountScopedBook = { ...seededBook, downloadPath: 'books/server-1-1-10.epub' };
    await markDownloaded(
      accountScopedBook.id,
      accountScopedBook.downloadPath!,
      accountScopedBook.fileSize ?? 2048,
    );
    await saveLocalProgress(accountScopedBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const bobProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get('x-api-key');
      if (url.pathname === '/api/Reader/progress') {
        if (key === 'bob-replacement-key') {
          bobProgressCalls.push(url.pathname);
          return new Response(null, { status: 204 });
        }
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (key === 'bob-replacement-key') {
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
        }
        if (url.pathname === '/api/Account/refresh-account') {
          return jsonResponse({ id: 2, username: 'bob' });
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([seriesListItem(0)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(0));
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'bob-replacement-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, nextKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedServer.baseUrl).toBe(server.baseUrl);
    expect(nextKey).toBe('bob-replacement-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Even though Bob's account sees the exact same catalog at the exact same address,
    // Alice's queued progress, reading state, and downloads were isolated and cleaned up.
    expect(bobProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    expect((await getBooks(rotatedServer.id))[0]?.pagesRead).toBe(0);
    expect(clearCoverCacheMock).toHaveBeenCalledWith(server.id);
    expect(clearDownloadedBooksMock).toHaveBeenCalledWith({
      serverId: server.id,
      trackedPaths: ['books/server-1-1-10.epub'],
    });
  });

  it('rejects partially overlapping catalogs during pending gate resolution and rotates namespace without leaking queued progress', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:20',
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'The Dispossessed',
      downloadPath: null,
      downloadStatus: 'none',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.55, 1);

    let initialAttempted = false;
    const progressUploads: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/overlap/api/Reader/progress') {
        progressUploads.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/overlap/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/overlap/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/overlap/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/overlap/api/Series/v2') {
        // Only seededBook is present; secondBook is missing (partial overlap with another Kavita server)
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/overlap/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/overlap';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressUploads).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
  });

  it('waits for WebView online state when native Network reconnects before navigator.onLine flips', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/DocFragment[2]/p[1]', 0.5, 1);

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    const nativePaths: string[] = [];
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        nativePaths.push(url.pathname);
        if (url.pathname === '/api/Reader/progress') {
          return { data: {}, status: 204, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            data: [{ id: 1, name: 'Books', type: 2 }],
            status: 200,
            headers: {},
            url: options.url,
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { data: [seriesListItem(50)], status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { data: seriesDetailPayload(50), status: 200, headers: {}, url: options.url };
        }
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nativePaths).toEqual([]);

    // Native Network plugin reports connected before Chromium flips navigator.onLine to true
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nativePaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);

    // Chromium updates navigator.onLine and dispatches window 'online'
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => nativePaths.includes('/api/Series/v2'));
    expect(nativePaths).toContain('/api/Reader/progress');
  });

  it('recovers from transient native disconnect events when the recheck sees Network.getStatus still active', async () => {
    nativeRuntime.enabled = true;

    let seriesRequests = 0;
    const seriesGate = deferred<HttpResponse>();
    const seriesStarted = deferred<void>();
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Library/libraries') {
          return {
            data: [{ id: 1, name: 'Books', type: 2 }],
            status: 200,
            headers: {},
            url: options.url,
          };
        }
        if (url.pathname === '/api/Series/v2') {
          seriesRequests += 1;
          if (seriesRequests === 1) {
            seriesStarted.resolve();
            return seriesGate.promise;
          }
          return { data: [seriesListItem(0)], status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { data: seriesDetailPayload(0), status: 200, headers: {}, url: options.url };
        }
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    const { target } = await mountLibrary();
    await seriesStarted.promise;

    // Lingering cellular onLost fires connectionType: 'none' while Wi-Fi remains active in getStatus():
    // Library fail-closes immediately and recovers via the scheduled native connectivity recheck.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    seriesGate.resolve({
      data: [seriesListItem(0)],
      status: 200,
      headers: {},
      url: `${server.baseUrl}/api/Series/v2`,
    });

    await waitForCondition(
      () =>
        seriesRequests >= 2 &&
        !target.textContent?.includes('No network connection. Showing your saved library.'),
    );

    // Real disconnect where getStatus() also reports connectionType: 'none' stays offline past recheck
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('No network connection. Showing your saved library.')),
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(target.textContent).toContain('No network connection. Showing your saved library.');
  });

  it('retries syncProgress when a reconnect arrives while an earlier syncWork is unwinding getSyncStatus', async () => {
    let allowUpload = false;
    let uploaded = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        if (!allowUpload) {
          throw new TypeError('Failed to fetch');
        }
        uploaded = true;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(45)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(45));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.45, 1);

    // Hold getSyncStatus inside runProgressSync's finally block after an upload attempt drops offline
    const unwindStarted = deferred<void>();
    const releaseUnwind = deferred<void>();
    nativeRuntime.getSyncStatusGate = async () => {
      unwindStarted.resolve();
      await releaseUnwind.promise;
    };

    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await unwindStarted.promise;

    // Network drops and reconnects while the failed syncWork is still unwinding getSyncStatus
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    nativeRuntime.getSyncStatusGate = null;
    allowUpload = true;
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(uploaded).toBe(false);

    // Release the unwinding syncWork; queued reconnect retry immediately flushes progress
    releaseUnwind.resolve();
    await waitForCondition(() => uploaded);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('coalesces cold-start native connectivity checks into a single Network.getStatus seed', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    const statusGate = deferred<{ connected: boolean; connectionType: 'wifi' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => statusGate.promise);

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(25)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(25) };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const mountPromise = mountLibrary();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 1);
    const concurrentCheckA = isNativeNetworkConnected();
    const concurrentCheckB = isNativeNetworkConnected();

    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    statusGate.resolve({ connected: true, connectionType: 'wifi' });
    await expect(Promise.all([concurrentCheckA, concurrentCheckB])).resolves.toEqual([true, true]);

    const { target } = await mountPromise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    expect(Network.getStatus).toHaveBeenCalledTimes(1);
  });

  it('performs zero warm Network.getStatus calls across native detail batches, redirects, refreshes, and open probes', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.4, 1);

    const tenSeries = Array.from({ length: 10 }, (_, index) => ({
      id: index + 1,
      libraryId: 1,
      name: index === 0 ? seededBook.title : `Volume ${index + 1}`,
      format: 3,
      pages: 100,
      pagesRead: index === 0 ? 40 : 0,
    }));

    let seriesPageCalls = 0;
    let progressProbeCalls = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          seriesPageCalls += 1;
          return {
            status: 307,
            headers: { Location: `/api/Series/v2/?${url.searchParams.toString()}` },
            url: options.url,
            data: '',
          };
        }
        if (url.pathname === '/api/Series/v2/') {
          return { status: 200, headers: {}, url: options.url, data: tenSeries };
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          if (seriesId === 9) {
            return {
              status: 302,
              headers: { Location: `/api/Series/series-detail/?seriesId=${seriesId}` },
              url: options.url,
              data: '',
            };
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  id: seriesId,
                  chapters: [
                    {
                      id: seriesId === 1 ? 10 : 100 + seriesId,
                      volumeId: seriesId,
                      title: seriesId === 1 ? seededBook.title : `Volume ${seriesId}`,
                      titleName: seriesId === 1 ? seededBook.title : `Volume ${seriesId}`,
                      pages: 100,
                      pagesRead: seriesId === 1 ? 40 : 0,
                      format: 3,
                      files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (url.pathname === '/api/Series/series-detail/') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  id: seriesId,
                  chapters: [
                    {
                      id: 100 + seriesId,
                      volumeId: seriesId,
                      title: `Volume ${seriesId}`,
                      titleName: `Volume ${seriesId}`,
                      pages: 100,
                      pagesRead: 0,
                      format: 3,
                      files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          progressProbeCalls += 1;
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 40,
              bookScrollId: '//body/p[4]',
              lastModifiedUtc: '2026-09-08T00:00:00.000Z',
            },
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(async () => (await getBooks(server.id)).length === 10);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(seriesPageCalls).toBe(1);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Trigger a warm manual catalog refresh across both 8-item and 2-item batches plus redirects.
    const refreshButton = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
    expect(refreshButton).not.toBeNull();
    refreshButton!.click();
    flushSync();
    await waitForCondition(() => seriesPageCalls === 2);
    await waitForCondition(() => !refreshButton!.disabled);

    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Open the downloaded book to run checkOpenProgress (networkAvailable + getProgress).
    const openGate = deferred<{ relativePath: string; webViewUrl: string }>();
    verifyDownloadedEpubMock.mockImplementationOnce(() => openGate.promise);
    const openButton = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${seededBook.id}"] [data-book-open]`,
    );
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();
    await waitForCondition(() => progressProbeCalls === 1);

    expect(Network.getStatus).toHaveBeenCalledTimes(1);
  });

  it('blocks native requests on networkStatusChange disconnects and guards pending cold seeds without warm getStatus calls', async () => {
    nativeRuntime.enabled = true;
    const statusGate = deferred<{ connected: boolean; connectionType: 'wifi' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => statusGate.promise);

    const stalledSeriesGate = deferred<void>();
    let nativeHttpCalls = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        nativeHttpCalls += 1;
        const url = new URL(options.url);
        if (url.pathname === '/api/Library/libraries') {
          await stalledSeriesGate.promise;
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          await stalledSeriesGate.promise;
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const mountPromise = mountLibrary();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 1);

    // Disconnect arrives while initial Network.getStatus seed is still pending: synchronously commits offline state.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    statusGate.resolve({ connected: true, connectionType: 'wifi' });

    const { target } = await mountPromise;
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('No network connection. Showing your saved library.')),
    );
    expect(nativeHttpCalls).toBe(0);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Reconnect via event confirms live connectivity once and starts catalog refresh with 0 warm getStatus calls.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() => nativeHttpCalls === 1);
    expect(Network.getStatus).toHaveBeenCalledTimes(2);

    // Disconnect again synchronously aborts refresh and blocks queued background syncs from touching CapacitorHttp.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/9)', '//body/p[9]', 0.6, 1);
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(nativeHttpCalls).toBe(1);
    expect(Network.getStatus).toHaveBeenCalledTimes(2);
    expect((await getPendingSync(server.id)).length).toBe(1);
  });

  it('supports unvalidated LAN Wi-Fi with zero warm getStatus calls, confirms untyped loss hints, and recovers after connectionType none via 300ms recheck', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/3)', '//body/p[3]', 0.3, 1);

    // Android reports connected: false, connectionType: 'wifi' on LAN-only Wi-Fi without internet validation.
    vi.mocked(Network.getStatus).mockImplementation(async () => ({
      connected: false,
      connectionType: 'wifi',
    }));

    const holdDetail = deferred<void>();
    let detailCalls = 0;
    let progressUploads = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          progressUploads += 1;
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(30)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          detailCalls += 1;
          await holdDetail.promise;
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(30) };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => detailCalls === 1 && progressUploads === 1);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // 1) Untyped loss hint ({ connected: false }) confirms live LAN Wi-Fi immediately without aborting holdDetail.
    for (const listener of networkListeners) {
      listener({ connected: false } as unknown as { connected: boolean; connectionType: string });
    }
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 2);
    expect(target.textContent).not.toContain('No network connection.');

    holdDetail.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 2) Spurious Android onLost(cellular) ({ connected: false, connectionType: 'none' }) gates offline immediately
    // and then recovers automatically via the 300ms settle recheck when LAN Wi-Fi remains active.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/5)', '//body/p[5]', 0.5, 1);
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    expect(target.textContent).toContain('No network connection. Showing your saved library.');

    await waitForCondition(() => progressUploads === 2);
    await waitForCondition(() => detailCalls === 2);
    await waitForCondition(
      () =>
        !target.querySelector('[role="status"]')?.textContent?.includes('No network connection.'),
    );
    expect(Network.getStatus).toHaveBeenCalledTimes(3);

    // 3) Window 'offline' racing an in-flight disconnect probe does not drop the 'none' snapshot,
    // and window 'online' probes live Network.getStatus before reconnecting on unvalidated LAN Wi-Fi.
    const disconnectProbe = deferred<{ connected: boolean; connectionType: 'none' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => disconnectProbe.promise);
    const pendingProbe = probeNativeNetworkStatus({ suspectDisconnect: true });

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    disconnectProbe.resolve({ connected: false, connectionType: 'none' });
    await expect(pendingProbe).resolves.toEqual({
      connected: false,
      connectionType: 'none',
      active: false,
    });

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/7)', '//body/p[7]', 0.7, 1);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
    await waitForCondition(() => progressUploads === 3);
    expect((await getPendingSync(server.id)).length).toBe(0);
  });

  it.each(['in-order', 'out-of-order'] as const)(
    'schedules one reconnect refresh across overlapping Wi-Fi-to-cellular handover probes (%s) and rejects pre-disconnect probes',
    async (resolutionOrder) => {
      nativeRuntime.enabled = true;
      vi.mocked(Network.getStatus).mockImplementation(async () => ({
        connected: false,
        connectionType: 'wifi',
      }));

      let failWire = true;
      let seriesCalls = 0;
      vi.mocked(CapacitorHttp.request).mockImplementation(
        async (options: HttpOptions): Promise<HttpResponse> => {
          const url = new URL(options.url);
          if (url.pathname === '/api/Library/libraries') {
            return {
              status: 200,
              headers: {},
              url: options.url,
              data: [{ id: 1, name: 'Books', type: 2 }],
            };
          }
          if (url.pathname === '/api/Series/v2') {
            seriesCalls += 1;
            if (failWire) throw new Error('Wi-Fi route unreachable');
            return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
          }
          if (url.pathname === '/api/Series/series-detail') {
            return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
          }
          return { status: 200, headers: {}, url: options.url, data: {} };
        },
      );

      const { target } = await mountLibrary();
      await waitForCondition(() => seriesCalls === 1);
      await waitForCondition(() =>
        Boolean(target.textContent?.includes('Kavita could not be reached.')),
      );

      // Kavita is now marked unreachable on dead/unvalidated Wi-Fi; trigger two overlapping handover events.
      failWire = false;
      const probeWifi = deferred<{ connected: boolean; connectionType: 'wifi' }>();
      const probeCellular = deferred<{ connected: boolean; connectionType: 'cellular' }>();
      vi.mocked(Network.getStatus)
        .mockImplementationOnce(() => probeWifi.promise)
        .mockImplementationOnce(() => probeCellular.promise);

      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'wifi' });
        listener({ connected: true, connectionType: 'cellular' });
      }

      if (resolutionOrder === 'in-order') {
        probeWifi.resolve({ connected: false, connectionType: 'wifi' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(seriesCalls).toBe(1);
        probeCellular.resolve({ connected: true, connectionType: 'cellular' });
      } else {
        probeCellular.resolve({ connected: true, connectionType: 'cellular' });
        await waitForCondition(() => seriesCalls === 2);
        probeWifi.resolve({ connected: false, connectionType: 'wifi' });
      }

      await waitForCondition(() => seriesCalls === 2);
      await waitForCondition(
        () =>
          !target
            .querySelector('[role="status"]')
            ?.textContent?.includes('Kavita could not be reached.'),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(seriesCalls).toBe(2);

      // Start a stale before-disconnect probe across a full disconnect + reconnect cycle and verify it is rejected afterward.
      const stalePreDisconnect = deferred<{ connected: boolean; connectionType: 'wifi' }>();
      vi.mocked(Network.getStatus)
        .mockImplementationOnce(() => stalePreDisconnect.promise)
        .mockResolvedValueOnce({ connected: true, connectionType: 'cellular' });

      const stalePromise = probeNativeNetworkStatus();
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }
      await waitForCondition(() =>
        Boolean(
          target
            .querySelector('[role="status"]')
            ?.textContent?.includes('No network connection. Showing your saved library.'),
        ),
      );
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'cellular' });
      }
      await waitForCondition(() => seriesCalls === 3);

      stalePreDisconnect.resolve({ connected: false, connectionType: 'wifi' });
      await expect(stalePromise).resolves.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seriesCalls).toBe(3);
    },
  );

  it('bounds manual reader sync to disconnect generation, skips markSyncFailure on stopped flushes, and preserves kavitaUnreachable on empty flushes', async () => {
    nativeRuntime.enabled = true;
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:11',
      seriesId: 2,
      volumeId: 2,
      chapterId: 11,
      title: 'Worlds of Exile and Illusion',
      downloadPath: 'books/book-2.epub',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    let failSeries = false;
    let holdFirstUpload = false;
    const firstUploadStarted = deferred<void>();
    const releaseFirstUpload = deferred<void>();
    let uploadedChapterIds: number[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          if (failSeries) throw new Error('Server unreachable');
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [
              seriesListItem(0),
              { id: 2, libraryId: 1, name: secondBook.title, format: 3, pages: 100, pagesRead: 0 },
            ],
          };
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          return {
            status: 200,
            headers: {},
            url: options.url,
            data:
              seriesId === 1
                ? seriesDetailPayload(0)
                : {
                    volumes: [
                      {
                        id: 2,
                        chapters: [
                          {
                            id: 11,
                            volumeId: 2,
                            title: secondBook.title,
                            titleName: secondBook.title,
                            pages: 100,
                            pagesRead: 0,
                            format: 3,
                            files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                          },
                        ],
                      },
                    ],
                  },
          };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          const bodyData = options.data as { chapterId?: number } | undefined;
          const chapterId = Number(bodyData?.chapterId ?? 0);
          if (holdFirstUpload) {
            holdFirstUpload = false;
            firstUploadStarted.resolve();
            await releaseFirstUpload.promise;
          }
          uploadedChapterIds.push(chapterId);
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1) Success-only reachability: fail a manual refresh so kavitaUnreachable = true, then trigger
    // an empty background sync (0 uploads) and verify the unreachable banner stays intact.
    failSeries = true;
    const refreshButton = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
    expect(refreshButton).not.toBeNull();
    refreshButton!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita could not be reached.')),
    );
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(target.textContent).toContain('Kavita could not be reached.');

    // Recover reachability via open-book progress probe and mount Reader.
    failSeries = false;
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();
    await waitForCondition(() => latestReaderProps?.onSyncLatest !== undefined);
    expect(target.textContent).not.toContain('Kavita could not be reached.');

    // 2) Queue two local progress updates, start manual reader sync, hold item 1 across disconnect + reconnect.
    uploadedChapterIds = [];
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.4, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/6)', '//body/p[6]', 0.6, 1);
    holdFirstUpload = true;

    const manualSyncPromise = latestReaderProps!.onSyncLatest!(true);
    await firstUploadStarted.promise;

    // Disconnect while item 1 is mid-flight -> item 2 must NOT be marked failed.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length >= 2);

    // Reconnect while item 1 is STILL settling -> cellular settles after 300ms and records pendingReconnectSync instead of riding generation 0.
    networkConnected = true;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await waitForCondition(() => getSettledNativeTransportGeneration() !== null, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 15));

    const pendingBeforeRelease = await getPendingSync(server.id);
    expect(pendingBeforeRelease).toHaveLength(2);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 2,
      failedCount: 0,
      lastError: null,
    });

    // Release item 1 -> manual sync from generation 0 rejects cleanly, and generation 1 flushes item 2!
    releaseFirstUpload.resolve();
    await expect(manualSyncPromise).rejects.toThrow(
      'Reading progress is saved here and still waiting to upload.',
    );
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
    });
    expect(uploadedChapterIds).toEqual([10, 11]);
  });

  it('requires one settled transport generation across window events, background sync, manual probes, and redirect hops during positive-then-disconnect blips', async () => {
    nativeRuntime.enabled = true;
    networkConnected = true;
    await reconcileBooks(server.id, [seededBook]);

    const seenPaths: string[] = [];
    let redirectNextUpload = true;

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        seenPaths.push(url.pathname);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          if (redirectNextUpload) {
            redirectNextUpload = false;
            // Drop transport mid-redirect while Network.getStatus() is still transiently positive.
            for (const listener of networkListeners) {
              listener({ connected: false } as never);
            }
            return {
              status: 307,
              headers: { Location: '/api/Reader/progress?redirected=1' },
              url: options.url,
              data: '',
            };
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]')!;
    openButton.click();
    flushSync();
    await waitForCondition(() => latestReaderProps?.onSyncLatest !== undefined);

    // 1) Start an upload on settled generation 1 whose 307 hop triggers an untyped disconnect hint
    // while Network.getStatus() still transiently reports connected Wi-Fi.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.25, 0);
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });
    seenPaths.length = 0;

    await expect(latestReaderProps!.onSyncLatest!(true)).rejects.toThrow(
      'Reading progress is saved here and still waiting to upload.',
    );
    // Hop 1 ran, hop 2 was blocked before sending an authenticated follow-up request, and attempt_count stayed 0.
    expect(seenPaths).toEqual(['/api/Reader/progress']);
    expect(await getPendingSync(server.id)).toHaveLength(1);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });

    // 2) Before the 300ms settle window finishes, fire transient positive reconnect signals across
    // networkStatusChange, window 'online', appStateChange background sync, and manual reader sync,
    // while Network.getStatus() STILL returns connected: true.
    seenPaths.length = 0;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await expect(probeNativeNetworkStatus()).resolves.toBeNull();
    await expect(latestReaderProps!.onSyncLatest!(true)).rejects.toThrow(
      'Kavita is unavailable. Your reading position is saved here.',
    );
    expect(seenPaths).toEqual([]);

    // Now the subsequent disconnect settles before the 300ms handoff window completes.
    networkConnected = false;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await new Promise((resolve) => setTimeout(resolve, NATIVE_NETWORK_SETTLE_DELAY_MS + 40));
    expect(seenPaths).toEqual([]);
    expect(await getPendingSync(server.id)).toHaveLength(1);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });

    // 3) Cellular handoff arriving while a disconnect check is still pending sends zero requests
    // before the 300ms settle check completes, then automatically uploads + refreshes once settled.
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    networkConnected = true;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seenPaths).toEqual([]);

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0, 2_000);
    expect(seenPaths).toContain('/api/Reader/progress');
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
    });
  });

  it('reconciles reachability transitions across active transport handoffs, sticky auth/invalid-response banners, server outage recovery, and open progress probe failures', async () => {
    nativeRuntime.enabled = true;
    networkConnected = true;
    await reconcileBooks(server.id, [seededBook]);
    await setPreference('syncFurthest', 'true');

    let seriesMode: 'ok' | 'auth' | 'invalid' | 'server' = 'ok';
    let getProgressMode: 'ok' | 'fail' = 'ok';
    const seenPaths: string[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        seenPaths.push(url.pathname);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          if (seriesMode === 'auth') {
            return { status: 401, headers: {}, url: options.url, data: '' };
          }
          if (seriesMode === 'invalid') {
            return { status: 200, headers: {}, url: options.url, data: { unexpected: true } };
          }
          if (seriesMode === 'server') {
            return { status: 500, headers: {}, url: options.url, data: '' };
          }
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          if (getProgressMode === 'fail') {
            return { status: 500, headers: {}, url: options.url, data: '' };
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    vi.mocked(cacheCover).mockRejectedValue(new Error('cover unavailable'));
    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1) Active-to-active Wi-Fi -> cellular handoff flushes queued progress without starting a catalog refresh.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.3, 0);
    seenPaths.length = 0;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0, 2_000);
    expect(seenPaths).toEqual(['/api/Reader/progress']);

    // 2) Sticky authentication banner survives a successful open getProgress probe (markKavitaReachable).
    const refreshButton = () =>
      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!;
    seriesMode = 'auth';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita rejected the saved auth key.')),
    );

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).toContain('Kavita rejected the saved auth key.');

    // 3) Sticky invalid-response banner also survives markKavitaReachable on open.
    seriesMode = 'invalid';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita returned an unexpected catalog response.')),
    );
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).toContain('Kavita returned an unexpected catalog response.');

    // 4) Server 500 outage banner clears and reloads missing covers when Kavita I/O succeeds.
    vi.mocked(cacheCover).mockRejectedValue(new Error('cover unavailable'));
    seriesMode = 'server';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita returned HTTP 500 while refreshing.')),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    vi.mocked(cacheCover).mockImplementation(async () => 'cover');
    const coverCallsBeforeRecovery = vi.mocked(cacheCover).mock.calls.length;
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).not.toContain('Kavita returned HTTP 500 while refreshing.');
    await waitForCondition(
      () => vi.mocked(cacheCover).mock.calls.length > coverCallsBeforeRecovery,
    );

    // 5) With syncFurthest enabled and local progress ahead of server, failing getProgress opens local
    // progress WITHOUT firing an unconfirmed pendingAutoSync upload.
    expect(await getPendingSync(server.id)).toHaveLength(0);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/30)', '//body/p[30]', 0.75, 0);
    getProgressMode = 'fail';
    seenPaths.length = 0;

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(seenPaths.length).toBeGreaterThan(0);
    expect(seenPaths.every((path) => path === '/api/Reader/get-progress')).toBe(true);
    expect(await getPendingSync(server.id)).toHaveLength(1);
  });

  it('preserves the final CFI and progress across rapid page turns, viewport resize, stale relocations, and interleaved progress flushes', async () => {
    readerMocks.useRealSession(true);
    epubMocks.reset();

    const readerResizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      private isReaderViewport = false;
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element): void {
        if (element.classList.contains('reader-viewport') && !this.isReaderViewport) {
          this.isReaderViewport = true;
          readerResizeCallbacks.push(this.callback);
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const cfiOpen = 'epubcfi(/6/2!/4/2/1:0)';
    const cfiCh1Page2 = 'epubcfi(/6/2!/4/6/1:0)';
    const cfiCh2Page1 = 'epubcfi(/6/4!/4/2/1:0)';
    const cfiCh2Page2 = 'epubcfi(/6/4!/4/8/1:0)';
    const cfiFinal = 'epubcfi(/6/6!/4/12/1:0)';

    const makeEpubLoc = (
      cfi: string,
      href: string,
      index: number,
      page: number,
      total = 4,
    ): Location =>
      ({
        start: {
          cfi,
          href,
          index,
          percentage: (page - 1) / total,
          displayed: { page, total },
        },
      }) as Location;

    const paragraphForCfi = (cfi: string): Range => {
      const doc = document.implementation.createHTMLDocument('epub');
      const count = cfi === cfiFinal ? 6 : cfi === cfiCh2Page2 ? 4 : 1;
      let targetEl: HTMLElement = doc.body;
      for (let idx = 1; idx <= count; idx += 1) {
        const p = doc.createElement('p');
        p.textContent = `Paragraph ${idx}`;
        doc.body.append(p);
        targetEl = p;
      }
      const range = doc.createRange();
      range.selectNodeContents(targetEl);
      return range;
    };
    epubMocks.rendition.getRange.mockImplementation((cfi: string) => paragraphForCfi(cfi));

    let liveLocation = makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4);
    epubMocks.rendition.currentLocation.mockImplementation(() => liveLocation);

    const uploadedPayloads: Array<{ pageNum?: number; bookScrollId?: string | null }> = [];
    const firstUploadStarted = deferred<void>();
    const firstUploadGate = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          pageNum?: number;
          bookScrollId?: string | null;
        };
        uploadedPayloads.push(body);
        if (uploadedPayloads.length === 1) {
          firstUploadStarted.resolve();
          await firstUploadGate.promise;
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        const latest = uploadedPayloads.at(-1);
        return jsonResponse({
          pageNum: latest?.pageNum ?? 0,
          bookScrollId: latest?.bookScrollId ?? null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    const getRelocated = () => {
      const handler = epubMocks.rendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
      if (typeof handler !== 'function') throw new Error('Expected relocated listener');
      return handler as (loc: Location) => void;
    };
    await waitForCondition(() =>
      epubMocks.rendition.on.mock.calls.some(([name]) => name === 'relocated'),
    );
    const emitRelocated = getRelocated();

    // Settle initial restore location on chapter 1 page 1.
    epubMocks.rendition.location = liveLocation;
    emitRelocated(liveLocation);

    // Queue 4 rapid forward page turns across chapters:
    // 1) ch1 page 1 -> ch1 page 2 (records spineIndex 0, arms 2,500 ms timer)
    // 2) ch1 page 2 -> ch2 page 1 (spineIndex 0 -> 1 triggers immediate chapter-change progress flush)
    // 3) ch2 page 1 -> ch2 page 2 (settles eagerly before RAF, followed by immediate viewport resize)
    // 4) ch2 page 2 -> ch3 page 4 (final position)
    epubMocks.rendition.next
      .mockImplementationOnce(async () => {
        liveLocation = makeEpubLoc(cfiCh1Page2, 'ch1.xhtml', 0, 2, 4);
      })
      .mockImplementationOnce(async () => {
        liveLocation = makeEpubLoc(cfiCh2Page1, 'ch2.xhtml', 1, 1, 4);
      })
      .mockImplementationOnce(async () => {
        liveLocation = makeEpubLoc(cfiCh2Page2, 'ch2.xhtml', 1, 2, 4);
      })
      .mockImplementationOnce(async () => {
        liveLocation = makeEpubLoc(cfiFinal, 'ch3.xhtml', 2, 4, 4);
      });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await waitForCondition(async () => (await getReadingState(seededBook.id))?.cfi === cfiCh1Page2);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await firstUploadStarted.promise;

    // While upload #1 is in flight, turn to ch2 page 2 and immediately resize the viewport before RAF fires.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await waitForCondition(async () => (await getReadingState(seededBook.id))?.cfi === cfiCh2Page2);

    let cfiSeenDuringResize: string | undefined;
    epubMocks.rendition.resize.mockImplementationOnce(() => {
      cfiSeenDuringResize = epubMocks.rendition.location?.start.cfi;
      emitRelocated(liveLocation);
    });
    for (const callback of readerResizeCallbacks) {
      callback(
        [{ contentRect: { width: 520, height: 740 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }
    expect(cfiSeenDuringResize).toBe(cfiCh2Page2);

    // Fire stale delayed RAF relocations from earlier positions while upload #1 is still in flight.
    epubMocks.rendition.location = makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4);
    emitRelocated(makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4));
    epubMocks.rendition.location = makeEpubLoc(cfiCh1Page2, 'ch1.xhtml', 0, 2, 4);
    emitRelocated(makeEpubLoc(cfiCh1Page2, 'ch1.xhtml', 0, 2, 4));
    epubMocks.rendition.location = makeEpubLoc(cfiCh2Page1, 'ch2.xhtml', 1, 1, 4);
    emitRelocated(makeEpubLoc(cfiCh2Page1, 'ch2.xhtml', 1, 1, 4));

    // Advance to the final chapter/page and fire another stale relocation right afterward.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await waitForCondition(async () => (await getReadingState(seededBook.id))?.cfi === cfiFinal);
    epubMocks.rendition.location = makeEpubLoc(cfiCh2Page2, 'ch2.xhtml', 1, 2, 4);
    emitRelocated(makeEpubLoc(cfiCh2Page2, 'ch2.xhtml', 1, 2, 4));

    // Release the in-flight chapter upload; coordinator replays a follow-up sync with the final state.
    firstUploadGate.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    // Close the reader and verify both persisted local state and final uploaded Kavita progress match cfiFinal.
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    const finalState = await getReadingState(seededBook.id);
    // ch3 (index 2 of 3) page 4 of 4 => (2 + 3/4) / 3 = 11/12
    expect(finalState).toEqual(
      expect.objectContaining({
        cfi: cfiFinal,
        xpath: '//body/DocFragment[3]/body/p[6]',
        pendingSync: false,
      }),
    );
    expect(finalState?.percentage).toBeCloseTo(11 / 12, 5);
    expect(uploadedPayloads.at(-1)).toEqual(
      expect.objectContaining({
        bookScrollId: '//body/DocFragment[3]/body/p[6]',
        pageNum: 3,
      }),
    );

    // Re-opening the book restores the exact final CFI rather than any stale relocation.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => readerMocks.getLastOpenedCfi() === cfiFinal);
    expect(readerMocks.getLastOpenedCfi()).toBe(cfiFinal);
  });

  it('prevents overlapping rapid turns, coalesced appearance slider reflows, and direct resize gaps from overwriting the final CFI or uploaded progress', async () => {
    readerMocks.useRealSession(true);
    epubMocks.reset();

    const cfiOpen = 'epubcfi(/6/2!/4/2/1:0)';
    const cfiTurn1 = 'epubcfi(/6/2!/4/6/1:0)';
    const cfiTurn2 = 'epubcfi(/6/4!/4/10/1:0)';
    const cfiReflowed = 'epubcfi(/6/4!/4/10/1:16)';

    const makeEpubLoc = (
      cfi: string,
      href: string,
      index: number,
      page: number,
      total = 4,
    ): Location =>
      ({
        start: {
          cfi,
          href,
          index,
          percentage: (page - 1) / total,
          displayed: { page, total },
        },
      }) as Location;

    epubMocks.rendition.getRange.mockImplementation((cfi: string) => {
      const doc = document.implementation.createHTMLDocument('epub');
      const count = cfi === cfiTurn2 || cfi === cfiReflowed ? 5 : cfi === cfiTurn1 ? 3 : 1;
      let targetEl: HTMLElement = doc.body;
      for (let idx = 1; idx <= count; idx += 1) {
        const p = doc.createElement('p');
        p.textContent = `Paragraph ${idx}`;
        doc.body.append(p);
        targetEl = p;
      }
      const range = doc.createRange();
      range.selectNodeContents(targetEl);
      return range;
    });

    const expandableRendition = epubMocks.rendition as typeof epubMocks.rendition & {
      views?: () => Array<{ displayed: boolean }>;
    };
    let displayedViews: Array<{ displayed: boolean }> = [{ displayed: true }];
    expandableRendition.views = () => displayedViews;

    let liveLocation: Location | undefined = makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4);
    epubMocks.rendition.currentLocation.mockImplementation(() => liveLocation);

    const uploadedPayloads: Array<{ pageNum?: number; bookScrollId?: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadedPayloads.push(
          JSON.parse(String(init?.body ?? '{}')) as {
            pageNum?: number;
            bookScrollId?: string | null;
          },
        );
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        const latest = uploadedPayloads.at(-1);
        return jsonResponse({
          pageNum: latest?.pageNum ?? 0,
          bookScrollId: latest?.bookScrollId ?? null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') return jsonResponse(seriesDetailPayload(0));
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    try {
      const { target } = await mountLibrary();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      await waitForCondition(() =>
        epubMocks.rendition.on.mock.calls.some(([name]) => name === 'relocated'),
      );

      const emitRelocated = epubMocks.rendition.on.mock.calls.find(
        ([name]) => name === 'relocated',
      )?.[1] as (loc: Location) => void;
      const emitResized = epubMocks.rendition.on.mock.calls.find(
        ([name]) => name === 'resized',
      )?.[1] as () => void;

      epubMocks.rendition.location = liveLocation;
      emitRelocated(liveLocation!);

      // Queue two overlapping rapid turns: Turn 1 (ch1 p1 -> ch1 p2) emits relocated mid-flight while Turn 2
      // (ch1 p2 -> ch2 p3) is still awaiting async chapter load.
      const turn1Gate = deferred<void>();
      const turn2Gate = deferred<void>();
      epubMocks.rendition.next
        .mockImplementationOnce(async () => {
          await turn1Gate.promise;
          liveLocation = makeEpubLoc(cfiTurn1, 'ch1.xhtml', 0, 2, 4);
        })
        .mockImplementationOnce(async () => {
          await turn2Gate.promise;
          liveLocation = makeEpubLoc(cfiTurn2, 'ch2.xhtml', 1, 3, 4);
        });

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));

      turn1Gate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Intermediate relocated from Turn 1 arrives while Turn 2 is still in flight.
      epubMocks.rendition.location = makeEpubLoc(cfiTurn1, 'ch1.xhtml', 0, 2, 4);
      emitRelocated(makeEpubLoc(cfiTurn1, 'ch1.xhtml', 0, 2, 4));

      // Trigger a coalesced font-size slider input while Turn 2 is still pending, then resolve Turn 2.
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
      flushSync();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      flushSync();
      const sizeSlider = target.querySelector<HTMLInputElement>(
        'input[type="range"][aria-label="Text size"]',
      )!;
      sizeSlider.value = '22';
      sizeSlider.dispatchEvent(new Event('input', { bubbles: true }));
      target.querySelector<HTMLElement>('.reader-panel-backdrop')!.click();
      flushSync();

      turn2Gate.resolve();
      await waitForCondition(async () => (await getReadingState(seededBook.id))?.cfi === cfiTurn2);

      // Simulate a direct EPUB.js orientation resize emptying views, followed by stale RAFs in the empty-view gap.
      displayedViews = [];
      liveLocation = undefined;
      emitResized();
      epubMocks.rendition.location = makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4);
      emitRelocated(makeEpubLoc(cfiOpen, 'ch1.xhtml', 0, 1, 4));
      epubMocks.rendition.location = makeEpubLoc(cfiTurn1, 'ch1.xhtml', 0, 2, 4);
      emitRelocated(makeEpubLoc(cfiTurn1, 'ch1.xhtml', 0, 2, 4));

      // Complete the resized view display at cfiReflowed (restore origin — does not overwrite user progress with stale data,
      // while passive restore leaves the saved navigation progress intact or updates cleanly on exit).
      displayedViews = [{ displayed: true }];
      liveLocation = makeEpubLoc(cfiReflowed, 'ch2.xhtml', 1, 3, 4);
      epubMocks.rendition.location = liveLocation;
      emitRelocated(liveLocation);

      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      const saved = await getReadingState(seededBook.id);
      expect(saved).toEqual(
        expect.objectContaining({
          cfi: cfiTurn2,
          xpath: '//body/DocFragment[2]/body/p[5]',
          pendingSync: false,
        }),
      );
      expect(uploadedPayloads.at(-1)).toEqual(
        expect.objectContaining({
          bookScrollId: '//body/DocFragment[2]/body/p[5]',
          pageNum: 2,
        }),
      );
    } finally {
      delete expandableRendition.views;
    }
  });

  it('holds network uploads for a book whose chapter-boundary local save failed when an older revision is queued, until retry succeeds', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Tombs of Atuan',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    const uploadedPayloads: Array<{
      chapterId?: number;
      pageNum?: number;
      bookScrollId?: string | null;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadedPayloads.push(
          JSON.parse(String(init?.body ?? '{}')) as {
            chapterId?: number;
            pageNum?: number;
            bookScrollId?: string | null;
          },
        );
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({ pageNum: 0, bookScrollId: null });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                ...seriesDetailPayload(0).volumes[0]!.chapters,
                {
                  id: 11,
                  volumeId: 1,
                  title: secondBook.title,
                  titleName: secondBook.title,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    // Open seededBook in Reader and persist a Chapter 1 relocation into sync_queue (2,500ms timer armed, not uploaded yet)
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${seededBook.id}"] [data-book-open]`)!
      .click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/2!/4/4/1:0)',
      xpath: '//body/DocFragment[1]/body/p[2]',
      href: 'ch1.xhtml',
      percentage: 0.12,
      spineIndex: 0,
      pageIndex: 1,
      pageCount: 5,
    });
    await waitForCondition(
      async () => (await getReadingState(seededBook.id))?.cfi === 'epubcfi(/6/2!/4/4/1:0)',
    );
    expect((await getPendingSync(server.id)).map((item) => item.bookId)).toEqual([seededBook.id]);
    expect(uploadedPayloads).toEqual([]);

    // Also queue a local revision for an unaffected secondBook
    const saveLocalMock = vi.mocked(DatabaseModule.saveLocalProgress);
    const baseSaveLocal = saveLocalMock.getMockImplementation()!;
    await baseSaveLocal(
      secondBook,
      'epubcfi(/6/4!/4/2/1:0)',
      '//body/DocFragment[2]/body/p[1]',
      0.25,
      25,
    );
    expect((await getPendingSync(server.id)).length).toBe(2);

    // Inject storage failure for seededBook right before crossing the chapter boundary to Chapter 2
    let failSeededSave = true;
    saveLocalMock.mockImplementation(async (targetBook, ...rest) => {
      if (failSeededSave && targetBook.id === seededBook.id) {
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      return baseSaveLocal(targetBook, ...rest);
    });

    // Crossing spineIndex 0 -> 1 triggers immediate chapter-boundary sync while Chapter 1 is still in sync_queue
    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/4!/4/8/1:0)',
      xpath: '//body/DocFragment[2]/body/p[4]',
      href: 'ch2.xhtml',
      percentage: 0.35,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 5,
    });

    // Unaffected secondBook uploads, while seededBook's older Chapter 1 revision in sync_queue is held (zero uploads for chapterId 10)
    await waitForCondition(() => uploadedPayloads.some((p) => p.chapterId === 11));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(uploadedPayloads.filter((p) => p.chapterId === 10)).toEqual([]);

    // Pausing and attempting to close Reader while saveLocalProgress still fails keeps Reader open with storage error banner and holds seededBook without uploading Chapter 1
    for (const listener of appStateListeners) listener({ isActive: false });
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();

    await waitForCondition(() =>
      Boolean(target.querySelector('[data-banner="reader-local-progress-error"]')),
    );
    expect(target.querySelector('[data-book-open]')).toBeNull();
    expect(uploadedPayloads.filter((p) => p.chapterId === 10)).toEqual([]);

    // Restore local storage and close Reader: held Chapter 2 save succeeds, Reader closes cleanly, and Chapter 2 uploads (never stale Chapter 1)
    failSeededSave = false;
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    await waitForCondition(() => uploadedPayloads.some((p) => p.chapterId === 10));
    expect(uploadedPayloads.filter((p) => p.chapterId === 10)).toEqual([
      expect.objectContaining({
        chapterId: 10,
        pageNum: 2,
        bookScrollId: '//body/DocFragment[2]/body/p[4]',
      }),
    ]);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect((await getReadingState(seededBook.id))?.cfi).toBe('epubcfi(/6/4!/4/8/1:0)');
  });

  it('serializes closeReader with immediate reopen before tick settles and preserves local state if markDone fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({ pageNum: 0, bookScrollId: null });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    const cfiExit = 'epubcfi(/6/6!/4/14/1:0)';
    let pendingExitLocation: SessionModule.ReaderLocation | null = {
      cfi: cfiExit,
      xpath: '//body/DocFragment[3]/body/p[7]',
      href: 'ch3.xhtml',
      percentage: 0.72,
      spineIndex: 2,
      pageIndex: 3,
      pageCount: 5,
    };
    let flushCalls = 0;
    readerMocks.flushPendingLocation.mockImplementation(() => {
      flushCalls += 1;
      if (flushCalls >= 3 && pendingExitLocation) {
        const next = pendingExitLocation;
        pendingExitLocation = null;
        readerMocks.emitLocation(next, 'link');
      }
    });

    // Click Back to closeReader(), flush DOM synchronously before closeReader's await tick() settles, and immediately reopen
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();

    const reopenBtn = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(reopenBtn).not.toBeNull();
    reopenBtn!.click();

    await waitForCondition(() => readerMocks.getLastOpenedCfi() === cfiExit);
    expect((await getReadingState(seededBook.id))?.cfi).toBe(cfiExit);

    // Close again and verify markDone storage failure surfaces an error without corrupting books or reading_state
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-actions]')));

    vi.mocked(DatabaseModule.markBookCompleted).mockRejectedValueOnce(
      new Error('SQLITE_IOERR: disk I/O error'),
    );

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const markReadButton = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Mark as read'),
    );
    expect(markReadButton).not.toBeUndefined();
    markReadButton!.click();
    flushSync();
    const confirmMarkReadButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).not.toBeUndefined();
    confirmMarkReadButton!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('SQLITE_IOERR: disk I/O error')),
    );
    expect((await getReadingState(seededBook.id))?.cfi).toBe(cfiExit);
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(3);
  });

  it('dispatches zero authenticated network requests across native offline restart, reader chapter flushes, and lifecycle transitions', async () => {
    nativeRuntime.enabled = true;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    await saveLocalProgress(
      seededBook,
      'epubcfi(/6/2!/4/6/1:0)',
      '//body/DocFragment[1]/body/p[3]',
      0.2,
      1,
    );

    const dispatchedUrls: string[] = [];
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        dispatchedUrls.push(options.url);
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));

    readerMocks.emitLocation({
      cfi: 'epubcfi(/6/4!/4/10/1:0)',
      xpath: '//body/DocFragment[2]/body/p[5]',
      href: 'ch2.xhtml',
      percentage: 0.48,
      spineIndex: 1,
      pageIndex: 2,
      pageCount: 5,
    });
    await waitForCondition(
      async () => (await getReadingState(seededBook.id))?.cfi === 'epubcfi(/6/4!/4/10/1:0)',
    );

    for (const listener of appStateListeners) listener({ isActive: false });
    for (const listener of appStateListeners) listener({ isActive: true });

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(dispatchedUrls).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);
  });

  it('replays deferred sync attempts after resolvingOpenProgress or dismissing a conflict dialog', async () => {
    let progressSaveCount = 0;
    const verifyGate = deferred<{ relativePath: string; webViewUrl: string }>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressSaveCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 75,
          bookScrollId: '//body/p[75]',
          lastModifiedUtc: '2026-09-08T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    for (const listener of appStateListeners) listener({ isActive: false });
    expect(progressSaveCount).toBe(0);

    verifyGate.resolve({ relativePath: 'books/book-1.epub', webViewUrl: 'blob:book-1' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));
    expect(progressSaveCount).toBe(0);

    const cancelButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    expect(cancelButton).toBeDefined();
    cancelButton!.click();
    flushSync();

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressSaveCount).toBe(1);
  });

  it('replaces a stalled pre-disconnect upload on reconnect without recording a failure and aborts on unmount', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.45, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.3, 1);

    const progressSignals: Array<AbortSignal | undefined> = [];
    const firstUploadStarted = deferred<void>();
    const releaseFirstUploadAfterReconnect = deferred<Response>();
    const unmountUploadStarted = deferred<void>();
    const releaseUnmountRedirect = deferred<Response>();
    let uploadAttempt = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadAttempt += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (uploadAttempt === 1) {
          // Simulate a held request that only settles after disconnect + reconnect.
          firstUploadStarted.resolve();
          return releaseFirstUploadAfterReconnect.promise;
        }
        if (uploadAttempt <= 3) {
          return new Response(null, { status: 204 });
        }
        unmountUploadStarted.resolve();
        return releaseUnmountRedirect.promise;
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: Number(url.searchParams.get('chapterId') ?? 10),
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { instance } = await mountLibrary();
    await firstUploadStarted.promise;

    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);

    // Reconnect before the held upload settles: cancels remaining queued items and schedules one retry behind settlement.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(uploadAttempt).toBe(1);

    // Let the held pre-disconnect request fail after reconnect; queued retry reconciles the intent and flushes both books.
    releaseFirstUploadAfterReconnect.reject(new Error('socket closed'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadAttempt).toBe(3);

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.6, 1);
    for (const listener of appStateListeners) listener({ isActive: false });
    await unmountUploadStarted.promise;

    const index = mountedInstances.indexOf(instance);
    if (index >= 0) mountedInstances.splice(index, 1);
    await unmount(instance);

    // Unmount aborts the flush before following a redirect hop, without dispatching hop 2 or recording a failure.
    releaseUnmountRedirect.resolve(
      new Response(null, { status: 307, headers: { Location: '/api/Reader/progress' } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploadAttempt).toBe(4);
    await expect(getSyncStatus(server.id)).resolves.toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });
  });

  it('refreshes syncStatus immediately when local progress is saved offline', async () => {
    networkConnected = false;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}));

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-actions]')));

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();

    const markReadButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Mark as read',
    );
    expect(markReadButton).toBeDefined();
    flushSync(() => {
      markReadButton!.click();
    });

    const confirmMarkReadButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).toBeDefined();
    confirmMarkReadButton!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('1 reading progress update waiting to sync.')),
    );
  });

  it('routes manual Reader sync through generation-bound syncWork across disconnect/reconnect and preserves upload failure errors', async () => {
    const progressSignals: Array<AbortSignal | undefined> = [];
    const stalledManualUploadStarted = deferred<void>();
    const releaseStalledManualUpload = deferred<Response>();
    let uploadAttempt = 0;
    let failUploads = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadAttempt += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (failUploads) {
          return jsonResponse({}, 500);
        }
        if (uploadAttempt === 1) {
          stalledManualUploadStarted.resolve();
          return releaseStalledManualUpload.promise;
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label="Show reading controls"]')),
    );
    flushSync();

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.25, 1);

    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();

    const syncButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Sync latest reading position"]',
    );
    expect(syncButton).not.toBeNull();
    syncButton!.click();

    await stalledManualUploadStarted.promise;

    // Brief disconnect preserves in-flight upload until reconnect replaces it.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);

    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(uploadAttempt).toBe(1);

    releaseStalledManualUpload.reject(new Error('socket closed'));
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Reading progress is saved here and still waiting to upload.'),
      ),
    );
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadAttempt).toBe(2);

    // Subsequent manual Reader sync once online succeeds cleanly.
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await waitForCondition(() => Boolean(target.textContent?.includes('Reading progress synced.')));

    // Server error during manual Reader sync still reports progressWaitingToUpload.
    failUploads = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.5, 1);
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();

    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Reading progress is saved here and still waiting to upload.'),
      ),
    );
  });

  it('aborts a reader progress probe on disconnect without starting another probe', async () => {
    useRealReader = true;
    const getProgressStarted = deferred<void>();
    let getProgressSignal: AbortSignal | undefined;
    let getProgressCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        getProgressSignal = init?.signal ?? undefined;
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          getProgressSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label="Show reading controls"]')),
    );
    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await getProgressStarted.promise;

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(getProgressSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getProgressCalls).toBe(1);
  });

  it('aborts a reader progress probe when the Reader closes', async () => {
    useRealReader = true;
    const getProgressStarted = deferred<void>();
    let getProgressSignal: AbortSignal | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressSignal = init?.signal ?? undefined;
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          getProgressSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label="Show reading controls"]')),
    );
    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await getProgressStarted.promise;

    target.querySelector<HTMLButtonElement>('button[aria-label="Back to library"]')!.click();

    expect(getProgressSignal?.aborted).toBe(true);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
  });

  it('aborts API-key verification probes on disconnect before changing credentials', async () => {
    const testStarted = deferred<void>();
    let testSignal: AbortSignal | undefined;
    const onApiKeyChange = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (
        url.pathname === '/api/Library/libraries' &&
        headers.get('x-api-key') === 'replacement-key'
      ) {
        testSignal = init?.signal ?? undefined;
        testStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          testSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Health') return jsonResponse({ version: '0.8.4' });
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ onApiKeyChange });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(networkListeners.size).toBeGreaterThan(0);
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'replacement-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput!
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await testStarted.promise;

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(testSignal?.aborted).toBe(true);
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'No network connection. Connect to Kavita to update the API key.',
        ),
      ),
    );
    expect(onApiKeyChange).not.toHaveBeenCalled();
  });

  it('withholds authenticated Kavita requests when preloaded StartupNetworkHandoff observes a disconnect followed by a transient positive reconnect before settling offline', async () => {
    vi.useFakeTimers();
    try {
      nativeRuntime.enabled = true;
      networkConnected = true;
      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);

      const requestedUrls: string[] = [];
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options: HttpOptions) => {
        requestedUrls.push(options.url);
        if (options.url.endsWith('/api/Reader/progress')) {
          return { status: 204, data: '', headers: {}, url: options.url } satisfies HttpResponse;
        }
        if (options.url.endsWith('/api/Library/libraries')) {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (options.url.includes('/api/Series/v2')) {
          return {
            status: 200,
            data: [seriesListItem()],
            headers: {},
            url: options.url,
          } satisfies HttpResponse;
        }
        if (options.url.includes('/api/Series/series-detail')) {
          return {
            status: 200,
            data: seriesDetailPayload(),
            headers: {},
            url: options.url,
          } satisfies HttpResponse;
        }
        return { status: 200, data: {}, headers: {}, url: options.url } satisfies HttpResponse;
      });

      const handoff = createStartupNetworkHandoff();
      const initialStatus = await handoff.readInitialStatus();
      expect(initialStatus).toEqual({ connected: true, connectionType: 'wifi' });

      // Disconnect followed immediately by a transient positive reconnect during startup hydration
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      await vi.advanceTimersByTimeAsync(40);
      for (const listener of [...networkListeners]) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      const handoffStatus = await handoff.readInitialStatus();
      expect(handoffStatus).toEqual({ connected: true, connectionType: 'wifi' });

      const Library = (await import('./Library.svelte')).default;
      const target = document.createElement('div');
      target.className = 'app-stage';
      document.body.appendChild(target);
      containers.push(target);
      const instance = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'initial-key',
          theme: 'fennec',
          mode: 'dark',
          initialBooks: [seededBook],
          initialPreferences: new Map(),
          initialNetworkStatus: handoffStatus,
          initialNetworkHandoff: handoff,
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      mountedInstances.push(instance);

      await vi.advanceTimersByTimeAsync(80);
      expect(requestedUrls).toEqual([]);
      expect(getSettledNativeTransportGeneration()).toBeNull();

      // Disconnect settles before the 300 ms transport handoff window completes
      networkConnected = false;
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS + 50);
      expect(requestedUrls).toEqual([]);
      expect(await getPendingSync(server.id)).toHaveLength(1);
      expect(await getSyncStatus(server.id)).toMatchObject({
        pendingCount: 1,
        failedCount: 0,
        lastError: null,
      });

      // Reconnect arriving during a disconnect/handoff settle window waits the full 300 ms before flushing queued progress + catalog refresh
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      networkConnected = true;
      for (const listener of [...networkListeners]) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS - 20);
      expect(requestedUrls).toEqual([]);

      await vi.advanceTimersByTimeAsync(40);
      await vi.waitFor(() => {
        expect(requestedUrls.some((url) => url.endsWith('/api/Reader/progress'))).toBe(true);
        expect(requestedUrls.some((url) => url.includes('/api/Series/v2'))).toBe(true);
      });
      expect(getSettledNativeTransportGeneration()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
