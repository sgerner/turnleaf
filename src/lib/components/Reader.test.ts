// @vitest-environment jsdom

import EpubCFI from 'epubjs/src/epubcfi';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DictionaryServiceModule from '../dictionary/dictionary-service';
import type * as CapacitorCoreModule from '@capacitor/core';
import type * as FilesystemModule from '@capacitor/filesystem';
import {
  MAX_ANNOTATIONS,
  parseAnnotations,
  serializeAnnotations,
  type StoredAnnotation,
} from '../reader/annotations';
import type * as DatabaseModule from '../database/database';
import { defaultAppearance, serializeAppearance } from '../reader/appearance';
import {
  MAX_BOOKMARKS,
  parseBookmarks,
  parseLocationHistory,
  returnStackPreferenceKey,
  serializeLocations,
  type StoredReaderLocation,
} from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type { ReaderSearchResult } from '../reader/search';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSearchProgress,
  ReaderSearchStepOutcome,
  ReaderSelection,
  TocItem,
} from '../reader/session';
import { TOC_FALLBACK_VIEWPORT_HEIGHT_PX, TOC_ROW_HEIGHT_PX, tocRowHeightFor } from '../reader/toc';

type OpenHandlers = {
  onRelocated: (
    location: ReaderLocation,
    origin: ReaderLocationOrigin,
    returnTarget?: ReaderLinkReturnTarget,
  ) => void;
  onZoneTap: (zone: 'previous' | 'center' | 'next') => void;
  onSelection: (selection: ReaderSelection | null) => void;
  onKeydown: (event: KeyboardEvent) => void;
};

type CapturedSessionCallbacks = {
  onLocation: (
    location: ReaderLocation,
    origin: ReaderLocationOrigin,
    returnTarget?: ReaderLinkReturnTarget,
  ) => void;
  onTap: (zone: 'previous' | 'center' | 'next') => void;
  onSelection: ((selection: ReaderSelection | null) => void) | undefined;
  onKeyboardNavigation: ((event: KeyboardEvent) => void) | undefined;
};

const {
  MockReaderSession,
  sessionInstances,
  nativeState,
  systemBarsSetStyleMock,
  systemBarsHideMock,
  systemBarsShowMock,
  readerChromeSetEnabledMock,
  readerChromeSetPageButtonsMock,
  readerChromeSetStatusBarMock,
  readerChromeSetOrientationMock,
  keepAwakeSetEnabledMock,
  volumeButtonsSetEnabledMock,
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  writeFileMock,
  iosNoteExportMock,
  sessionHooks,
  nextSessionMock,
  previousSessionMock,
  scrollContinuousMock,
  flushPendingNavigationMock,
  applyAppearanceMock,
  destroySessionMock,
  readingDirectionMock,
  displayMock,
  displayCfiMock,
  displayServerLocationMock,
  displayServerPercentageMock,
  searchMock,
  tocMock,
  sessionConfig,
  updateHighlightsMock,
  sessionState,
  visiblePassagesMock,
  stepSearchMock,
  streamSearchMock,
  setSearchHighlightMock,
  syncViewportLayoutMock,
  appAddListenerMock,
  getHandlers,
  resetHandlers,
} = vi.hoisted(() => {
  let latestHandlers: OpenHandlers | null = null;
  const openSessionMock = vi.fn();
  const flushPendingNavigationMock = vi.fn();
  const nextSessionMock = vi.fn(() => Promise.resolve());
  const previousSessionMock = vi.fn(() => Promise.resolve());
  const scrollContinuousMock = vi.fn<SessionModule.ReaderSession['scrollContinuous']>(() => true);
  const applyAppearanceMock = vi.fn();
  const readingDirectionMock = vi.fn<() => 'ltr' | 'rtl'>(() => 'ltr');
  const displayMock = vi.fn<(target?: string) => Promise<void>>(() => Promise.resolve());
  const displayCfiMock = vi.fn<(cfi: string) => Promise<boolean>>(() => Promise.resolve(true));
  const displayServerLocationMock = vi.fn<(xpath: string) => Promise<boolean>>(() =>
    Promise.resolve(true),
  );
  const displayServerPercentageMock = vi.fn<(pct: number) => Promise<boolean>>(() =>
    Promise.resolve(true),
  );
  const searchMock = vi.fn<(query: string, signal?: AbortSignal) => Promise<ReaderSearchResult[]>>(
    () => Promise.resolve([]),
  );
  const stepSearchMock = vi.fn<SessionModule.ReaderSession['stepSearch']>(() =>
    Promise.resolve({
      match: null,
      wrapped: false,
      chapterMatchIndex: -1,
      chapterMatchCount: 0,
      scannedChapters: 0,
      totalChapters: 0,
    }),
  );
  const streamSearchMock = vi.fn<SessionModule.ReaderSession['streamSearch']>(() =>
    Promise.resolve({
      results: [],
      scannedChapters: 0,
      totalChapters: 0,
      truncated: false,
      limit: 1000,
    }),
  );
  const setSearchHighlightMock = vi.fn<(cfi: string | null) => void>();
  const syncViewportLayoutMock = vi.fn();
  const tocMock = vi.fn<() => TocItem[]>(() => [
    { label: 'Chapter 1', href: 'ch1.xhtml', children: [] },
  ]);
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
  const destroySessionMock = vi.fn();
  const updateHighlightsMock = vi.fn();
  const sessionInstances: InstanceType<typeof MockReaderSession>[] = [];
  const sessionHooks = {
    onLocation: null as OpenHandlers['onRelocated'] | null,
    onSelection: null as OpenHandlers['onSelection'] | null,
  };
  const sessionConfig = {
    spineHrefs: [] as string[] | null,
    onRelocated: null as OpenHandlers['onRelocated'] | null,
  };
  const sessionState = {
    callbacks: null as CapturedSessionCallbacks | null,
    bookUrls: [] as string[],
  };

  class MockReaderSession {
    onLocation: OpenHandlers['onRelocated'] | null = null;
    onTap: OpenHandlers['onZoneTap'] | null = null;
    onSelection: OpenHandlers['onSelection'] | null = null;
    onKeyboardNavigation: OpenHandlers['onKeydown'] | null = null;

    constructor(
      public readonly bookUrl = '',
      public readonly title?: string,
    ) {
      sessionState.bookUrls.push(bookUrl);
      sessionInstances.push(this);
    }

    open = async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
      const [container, , , , , onRelocated, onZoneTap, onSelection, onKeydown] = args;
      const frame = document.createElement('iframe');
      container.replaceChildren(frame);
      this.onLocation = onRelocated;
      this.onTap = onZoneTap;
      this.onSelection = onSelection ?? null;
      this.onKeyboardNavigation = onKeydown ?? null;
      latestHandlers = {
        onRelocated,
        onZoneTap,
        onSelection: onSelection ?? (() => {}),
        onKeydown: onKeydown ?? (() => {}),
      };
      sessionState.callbacks = {
        onLocation: onRelocated,
        onTap: onZoneTap,
        onSelection,
        onKeyboardNavigation: onKeydown,
      };
      sessionConfig.onRelocated = onRelocated;
      sessionHooks.onLocation = onRelocated;
      sessionHooks.onSelection = onSelection ?? null;
      await openSessionMock(...args);
    };
    next = nextSessionMock;
    previous = previousSessionMock;
    scrollContinuous = scrollContinuousMock;
    flushPendingNavigation = flushPendingNavigationMock;
    readingDirection = readingDirectionMock;
    tableOfContents = () => tocMock();
    spineHrefs: (() => string[]) | undefined =
      sessionConfig.spineHrefs === null ? undefined : () => sessionConfig.spineHrefs ?? [];
    getVisiblePassages = () => visiblePassagesMock();
    clearTextSelection = vi.fn();
    updateHighlights = updateHighlightsMock;
    display = displayMock;
    displayCfi = displayCfiMock;
    displayServerLocation = displayServerLocationMock;
    displayServerPercentage = displayServerPercentageMock;
    applyAppearance = applyAppearanceMock;
    search = searchMock;
    stepSearch = stepSearchMock;
    streamSearch = streamSearchMock;
    setSearchHighlight = setSearchHighlightMock;
    syncViewportLayout = syncViewportLayoutMock;
    destroy = destroySessionMock;
    externalLinkHandler: ((url: string, opener: HTMLElement) => void) | null = null;
    setExternalLinkHandler = (handler: ((url: string, opener: HTMLElement) => void) | null) => {
      this.externalLinkHandler = handler;
    };
    swipeDragHandler: ((drag: SessionModule.ReaderSwipeDrag) => boolean) | null = null;
    setSwipeDragHandler = (handler: ((drag: SessionModule.ReaderSwipeDrag) => boolean) | null) => {
      this.swipeDragHandler = handler;
    };
  }

  return {
    MockReaderSession,
    sessionInstances,
    nativeState: { isNative: false, platform: 'android' as 'android' | 'ios' },
    systemBarsSetStyleMock: vi.fn(async () => undefined),
    systemBarsHideMock: vi.fn(async () => undefined),
    systemBarsShowMock: vi.fn(async () => undefined),
    readerChromeSetEnabledMock: vi.fn(async () => undefined),
    readerChromeSetPageButtonsMock: vi.fn(async () => undefined),
    readerChromeSetStatusBarMock: vi.fn(async (_options: { visible: boolean }) => undefined),
    readerChromeSetOrientationMock: vi.fn(async (_options: { orientation: string }) => undefined),
    keepAwakeSetEnabledMock: vi.fn(async () => undefined),
    volumeButtonsSetEnabledMock: vi.fn(async () => undefined),
    getPreferencesMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    openSessionMock,
    writeFileMock: vi.fn(),
    iosNoteExportMock: vi.fn(),
    sessionHooks,
    nextSessionMock,
    previousSessionMock,
    scrollContinuousMock,
    flushPendingNavigationMock,
    applyAppearanceMock,
    destroySessionMock,
    readingDirectionMock,
    displayMock,
    displayCfiMock,
    displayServerLocationMock,
    displayServerPercentageMock,
    searchMock,
    tocMock,
    sessionConfig,
    updateHighlightsMock,
    sessionState,
    visiblePassagesMock,
    stepSearchMock,
    streamSearchMock,
    setSearchHighlightMock,
    syncViewportLayoutMock,
    appAddListenerMock: vi.fn(async () => ({ remove: async () => {} })),
    getHandlers: () => latestHandlers,
    resetHandlers: () => {
      latestHandlers = null;
    },
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => nativeState.isNative,
      getPlatform: () => (nativeState.isNative ? nativeState.platform : 'web'),
    },
    SystemBars: {
      setStyle: systemBarsSetStyleMock,
      hide: systemBarsHideMock,
      show: systemBarsShowMock,
      setAnimation: vi.fn(async () => undefined),
    },
  };
});

vi.mock('@capacitor/filesystem', async (importOriginal) => {
  const actual = await importOriginal<typeof FilesystemModule>();
  return {
    ...actual,
    Filesystem: {
      ...actual.Filesystem,
      writeFile: writeFileMock,
    },
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appAddListenerMock,
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../native/reader-chrome', () => ({
  ReaderChrome: {
    setEnabled: readerChromeSetEnabledMock,
    setPageButtons: readerChromeSetPageButtonsMock,
    setStatusBar: readerChromeSetStatusBarMock,
    setOrientation: readerChromeSetOrientationMock,
  },
}));

const dictionaryMocks = vi.hoisted(() => ({
  defineTermMock: vi.fn(),
  saveDictionarySettingsMock: vi.fn(async () => undefined),
}));

vi.mock('../dictionary/dictionary-service', async (importOriginal) => {
  const actual = await importOriginal<typeof DictionaryServiceModule>();
  return {
    ...actual,
    defineTerm: dictionaryMocks.defineTermMock,
    getDictionaryStore: async () => null,
    loadDictionarySettings: async () => ({ ...actual.defaultDictionarySettings }),
    saveDictionarySettings: dictionaryMocks.saveDictionarySettingsMock,
  };
});

vi.mock('../native/keep-awake', () => ({
  KeepAwake: {
    setEnabled: keepAwakeSetEnabledMock,
  },
}));

vi.mock('../native/ios-note-export', () => ({
  IOSNoteExport: {
    exportMarkdown: iosNoteExportMock,
  },
}));

vi.mock('../native/volume-buttons', () => ({
  VolumeButtons: {
    setEnabled: volumeButtonsSetEnabledMock,
  },
}));

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: getPreferencesMock,
    setPreferences: setPreferencesMock,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: MockReaderSession,
  };
});

import { Capacitor } from '@capacitor/core';
import { AppPrivateTransfer } from '../native/private-transfer';
import { IOSNoteExport } from '../native/ios-note-export';
import { enqueueNativeWindowAction } from '../native/reader-native-features';
import Reader from './Reader.svelte';
import readerSource from './Reader.svelte?raw';

function makeLocation(overrides: Partial<ReaderLocation> = {}): ReaderLocation {
  return {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '/1/body/p[1]',
    href: 'chapter-1.xhtml',
    percentage: 0.25,
    spineIndex: 0,
    pageIndex: 0,
    pageCount: 2,
    ...overrides,
  };
}

function currentHandlers() {
  return getHandlers();
}

function isInertOrInsideInert(element: Element | null): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current.hasAttribute('inert') || Boolean((current as HTMLElement).inert)) {
      return true;
    }
  }
  return false;
}

async function settle(): Promise<void> {
  flushSync();
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
  await tick();
}

describe('Reader mount lifecycle and TOC accessibility', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    nativeState.isNative = false;
    nativeState.platform = 'android';
    vi.clearAllMocks();
    sessionInstances.length = 0;
    document.documentElement.removeAttribute('style');
    resetHandlers();
    visiblePassagesMock.mockReturnValue([]);
    scrollContinuousMock.mockReturnValue(true);
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = (() => {
        const anim = {
          currentTime: 0,
          playState: 'running',
          effect: null,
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
    sessionHooks.onLocation = null;
    sessionHooks.onSelection = null;
    tocMock.mockReturnValue([{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }]);
    sessionConfig.spineHrefs = [];
    sessionConfig.onRelocated = null;
    sessionState.callbacks = null;
    sessionState.bookUrls = [];
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    nextSessionMock.mockResolvedValue(undefined);
    previousSessionMock.mockResolvedValue(undefined);
    flushPendingNavigationMock.mockReset();
    readingDirectionMock.mockReturnValue('ltr');
    displayMock.mockResolvedValue(undefined);
    displayCfiMock.mockResolvedValue(true);
    syncViewportLayoutMock.mockReset();
    displayServerLocationMock.mockResolvedValue(true);
    displayServerPercentageMock.mockResolvedValue(true);
    searchMock.mockResolvedValue([]);
    stepSearchMock.mockResolvedValue({
      match: null,
      wrapped: false,
      chapterMatchIndex: -1,
      chapterMatchCount: 0,
      scannedChapters: 0,
      totalChapters: 0,
    });
    streamSearchMock.mockResolvedValue({
      results: [],
      scannedChapters: 0,
      totalChapters: 0,
      truncated: false,
      limit: 1000,
    });
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    await enqueueNativeWindowAction(async () => undefined);
    document.documentElement.removeAttribute('style');
    target.remove();
  });

  async function openContentsDialog(): Promise<HTMLElement> {
    const revealBtn = target.querySelector<HTMLButtonElement>(
      '.reader-top-reveal[aria-label="Show reading controls"]',
    );
    revealBtn?.click();
    await settle();

    const contentsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsBtn.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-contents');
    expect(panel).not.toBeNull();
    return panel!;
  }

  it('drops KeyboardEvent.repeat page-turn events for ArrowRight, ArrowLeft, PageDown, PageUp, and Space without stalling post-release turns', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:repeat-book',
        bookId: 'book-repeat',
        title: 'Repeat Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const iframeKeyboardHandler = openSessionMock.mock.calls[0]?.[8] as
      ((event: KeyboardEvent) => void) | undefined;
    expect(typeof iframeKeyboardHandler).toBe('function');

    for (const key of ['ArrowRight', 'PageDown', ' ']) {
      nextSessionMock.mockClear();
      const initialDown = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      window.dispatchEvent(initialDown);
      expect(initialDown.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(nextSessionMock).toHaveBeenCalledTimes(1);
      });

      for (let i = 0; i < 6; i += 1) {
        const repeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(repeated);
        expect(repeated.defaultPrevented).toBe(true);

        const iframeRepeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        iframeKeyboardHandler!(iframeRepeated);
        expect(iframeRepeated.defaultPrevented).toBe(true);
      }

      expect(nextSessionMock).toHaveBeenCalledTimes(1);
    }

    for (const key of ['ArrowLeft', 'PageUp']) {
      previousSessionMock.mockClear();
      const initialDown = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      window.dispatchEvent(initialDown);
      expect(initialDown.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(previousSessionMock).toHaveBeenCalledTimes(1);
      });

      for (let i = 0; i < 5; i += 1) {
        const repeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(repeated);
        expect(repeated.defaultPrevented).toBe(true);
      }

      expect(previousSessionMock).toHaveBeenCalledTimes(1);
    }

    // Immediate fresh press after key release executes without any queued stall
    nextSessionMock.mockClear();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      expect(nextSessionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('routes repeated Arrow keys, Page/Space keys, and Home/End to session.scrollContinuous in scrolled mode without queueing paginated turns', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:scrolled-keys-book',
        bookId: 'book-scrolled-keys',
        title: 'Scrolled Keys Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const iframeKeyboardHandler = openSessionMock.mock.calls[0]?.[8] as
      ((event: KeyboardEvent) => void) | undefined;
    expect(typeof iframeKeyboardHandler).toBe('function');

    // Initial + repeated ArrowDown/ArrowUp must all reach scrollContinuous
    const arrowDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);

    const arrowDownRepeat = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(arrowDownRepeat);
    expect(arrowDownRepeat.defaultPrevented).toBe(true);

    const iframeArrowUpRepeat = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    iframeKeyboardHandler!(iframeArrowUpRepeat);
    expect(iframeArrowUpRepeat.defaultPrevented).toBe(true);

    // PageDown, PageUp, Space, Shift+Space, Home, End
    for (const init of [
      { key: 'PageDown' },
      { key: 'PageUp' },
      { key: ' ' },
      { key: ' ', shiftKey: true },
      { key: 'Home' },
      { key: 'End' },
    ]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }

    // ArrowLeft/ArrowRight do not trigger paginated turns in scrolled mode
    const arrowRight = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(arrowRight);
    expect(arrowRight.defaultPrevented).toBe(false);

    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(scrollContinuousMock.mock.calls).toEqual([
      ['scroll-line-down', { repeat: false }],
      ['scroll-line-down', { repeat: true }],
      ['scroll-line-up', { repeat: true }],
      ['scroll-page-down', { repeat: false }],
      ['scroll-page-up', { repeat: false }],
      ['scroll-page-down', { repeat: false }],
      ['scroll-page-up', { repeat: false }],
      ['scroll-start', { repeat: false }],
      ['scroll-end', { repeat: false }],
    ]);
  });

  it('falls back to chapter turns on non-repeating directional scroll keys at boundaries while ignoring repeats, Home, and End', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );
    scrollContinuousMock.mockReturnValue(false);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:scrolled-boundary-book',
        bookId: 'book-scrolled-boundary',
        title: 'Scrolled Boundary Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const iframeKeyboardHandler = openSessionMock.mock.calls[0]?.[8] as
      ((event: KeyboardEvent) => void) | undefined;
    expect(typeof iframeKeyboardHandler).toBe('function');

    // Non-repeating forward directional keys fall back to next chapter turn
    for (const init of [{ key: 'ArrowDown' }, { key: 'PageDown' }, { key: ' ' }]) {
      nextSessionMock.mockClear();
      previousSessionMock.mockClear();
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(nextSessionMock).toHaveBeenCalledTimes(1);
      });
      expect(previousSessionMock).not.toHaveBeenCalled();
    }

    // Non-repeating backward directional keys fall back to previous chapter turn
    for (const init of [{ key: 'ArrowUp' }, { key: 'PageUp' }, { key: ' ', shiftKey: true }]) {
      nextSessionMock.mockClear();
      previousSessionMock.mockClear();
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(previousSessionMock).toHaveBeenCalledTimes(1);
      });
      expect(nextSessionMock).not.toHaveBeenCalled();
    }

    // Iframe-forwarded non-repeating directional key also falls back to chapter turn
    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    const iframeArrowDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    iframeKeyboardHandler!(iframeArrowDown);
    expect(iframeArrowDown.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(nextSessionMock).toHaveBeenCalledTimes(1);
    });
    expect(previousSessionMock).not.toHaveBeenCalled();

    // Repeated directional keys stop at chapter boundaries without turning
    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    scrollContinuousMock.mockClear();
    for (const init of [
      { key: 'ArrowDown', repeat: true },
      { key: 'ArrowUp', repeat: true },
      { key: 'PageDown', repeat: true },
      { key: 'PageUp', repeat: true },
      { key: ' ', repeat: true },
      { key: ' ', shiftKey: true, repeat: true },
    ]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }

    const iframeArrowUpRepeat = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    iframeKeyboardHandler!(iframeArrowUpRepeat);
    expect(iframeArrowUpRepeat.defaultPrevented).toBe(true);

    // Home and End remain no-ops at boundaries without changing chapters
    for (const init of [{ key: 'Home' }, { key: 'End' }]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }

    await settle();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(scrollContinuousMock.mock.calls).toEqual([
      ['scroll-line-down', { repeat: true }],
      ['scroll-line-up', { repeat: true }],
      ['scroll-page-down', { repeat: true }],
      ['scroll-page-up', { repeat: true }],
      ['scroll-page-down', { repeat: true }],
      ['scroll-page-up', { repeat: true }],
      ['scroll-line-up', { repeat: true }],
      ['scroll-start', { repeat: false }],
      ['scroll-end', { repeat: false }],
    ]);
  });

  it('coalesces overlapping turn inputs to a single latest pending direction while a turn is in flight and flushes pending navigation on hide or unmount', async () => {
    let resolveFirstTurn!: () => void;
    const callLog: Array<'next' | 'previous'> = [];
    nextSessionMock.mockImplementation(async () => {
      callLog.push('next');
    });
    previousSessionMock.mockImplementation(async () => {
      callLog.push('previous');
    });

    nextSessionMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          callLog.push('next');
          resolveFirstTurn = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:coalesce-book',
        bookId: 'book-coalesce',
        title: 'Coalesce Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const tapHandler = openSessionMock.mock.calls[0]?.[6] as
      ((zone: 'previous' | 'center' | 'next') => void) | undefined;
    expect(typeof tapHandler).toBe('function');

    // Start first turn (in-flight), then fire 5 overlapping inputs ending with 'previous'
    tapHandler!('next');
    tapHandler!('next');
    tapHandler!('next');
    tapHandler!('previous');
    tapHandler!('next');
    tapHandler!('previous');

    expect(callLog).toEqual(['next']);

    // Resolving the active turn drains only the single latest coalesced direction ('previous')
    resolveFirstTurn();
    await vi.waitFor(() => {
      expect(callLog).toEqual(['next', 'previous']);
    });
    await Promise.resolve();
    expect(nextSessionMock).toHaveBeenCalledTimes(1);
    expect(previousSessionMock).toHaveBeenCalledTimes(1);

    // Visibility hidden flushes pending navigation
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(flushPendingNavigationMock).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    // Unmounting Reader also flushes pending navigation before session.destroy()
    await unmount(mounted);
    mounted = null;
    expect(flushPendingNavigationMock).toHaveBeenCalledTimes(2);
    expect(destroySessionMock).toHaveBeenCalledTimes(1);
  });

  it('reports true on mount and false on destroy through onMountChange', async () => {
    const onMountChange = vi.fn<(isMounted: boolean) => void>();

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-1',
        title: 'Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onMountChange,
      },
    });
    flushSync();

    expect(target.querySelector('.reader-shell')).not.toBeNull();
    expect(onMountChange).toHaveBeenCalledTimes(1);
    expect(onMountChange).toHaveBeenNthCalledWith(1, true);

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    await unmount(mounted);
    mounted = null;

    expect(onMountChange).toHaveBeenCalledTimes(2);
    expect(onMountChange).toHaveBeenNthCalledWith(2, false);
  });

  it('still reports mount and destroy transitions when opening the EPUB fails', async () => {
    openSessionMock.mockRejectedValueOnce(new Error('corrupt epub'));
    const onMountChange = vi.fn<(isMounted: boolean) => void>();

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:broken-book',
        bookId: 'book-2',
        title: 'Broken Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onMountChange,
      },
    });
    flushSync();

    expect(onMountChange).toHaveBeenCalledWith(true);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
        'This EPUB could not be opened.',
      );
    });
    expect(onMountChange).toHaveBeenCalledTimes(1);

    await unmount(mounted);
    mounted = null;

    expect(onMountChange).toHaveBeenCalledTimes(2);
    expect(onMountChange).toHaveBeenLastCalledWith(false);
  });

  it('mounts and unmounts cleanly when onMountChange is omitted', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:optional-book',
        bookId: 'book-3',
        title: 'Optional Callback Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    await unmount(mounted);
    mounted = null;
    expect(destroySessionMock).toHaveBeenCalledOnce();
  });

  it('scales virtualized TOC row height at 32px root font and --text-scaling and updates live', async () => {
    document.documentElement.style.fontSize = '32px';
    document.documentElement.style.setProperty('--text-scaling', '1.067');

    const chapterCount = 150;
    tocMock.mockReturnValue(
      Array.from({ length: chapterCount }, (_, index) => ({
        label: `Chapter ${index + 1}`,
        href: `Text/ch-${index + 1}.xhtml`,
        children: [],
      })),
    );
    sessionConfig.spineHrefs = Array.from(
      { length: chapterCount },
      (_, index) => `Text/ch-${index + 1}.xhtml`,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:scaled-book',
        bookId: 'book-scaled',
        title: 'Scaled Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/80!/4/2)',
        xpath: '/body/DocFragment[40]/body/p[1]',
        href: 'Text/ch-40.xhtml',
        percentage: 0.25,
        spineIndex: 39,
        pageIndex: 0,
        pageCount: 2,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const expectedStride = tocRowHeightFor(32, 1.067);
    expect(expectedStride).toBe(103);

    const tree = panel.querySelector<HTMLElement>('[role="tree"]')!;
    const activeButton = panel.querySelector<HTMLButtonElement>('[data-toc-index="39"]')!;
    const activeRowWrapper = activeButton.closest('li') as HTMLElement;
    expect(activeRowWrapper.style.minHeight).toBe(`${expectedStride}px`);

    const sumVirtualTocSpan = () => {
      const spacerSum = Array.from(
        tree.querySelectorAll<HTMLElement>('[data-virtual-spacer="toc"]'),
      ).reduce((sum, el) => sum + Number.parseFloat(el.style.height || '0'), 0);
      const renderedMinHeightSum = Array.from(
        tree.querySelectorAll<HTMLElement>('li:not([data-virtual-spacer="toc"])'),
      ).reduce((sum, el) => sum + Number.parseFloat(el.style.minHeight || '0'), 0);
      return spacerSum + renderedMinHeightSum;
    };
    expect(sumVirtualTocSpan()).toBe(chapterCount * expectedStride);

    // Live root font change updates stride and scales scrollTop proportionally
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1');
    await settle();

    expect(sumVirtualTocSpan()).toBe(chapterCount * 48);
    const updatedActiveWrapper = panel
      .querySelector<HTMLButtonElement>('[data-toc-index="39"]')!
      .closest('li') as HTMLElement;
    expect(updatedActiveWrapper.style.minHeight).toBe('48px');
  });

  it('preserves active scroll on Tab from Close button and wraps Shift+Tab and end-of-list Tab', async () => {
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1');

    const chapterCount = 150;
    tocMock.mockReturnValue(
      Array.from({ length: chapterCount }, (_, index) => ({
        label: `Chapter ${index + 1}`,
        href: `Text/ch-${index + 1}.xhtml`,
        children: [],
      })),
    );
    sessionConfig.spineHrefs = Array.from(
      { length: chapterCount },
      (_, index) => `Text/ch-${index + 1}.xhtml`,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:focus-book',
        bookId: 'book-focus',
        title: 'Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/160!/4/2)',
        xpath: '/body/DocFragment[80]/body/p[1]',
        href: 'Text/ch-80.xhtml',
        percentage: 0.53,
        spineIndex: 79,
        pageIndex: 0,
        pageCount: 3,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const closeBtn = panel.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    )!;
    const scrollContainer = panel.querySelector<HTMLElement>('.dialog-body')!;

    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="79"]'),
    );
    expect(panel.querySelector('[data-toc-index="0"]')).toBeNull();
    expect(panel.querySelector('[data-toc-index="149"]')).toBeNull();

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(3_000);

    // Forward Tab from Close moves to active row 79 without resetting scrollTop
    closeBtn.focus();
    const tabFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    closeBtn.dispatchEvent(tabFromClose);
    expect(tabFromClose.defaultPrevented).toBe(true);
    await settle();

    expect(scrollContainer.scrollTop).toBe(initialScrollTop);
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="79"]'),
    );

    // Manual scroll away from active row routes forward Tab from Close to the top visible row
    scrollContainer.scrollTop = 20 * 48;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    closeBtn.focus();
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(scrollContainer.scrollTop).toBe(20 * 48);
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="20"]'),
    );

    // Single roving tabindex stop on the Contents tree: Tab from treeitem wraps back to Close
    const rovingStops = panel.querySelectorAll<HTMLButtonElement>(
      '[role="treeitem"][tabindex="0"]',
    );
    expect(rovingStops).toHaveLength(1);
    expect(rovingStops[0]).toBe(panel.querySelector('[data-toc-index="20"]'));

    const tabBackToClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    rovingStops[0]!.dispatchEvent(tabBackToClose);
    expect(tabBackToClose.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // ArrowDown advances past the last rendered row of the current window without wrapping
    const renderedButtons = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('[data-toc-index]'),
    );
    const windowTailBtn = renderedButtons.at(-1)!;
    const windowTailIndex = Number(windowTailBtn.dataset.tocIndex);
    expect(windowTailIndex).toBeLessThan(149);
    windowTailBtn.focus();
    const arrowAcrossWindow = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    windowTailBtn.dispatchEvent(arrowAcrossWindow);
    expect(arrowAcrossWindow.defaultPrevented).toBe(true);
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${windowTailIndex + 1}"]`),
    );

    // Shift+Tab from row 0 returns focus to Close table of contents
    scrollContainer.scrollTop = 0;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    closeBtn.focus();
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    await settle();
    const firstBtn = panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]')!;
    expect(document.activeElement).toBe(firstBtn);
    const shiftTabFromFirst = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    firstBtn.dispatchEvent(shiftTabFromFirst);
    expect(shiftTabFromFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from Close focuses the single roving treeitem stop
    closeBtn.focus();
    const shiftTabFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeBtn.dispatchEvent(shiftTabFromClose);
    expect(shiftTabFromClose.defaultPrevented).toBe(true);
    await settle();
    expect(document.activeElement).toBe(firstBtn);

    // End moves to the final row (149), and forward Tab from it wraps back to Close
    firstBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    const lastBtn = panel.querySelector<HTMLButtonElement>('[data-toc-index="149"]')!;
    expect(document.activeElement).toBe(lastBtn);

    const tabFromLast = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastBtn.dispatchEvent(tabFromLast);
    expect(tabFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // External Shift+Tab when blurred to document.body routes to the roving visible TOC stop
    scrollContainer.scrollTop = 20 * 48;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    (document.activeElement as HTMLElement | null)?.blur();
    const externalShiftTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(externalShiftTab);
    expect(externalShiftTab.defaultPrevented).toBe(true);
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="20"]'),
    );
  });

  it('exposes ARIA treeitem hierarchy, clamps deep indentation, and supports Arrow/Home/End keys', async () => {
    const deepLeaf: TocItem = {
      label: 'Level 6 Leaf',
      href: 'Text/leaf-6.xhtml',
      children: [],
    };
    let nested: TocItem = deepLeaf;
    for (let depth = 5; depth >= 1; depth -= 1) {
      nested = {
        label: `Level ${depth}`,
        href: `Text/level-${depth}.xhtml`,
        children: [nested],
      };
    }

    const items: TocItem[] = [
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml',
        children: [nested, { label: 'Sibling Chapter', href: 'Text/sibling.xhtml', children: [] }],
      },
      ...Array.from({ length: 110 }, (_, idx) => ({
        label: `Chapter ${idx + 2}`,
        href: `Text/ch-${idx + 2}.xhtml`,
        children: [],
      })),
    ];
    tocMock.mockReturnValue(items);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tree-book',
        bookId: 'book-tree',
        title: 'Tree Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'Text/part-1.xhtml',
        percentage: 0.01,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const tree = panel.querySelector<HTMLElement>('[role="tree"]');
    expect(tree).not.toBeNull();
    expect(tree!.getAttribute('aria-labelledby')).toBe('reader-contents-title');

    const rootItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]')!;
    expect(rootItem.getAttribute('role')).toBe('treeitem');
    expect(rootItem.getAttribute('aria-level')).toBe('1');
    expect(rootItem.getAttribute('aria-posinset')).toBe('1');
    expect(rootItem.getAttribute('aria-setsize')).toBe('111');
    expect(rootItem.hasAttribute('aria-selected')).toBe(false);
    expect(rootItem.hasAttribute('aria-expanded')).toBe(false);
    expect(rootItem.parentElement?.getAttribute('role')).toBe('none');
    expect(rootItem.closest('li')?.getAttribute('role')).toBe('none');
    expect((rootItem.parentElement as HTMLElement).style.marginInlineStart).toBe('');

    const deepItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="6"]')!;
    expect(deepItem.getAttribute('aria-level')).toBe('7');
    expect(deepItem.getAttribute('aria-posinset')).toBe('1');
    expect(deepItem.getAttribute('aria-setsize')).toBe('1');
    expect(deepItem.hasAttribute('aria-selected')).toBe(false);
    expect((deepItem.parentElement as HTMLElement).style.marginInlineStart).toBe('min(4rem, 30%)');

    const siblingItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="7"]')!;
    expect(siblingItem.getAttribute('aria-level')).toBe('2');
    expect(siblingItem.getAttribute('aria-posinset')).toBe('2');
    expect(siblingItem.getAttribute('aria-setsize')).toBe('2');

    // Branch traversal: ArrowRight moves from parent to first child; ArrowLeft moves from nested child to parent
    rootItem.focus();
    rootItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(rootItem);

    rootItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="1"]'),
    );

    siblingItem.focus();
    siblingItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(siblingItem);

    siblingItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(rootItem);

    // Keyboard navigation: ArrowDown, End, ArrowUp, Home
    rootItem.focus();
    rootItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="1"]'),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    const totalRows = 118;
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${totalRows - 1}"]`),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${totalRows - 2}"]`),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]'),
    );

    const focusedRow = document.activeElement as HTMLButtonElement;
    focusedRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    focusedRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(panel.isConnected).toBe(false);
    expect(document.activeElement?.hasAttribute('data-toc-index')).toBe(false);

    const reopenedPanel = await openContentsDialog();
    expect(document.activeElement).toBe(
      reopenedPanel.querySelector<HTMLButtonElement>('[data-toc-index="0"]'),
    );
  });

  it('falls back to Section N for blank labels across nested and virtualized TOCs including partial mocks', async () => {
    // 1. Nested TOC with spineHrefs and missing-spine fallback
    sessionConfig.spineHrefs = ['Text/cover.xhtml', 'Text/frontmatter.xhtml', 'Text/ch-1.xhtml'];
    tocMock.mockReturnValue([
      {
        label: '   ',
        href: 'Text/frontmatter.xhtml',
        children: [{ label: '', href: 'Text/unlisted.xhtml', children: [] }],
      },
      { label: 'Chapter 1', href: 'Text/ch-1.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:nested-blank',
        bookId: 'book-nested-blank',
        title: 'Nested Blank Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    let panel = await openContentsDialog();
    const nestedButtons = Array.from(panel.querySelectorAll('.dialog-body button')).map((btn) =>
      btn.textContent?.trim(),
    );
    expect(nestedButtons).toEqual(['Section 2', 'Section 2', 'Chapter 1']);

    await unmount(mounted);
    mounted = null;

    // 2. Virtualized TOC with partial session mock (spineHrefs undefined)
    sessionConfig.spineHrefs = null;
    tocMock.mockReturnValue(
      Array.from({ length: 110 }, (_, idx) => ({
        label: idx === 0 || idx === 2 ? '   ' : `Chapter ${idx + 1}`,
        href: `Text/ch-${idx + 1}.xhtml`,
        children: [],
      })),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:virtual-blank',
        bookId: 'book-virtual-blank',
        title: 'Virtual Blank Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    panel = await openContentsDialog();
    expect(panel.querySelector('[data-toc-index="0"]')?.textContent?.trim()).toBe('Section 1');
    expect(panel.querySelector('[data-toc-index="1"]')?.textContent?.trim()).toBe('Chapter 2');
    expect(panel.querySelector('[data-toc-index="2"]')?.textContent?.trim()).toBe('Section 3');
  });

  it('reopens the reader with the verified replacement URL after downloading again', async () => {
    openSessionMock.mockRejectedValueOnce(new Error('Could not read the saved EPUB.'));
    let bookUrl = 'https://localhost/_capacitor_file_/books/42.epub';
    mounted = mount(Reader, {
      target,
      props: {
        get bookUrl() {
          return bookUrl;
        },
        bookId: 'retry-book',
        title: 'Retry book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onRetryDownload: async () => {
          bookUrl += '?retry=1';
        },
      },
    });
    await settle();
    const retry = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Retry download',
    );
    expect(retry).toBeDefined();
    retry!.click();
    await settle();

    expect(sessionState.bookUrls).toEqual([
      'https://localhost/_capacitor_file_/books/42.epub',
      'https://localhost/_capacitor_file_/books/42.epub?retry=1',
    ]);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('turns from wide side margins with the same direction as the EPUB surface', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:wide-reader',
        bookId: 'wide-reader',
        title: 'Wide reader',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    const viewport = target.querySelector<HTMLElement>('.reader-viewport')!;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 600));
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(248, 8, 504, 520));
    expect(shell.style.getPropertyValue('--reader-font-size')).toBe('18px');
    previousSessionMock.mockClear();
    nextSessionMock.mockClear();

    const click = (element: HTMLElement, x: number, y = 100): void => {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
    };
    click(shell, 70);
    click(shell, 930);
    await settle();
    expect(previousSessionMock).toHaveBeenCalledTimes(1);
    expect(nextSessionMock).toHaveBeenCalledTimes(1);

    click(viewport, 500);
    click(shell, 930, 590);
    for (const [type, clientX] of [
      ['pointerdown', 930],
      ['pointermove', 900],
    ] as const) {
      shell.dispatchEvent(
        Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY: 100 }), {
          isPrimary: true,
          pointerId: 1,
        }),
      );
    }
    click(shell, 930);
    expect(nextSessionMock).toHaveBeenCalledTimes(1);

    readingDirectionMock.mockReturnValue('rtl');
    click(shell, 70);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);
    await settle();
    await openContentsDialog();
    click(shell, 70);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);
  });

  it('forwards horizontal swipes on top and bottom reveal strips without opening chrome, preserves upward footer swipes, and guards open panels', async () => {
    let capturedOnTap: ((zone: 'previous' | 'center' | 'next') => void) | undefined;
    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        _onLocation: unknown,
        onTap: (zone: 'previous' | 'center' | 'next') => void,
      ) => {
        capturedOnTap = onTap;
      },
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:swipe-book',
        bookId: 'book-4',
        title: 'Swipe Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const dispatchPointer = (
      element: Element,
      type: string,
      props: { pointerId: number; pointerType: string; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: props.clientX,
        clientY: props.clientY,
      });
      Object.assign(event, { pointerId: props.pointerId, pointerType: props.pointerType });
      element.dispatchEvent(event);
    };

    // Horizontal touch swipe on .reader-top-reveal turns page and suppresses trailing click
    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    expect(topReveal).not.toBeNull();
    dispatchPointer(topReveal, 'pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 240,
      clientY: 20,
    });
    dispatchPointer(topReveal, 'pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    dispatchPointer(topReveal, 'pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    topReveal.click();
    flushSync();

    expect(nextSessionMock).toHaveBeenCalledOnce();
    expect(target.querySelector('[data-controls]')).toBeNull();
    await settle();

    // Horizontal touch swipe on .reader-bottom-reveal turns page, and upward swipe reveals footer
    const bottomReveal = target.querySelector<HTMLElement>('.reader-bottom-reveal')!;
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 140,
      clientY: 818,
    });
    expect(previousSessionMock).toHaveBeenCalledOnce();
    await settle();

    expect(target.querySelector('footer.reader-bottom')).toBeNull();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 180,
      clientY: 830,
    });
    dispatchPointer(bottomReveal, 'pointermove', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    flushSync();
    expect(target.querySelector('footer.reader-bottom')).not.toBeNull();

    //RTL inversion on reveal strip and .tap-zones dir attribute
    readingDirectionMock.mockReturnValue('rtl');
    nextSessionMock.mockClear();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 140,
      clientY: 820,
    });
    expect(nextSessionMock).toHaveBeenCalledOnce();
    await settle();

    // Ordinary click on .reader-top-reveal opens controls; opening a modal panel blocks onTap
    topReveal.click();
    flushSync();
    expect(target.querySelector('[data-controls]')).not.toBeNull();

    const textSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-appearance"]',
    )!;
    textSettingsBtn.click();
    flushSync();
    expect(target.querySelector('#reader-appearance')).not.toBeNull();

    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    capturedOnTap?.('next');
    capturedOnTap?.('previous');
    capturedOnTap?.('center');
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('[data-controls]')).not.toBeNull();
  });

  it('batches slider input via requestAnimationFrame and flushes combined state when toggling publisher formatting', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.push(callback);
        return id;
      });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rafCallbacks.length = 0;
    });

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:appearance-book',
          bookId: 'book-4',
          title: 'Appearance Book',
          initialCfi: 'epubcfi(/6/2!/4/2/10:0)',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();

      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledOnce();
      });

      const showControlsBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Show reading controls"]',
      );
      expect(showControlsBtn).not.toBeNull();
      showControlsBtn!.click();
      flushSync();

      const openAppearanceBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Text, reading appearance"]',
      );
      expect(openAppearanceBtn).not.toBeNull();
      openAppearanceBtn!.click();
      flushSync();

      applyAppearanceMock.mockClear();
      rafCallbacks.length = 0;

      const fontSizeInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Text size"]',
      );
      const lineHeightInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Line height"]',
      );
      const marginInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Page margins"]',
      );
      const bottomMarginInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Bottom margin"]',
      );
      const paragraphSpacingInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Paragraph spacing"]',
      );
      const letterSpacingInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Letter spacing"]',
      );
      const wordSpacingInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Word spacing"]',
      );
      expect(fontSizeInput).not.toBeNull();
      expect(lineHeightInput).not.toBeNull();
      expect(marginInput).not.toBeNull();
      expect(bottomMarginInput).not.toBeNull();
      expect(paragraphSpacingInput).not.toBeNull();
      expect(letterSpacingInput).not.toBeNull();
      expect(wordSpacingInput).not.toBeNull();

      // 1. 30-step slider burst across all 7 range sliders coalesces into a single rAF applyAppearance call
      for (let step = 1; step <= 30; step += 1) {
        fontSizeInput!.value = String(16 + (step % 9));
        fontSizeInput!.dispatchEvent(new Event('input', { bubbles: true }));
        if (step % 5 === 0) {
          lineHeightInput!.value = (1.4 + (step / 5) * 0.1).toFixed(1);
          lineHeightInput!.dispatchEvent(new Event('input', { bubbles: true }));
          marginInput!.value = String(16 + step);
          marginInput!.dispatchEvent(new Event('input', { bubbles: true }));
          bottomMarginInput!.value = String((step % 8) * 4);
          bottomMarginInput!.dispatchEvent(new Event('input', { bubbles: true }));
          paragraphSpacingInput!.value = ((step % 11) * 0.1).toFixed(1);
          paragraphSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
          letterSpacingInput!.value = ((step % 20) * 0.01).toFixed(2);
          letterSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
          wordSpacingInput!.value = ((step % 26) * 0.01).toFixed(2);
          wordSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      flushSync();

      // Labels and aria-valuetext update immediately while session.applyAppearance is deferred to one rAF
      expect(fontSizeInput!.getAttribute('aria-valuetext')).toBe('19 pixels');
      expect(lineHeightInput!.getAttribute('aria-valuetext')).toBe('2.0');
      expect(marginInput!.getAttribute('aria-valuetext')).toBe('46 pixels');
      expect(bottomMarginInput!.getAttribute('aria-valuetext')).toBe('24 pixels');
      expect(paragraphSpacingInput!.getAttribute('aria-valuetext')).toBe('0.8 em');
      expect(letterSpacingInput!.getAttribute('aria-valuetext')).toBe('0.10 em');
      expect(wordSpacingInput!.getAttribute('aria-valuetext')).toBe('0.04 em');
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks).toHaveLength(1);

      const frameCallback = rafCallbacks.shift()!;
      frameCallback(16);
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith({
        ...defaultAppearance,
        fontSize: 19,
        lineHeight: 2,
        margin: 46,
        bottomMargin: 24,
        paragraphSpacing: 0.8,
        letterSpacing: 0.1,
        wordSpacing: 0.04,
      });

      // 2. Subsequent slider input followed immediately by toggling "Respect publisher formatting"
      // cancels the pending slider rAF and flushes both updates synchronously.
      applyAppearanceMock.mockClear();
      fontSizeInput!.value = '24';
      fontSizeInput!.dispatchEvent(new Event('input', { bubbles: true }));
      letterSpacingInput!.value = '0.18';
      letterSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
      wordSpacingInput!.value = '0.22';
      wordSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
      paragraphSpacingInput!.value = '1';
      paragraphSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks).toHaveLength(1);

      const publisherCheckbox = Array.from(
        target.querySelectorAll<HTMLLabelElement>('#reader-appearance label'),
      )
        .find((label) => label.textContent?.includes('Respect publisher formatting'))
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(publisherCheckbox).not.toBeNull();
      expect(publisherCheckbox!.checked).toBe(true);

      publisherCheckbox!.checked = false;
      publisherCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
      flushSync();

      expect(cancelRafSpy).toHaveBeenCalledOnce();
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith({
        ...defaultAppearance,
        fontSize: 24,
        lineHeight: 2,
        margin: 46,
        bottomMargin: 24,
        paragraphSpacing: 1,
        letterSpacing: 0.18,
        wordSpacing: 0.22,
        publisherStyles: false,
      });
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  describe('native Markdown annotation export', () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    const storedAnnotations = serializeAnnotations([
      {
        id: '2026:epubcfi(/6/2)',
        cfi: 'epubcfi(/6/2)',
        excerpt: 'Highlighted Android passage',
        note: 'Saved offline note',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    function trackSpy<T extends { mockRestore: () => void }>(spy: T): T {
      spies.push(spy);
      return spy;
    }

    afterEach(() => {
      while (spies.length > 0) {
        spies.pop()?.mockRestore();
      }
    });

    async function openNotesPanel(platform: 'android' | 'ios'): Promise<HTMLButtonElement> {
      trackSpy(vi.spyOn(Capacitor, 'isNativePlatform')).mockReturnValue(true);
      trackSpy(vi.spyOn(Capacitor, 'getPlatform')).mockReturnValue(platform);
      getPreferencesMock.mockResolvedValue(
        new Map([[readerPreferenceKeys('book-export').annotations, storedAnnotations]]),
      );

      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:export-book',
          bookId: 'book-export',
          title: 'Turnleaf Notes',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();

      await vi.waitFor(() => {
        if (!target.querySelector('[aria-label="Notes: highlights and annotations"]')) {
          target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
          flushSync();
        }
        expect(
          target.querySelector('[aria-label="Notes: highlights and annotations"]'),
        ).not.toBeNull();
      });

      const notesToggle = target.querySelector<HTMLButtonElement>(
        '[aria-label="Notes: highlights and annotations"]',
      )!;
      notesToggle.click();
      flushSync();

      const exportButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Export Markdown',
      );
      expect(exportButton).not.toBeUndefined();
      await vi.waitFor(() => {
        expect(exportButton!.disabled).toBe(false);
      });
      return exportButton!;
    }

    it('exports Android Markdown notes via AppPrivateTransfer SAF picker without touching Directory.Documents', async () => {
      writeFileMock.mockReset();
      const exportSpy = trackSpy(
        vi.spyOn(AppPrivateTransfer, 'exportMarkdown'),
      ).mockResolvedValueOnce({ exported: true, fileName: 'Turnleaf-Notes-picked.md' });

      const exportButton = await openNotesPanel('android');
      exportButton.click();

      await vi.waitFor(() => {
        expect(exportSpy).toHaveBeenCalledOnce();
      });
      expect(writeFileMock).not.toHaveBeenCalled();
      expect(exportSpy.mock.calls[0]?.[0]).toMatchObject({
        fileName: expect.stringMatching(/^Turnleaf-Notes-notes-\d+\.md$/),
        content: expect.stringContaining('Highlighted Android passage'),
      });

      await vi.waitFor(() => {
        const statuses = Array.from(target.querySelectorAll('[role="status"]')).map(
          (node) => node.textContent?.trim() ?? '',
        );
        expect(statuses).toContain('Saved Markdown as Turnleaf-Notes-picked.md.');
      });
      expect(target.querySelector('textarea[readonly]')).toBeNull();
    });

    it('ignores RESULT_CANCELED when the Android document picker is dismissed', async () => {
      const exportSpy = trackSpy(
        vi.spyOn(AppPrivateTransfer, 'exportMarkdown'),
      ).mockResolvedValueOnce({ exported: false });

      const exportButton = await openNotesPanel('android');
      exportButton.click();

      await vi.waitFor(() => {
        expect(exportSpy).toHaveBeenCalledOnce();
        expect(exportButton.disabled).toBe(false);
      });
      const statuses = Array.from(target.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent?.trim() ?? '',
      );
      expect(statuses).not.toContain('Copy the Markdown from the field below.');
      expect(statuses.some((text) => text.startsWith('Saved Markdown'))).toBe(false);
      expect(target.querySelector('textarea[readonly]')).toBeNull();
    });

    it('falls back to manual Markdown copy when no Android document picker is available', async () => {
      trackSpy(vi.spyOn(AppPrivateTransfer, 'exportMarkdown')).mockRejectedValueOnce(
        new Error('No document picker is available on this device.'),
      );

      const exportButton = await openNotesPanel('android');
      exportButton.click();

      await vi.waitFor(() => {
        const fallback = target.querySelector<HTMLTextAreaElement>('textarea[readonly]');
        expect(fallback).not.toBeNull();
        expect(fallback!.value).toContain('Highlighted Android passage');
      });
      const statuses = Array.from(target.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent?.trim() ?? '',
      );
      expect(statuses).toContain('Copy the Markdown from the field below.');
    });

    it('exports iOS Markdown notes through the system document picker', async () => {
      const exportSpy = trackSpy(vi.spyOn(IOSNoteExport, 'exportMarkdown'));
      exportSpy.mockResolvedValueOnce({ exported: true, fileName: 'Turnleaf-Notes-picked.md' });

      const exportButton = await openNotesPanel('ios');
      exportButton.click();

      await vi.waitFor(() => {
        expect(exportSpy).toHaveBeenCalledOnce();
      });
      expect(writeFileMock).not.toHaveBeenCalled();
      expect(exportSpy.mock.calls[0]?.[0]).toMatchObject({
        filename: expect.stringMatching(/^Turnleaf-Notes-notes-\d+\.md$/),
        markdown: expect.stringContaining('Highlighted Android passage'),
      });
      await vi.waitFor(() => {
        const statuses = Array.from(target.querySelectorAll('[role="status"]')).map(
          (node) => node.textContent?.trim() ?? '',
        );
        expect(statuses).toContain('Saved Markdown as Turnleaf-Notes-picked.md.');
      });
      expect(target.querySelector('textarea[readonly]')).toBeNull();
    });

    it('keeps the Markdown copy field available when the iOS picker is canceled', async () => {
      const exportSpy = trackSpy(vi.spyOn(IOSNoteExport, 'exportMarkdown'));
      exportSpy.mockResolvedValueOnce({ exported: false });

      const exportButton = await openNotesPanel('ios');
      exportButton.click();

      await vi.waitFor(() => {
        const fallback = target.querySelector<HTMLTextAreaElement>('textarea[readonly]');
        expect(fallback).not.toBeNull();
        expect(fallback!.value).toContain('Highlighted Android passage');
      });
      const statuses = Array.from(target.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent?.trim() ?? '',
      );
      expect(statuses).toContain('Copy the Markdown from the field below.');
      expect(exportButton.disabled).toBe(false);
      expect(writeFileMock).not.toHaveBeenCalled();
    });
  });

  it('loads and persists bookmarks, history, and annotations using readerPreferenceKeys', async () => {
    const keys = readerPreferenceKeys('book-prefs');
    const initialBookmark = {
      id: 'epubcfi(/6/4!/4/2)|chapter-1.xhtml',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'chapter-1.xhtml',
      percentage: 0.25,
      label: 'Opening bookmark',
      savedAt: '2026-01-01T00:00:00.000Z',
    };
    const initialAnnotation = {
      id: '2026:epubcfi(/6/2!/4/2)',
      cfi: 'epubcfi(/6/2!/4/2)',
      excerpt: 'Saved excerpt',
      note: 'Saved note',
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [keys.bookmarks, serializeLocations([initialBookmark])],
        [keys.annotations, serializeAnnotations([initialAnnotation])],
      ]),
    );

    let onLocationChange:
      | ((
          location: SessionModule.ReaderLocation,
          origin: SessionModule.ReaderLocationOrigin,
        ) => void)
      | undefined;
    let onSelectionChange: ((selection: SessionModule.ReaderSelection | null) => void) | undefined;

    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        relocated: typeof onLocationChange,
        _tap: unknown,
        selected: typeof onSelectionChange,
      ) => {
        onLocationChange = relocated;
        onSelectionChange = selected;
      },
    );

    const savedPreferences = new Map<string, string>();
    setPreferencesMock.mockImplementation(async (entries: ReadonlyMap<string, string>) => {
      for (const [key, value] of entries) {
        savedPreferences.set(key, value);
      }
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:prefs-book',
        bookId: 'book-prefs',
        title: 'Preferences Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    expect(getPreferencesMock).toHaveBeenCalledWith([
      'appearance',
      keys.bookmarks,
      keys.history,
      keys.annotations,
      keys.noteMeta,
      returnStackPreferenceKey('book-prefs'),
    ]);
    expect(updateHighlightsMock).toHaveBeenCalledWith([initialAnnotation]);

    onLocationChange?.(
      {
        cfi: initialBookmark.cfi,
        href: initialBookmark.href,
        percentage: initialBookmark.percentage,
        pageIndex: 0,
        pageCount: 4,
        spineIndex: 0,
        xpath: '/body/p[1]',
      },
      'page',
    );
    flushSync();

    await vi.waitFor(() => {
      expect(parseLocationHistory(savedPreferences.get(keys.history) ?? null)).toHaveLength(1);
    });

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    flushSync();

    const toggleBookmarkButton = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="bookmark-current"]',
    );
    expect(toggleBookmarkButton?.textContent).toContain('Remove bookmark at this page');

    toggleBookmarkButton!.click();
    flushSync();

    const confirmDeleteButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete bookmark');
    expect(confirmDeleteButton).toBeDefined();
    confirmDeleteButton!.click();
    flushSync();
    expect(toggleBookmarkButton?.textContent).toContain('Bookmark this page');

    await vi.waitFor(() => {
      expect(parseBookmarks(savedPreferences.get(keys.bookmarks) ?? null)).toEqual([]);
    });

    target.querySelector<HTMLButtonElement>('[aria-label="Close bookmarks and history"]')!.click();
    flushSync();

    onSelectionChange?.({
      cfi: 'epubcfi(/6/4!/4/8)',
      text: 'Freshly highlighted text',
    });
    flushSync();

    const highlightButton = [...target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Highlight',
    );
    expect(highlightButton).toBeDefined();
    highlightButton!.click();
    flushSync();

    await vi.waitFor(() => {
      const persistedAnnotations = parseAnnotations(savedPreferences.get(keys.annotations) ?? null);
      expect(persistedAnnotations).toHaveLength(2);
      expect(persistedAnnotations[1]?.excerpt).toBe('Freshly highlighted text');
    });
  });

  it('swaps tap zones, updates keyboard help and shortcuts, maps RTL and vertical arrow keys, fills progress RTL, and adds no new appearance toggles', async () => {
    type EmitLocation = (
      location: SessionModule.ReaderLocation,
      origin: SessionModule.ReaderLocationOrigin,
    ) => void;
    const listeners: { onLoc?: EmitLocation } = {};

    openSessionMock.mockImplementationOnce(async (_viewport, _cfi, _xpath, _pct, _app, onLoc) => {
      listeners.onLoc = onLoc as EmitLocation;
      (onLoc as EmitLocation)(
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          xpath: '//body/DocFragment[1]/body/p[1]',
          href: 'chapter-1.xhtml',
          percentage: 0.4,
          spineIndex: 0,
          pageIndex: 1,
          pageCount: 5,
          direction: 'rtl',
          axis: 'horizontal',
        },
        'restore',
      );
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:rtl-book',
        bookId: 'book-rtl',
        title: 'Arabic Novel',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.dataset.direction).toBe('rtl');
    expect(shell.dataset.axis).toBe('horizontal');

    const tapButtons = target.querySelectorAll<HTMLButtonElement>('.tap-zones button');
    expect(tapButtons).toHaveLength(3);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Next page');
    expect(tapButtons[0]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowDown PageDown Space',
    );
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Previous page');
    expect(tapButtons[2]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowRight ArrowUp PageUp Shift+Space',
    );

    const keyboardHelp = target.querySelector('#reader-keyboard-help');
    expect(keyboardHelp?.textContent).toContain(
      'Use Right, Up, Page Up, or Shift+Space for the previous page.',
    );
    expect(keyboardHelp?.textContent).toContain(
      'Use Left, Down, Page Down, or Space for the next page.',
    );

    const progress = target.querySelector<HTMLElement>('.reader-progress');
    expect(progress?.getAttribute('dir')).toBe('rtl');

    tapButtons[0]?.click();
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(1));
    tapButtons[2]?.click();
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(1));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(2));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(2));

    listeners.onLoc?.(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '//body/DocFragment[2]/body/p[1]',
        href: 'chapter-2.xhtml',
        percentage: 0.6,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 8,
        direction: 'rtl',
        axis: 'vertical',
      },
      'page',
    );
    flushSync();

    expect(shell.dataset.axis).toBe('vertical');
    expect(tapButtons[0]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowDown PageDown Space',
    );
    expect(tapButtons[2]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowRight ArrowUp PageUp Shift+Space',
    );
    expect(keyboardHelp?.textContent).toContain(
      'Use Right, Up, Page Up, or Shift+Space for the previous page.',
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(3));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(3));

    tapButtons[1]?.click();
    flushSync();
    const scrubber = target.querySelector<HTMLInputElement>('.reader-scrubber-range');
    expect(scrubber?.getAttribute('dir')).toBe('rtl');
    const appearanceButton = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="reader-appearance"]',
    );
    appearanceButton?.click();
    flushSync();

    const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
    expect(appearancePanel).not.toBeNull();
    expect(appearancePanel.textContent).not.toMatch(/writing[- ]mode|right-to-left|\brtl\b/i);
  });

  it('exposes bundled reading, accessible, dyslexic, and publisher font options in the appearance panel', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:font-options-book',
        bookId: 'book-4',
        title: 'Font Options Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const revealButton = target.querySelector<HTMLButtonElement>('.reader-top-reveal');
    expect(revealButton).not.toBeNull();
    revealButton!.click();
    flushSync();

    const textButton = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-appearance"]',
    );
    expect(textButton).not.toBeNull();
    textButton!.click();
    flushSync();

    const fontSelect = target.querySelector<HTMLSelectElement>('#reader-appearance select');
    expect(fontSelect).not.toBeNull();
    const options = Array.from(fontSelect!.options).map((option) => ({
      value: option.value,
      label: option.textContent?.trim(),
    }));
    expect(options).toEqual([
      { value: 'book', label: 'Book serif' },
      { value: 'sans', label: 'Modern sans' },
      { value: 'accessible', label: 'Accessible' },
      { value: 'dyslexic', label: 'OpenDyslexic' },
      { value: 'publisher', label: 'Publisher default' },
    ]);
  });

  it('flushes final teardown relocations synchronously before clearing reader ownership while preserving selection note drafts', async () => {
    const keys = readerPreferenceKeys('book-teardown');
    const lifecycleOrder: string[] = [];
    let onLocationCallback:
      | ((
          location: SessionModule.ReaderLocation,
          origin: SessionModule.ReaderLocationOrigin,
        ) => void)
      | null = null;
    let onSelectionCallback: ((selection: SessionModule.ReaderSelection | null) => void) | null =
      null;

    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _percentage: number | null,
        _appearance: unknown,
        onLocation: typeof onLocationCallback,
        _onTapZone: unknown,
        onSelection: typeof onSelectionCallback,
      ) => {
        onLocationCallback = onLocation;
        onSelectionCallback = onSelection;
      },
    );
    destroySessionMock.mockImplementationOnce(() => {
      lifecycleOrder.push('session.destroy');
      onLocationCallback?.(
        {
          cfi: 'epubcfi(/6/2!/4/2/99:0)',
          xpath: '//body/p[99]',
          href: 'chapter-1.xhtml',
          percentage: 0.99,
          spineIndex: 0,
          pageIndex: 98,
          pageCount: 100,
        },
        'page',
      );
    });

    const savedPreferences = new Map<string, string>();
    setPreferencesMock.mockImplementation(async (entries: ReadonlyMap<string, string>) => {
      for (const [key, value] of entries) {
        savedPreferences.set(key, value);
      }
    });

    const onRelocated = vi.fn((loc: SessionModule.ReaderLocation) => {
      lifecycleOrder.push(`relocated:${loc.cfi}`);
    });
    const onMountChange = vi.fn((isMounted: boolean) => {
      lifecycleOrder.push(`mount:${isMounted}`);
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:teardown-book',
        bookId: 'book-teardown',
        title: 'Teardown Book',
        onBack: vi.fn(),
        onRelocated,
        onMountChange,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(onLocationCallback).not.toBeNull();
      expect(onSelectionCallback).not.toBeNull();
    });

    onLocationCallback!(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/p[1]',
        href: 'chapter-1.xhtml',
        percentage: 0.01,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 100,
      },
      'restore',
    );
    onSelectionCallback!({
      cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:12)',
      text: 'Important passage',
    });
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('button[aria-controls="reader-annotations"]')?.click();
    flushSync();

    const noteTextarea = target.querySelector<HTMLTextAreaElement>('form textarea');
    expect(noteTextarea).not.toBeNull();
    noteTextarea!.value = 'Draft note in progress';
    noteTextarea!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    onLocationCallback!(
      {
        cfi: 'epubcfi(/6/2!/4/2/2:0)',
        xpath: '//body/p[2]',
        href: 'chapter-1.xhtml',
        percentage: 0.02,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 100,
      },
      'page',
    );
    flushSync();
    expect(target.textContent).toContain('Important passage');
    expect(onRelocated).toHaveBeenCalledTimes(1);

    lifecycleOrder.length = 0;
    await unmount(mounted);
    mounted = null;

    expect(lifecycleOrder).toEqual([
      'session.destroy',
      'relocated:epubcfi(/6/2!/4/2/99:0)',
      'mount:false',
    ]);
    expect(onRelocated).toHaveBeenCalledTimes(2);
    expect(parseLocationHistory(savedPreferences.get(keys.history) ?? null)[0]?.cfi).toBe(
      'epubcfi(/6/2!/4/2/99:0)',
    );
  });

  it('syncs SystemBars style with reading mode and restores shell style on exit', async () => {
    nativeState.isNative = true;
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ mode: 'light' })]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:native-book',
        bookId: 'book-4',
        title: 'Native Book',
        defaultMode: 'dark',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
      expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'LIGHT' });
      expect(systemBarsHideMock).toHaveBeenCalledWith({ animation: 'NONE' });
      expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });
    });

    const showControlsButton = target.querySelector<HTMLButtonElement>('.reader-top-reveal');
    expect(showControlsButton).not.toBeNull();
    showControlsButton?.click();
    flushSync();

    const textButton = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="reader-appearance"]',
    );
    expect(textButton).not.toBeNull();
    textButton?.click();
    flushSync();

    const darkButton = Array.from(target.querySelectorAll('#reader-appearance button')).find(
      (btn) => btn.textContent?.trim() === 'Dark',
    ) as HTMLButtonElement | undefined;
    expect(darkButton).toBeDefined();
    systemBarsSetStyleMock.mockClear();
    darkButton?.click();
    flushSync();

    await vi.waitFor(() => {
      expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'DARK' });
    });

    const sepiaButton = Array.from(target.querySelectorAll('#reader-appearance button')).find(
      (btn) => btn.textContent?.trim() === 'Sepia',
    ) as HTMLButtonElement | undefined;
    expect(sepiaButton).toBeDefined();
    systemBarsSetStyleMock.mockClear();
    sepiaButton?.click();
    flushSync();

    await vi.waitFor(() => {
      expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'LIGHT' });
    });
    const shell = target.querySelector<HTMLElement>('.reader-shell');
    expect(shell?.getAttribute('data-mode')).toBe('sepia');
    expect(shell?.style.colorScheme).toBe('light');
    expect(sepiaButton?.getAttribute('aria-pressed')).toBe('true');

    const lightButton = Array.from(target.querySelectorAll('#reader-appearance button')).find(
      (btn) => btn.textContent?.trim() === 'Light',
    ) as HTMLButtonElement | undefined;
    systemBarsSetStyleMock.mockClear();
    lightButton?.click();
    flushSync();

    await vi.waitFor(() => {
      expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'LIGHT' });
    });

    systemBarsSetStyleMock.mockClear();
    systemBarsShowMock.mockClear();
    readerChromeSetEnabledMock.mockClear();

    await unmount(mounted);
    mounted = null;

    await vi.waitFor(() => {
      expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'DARK' });
      expect(systemBarsShowMock).toHaveBeenCalledWith({ animation: 'NONE' });
      expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: false });
    });
  });

  it('shows the Android status bar with the controls while pinning the page position', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:status-bar',
        bookId: 'book-status-bar',
        title: 'Status Bar',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => {
      expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });
    });
    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(readerChromeSetStatusBarMock).not.toHaveBeenCalled();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    flushSync();
    await vi.waitFor(() => {
      expect(readerChromeSetStatusBarMock).toHaveBeenLastCalledWith({ visible: true });
    });
    expect(shell.style.getPropertyValue('--reader-viewport-top')).toMatch(/^\d+px$/);

    syncViewportLayoutMock.mockClear();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    window.dispatchEvent(escape);
    flushSync();
    await vi.waitFor(() => {
      expect(readerChromeSetStatusBarMock).toHaveBeenLastCalledWith({ visible: false });
      expect(shell.style.getPropertyValue('--reader-viewport-top')).toBe('');
    });
    // Releasing the pin grows the viewport: the session must be synced so a
    // resize deferred behind a pending page turn is applied, not stranded.
    expect(syncViewportLayoutMock).toHaveBeenCalledOnce();
  });

  it('locks the saved Android orientation only while the reader is open', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ orientation: 'landscape' })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:orientation',
        bookId: 'book-orientation',
        title: 'Orientation',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => {
      expect(readerChromeSetOrientationMock).toHaveBeenLastCalledWith({ orientation: 'landscape' });
    });
    expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });

    readerChromeSetEnabledMock.mockClear();
    await unmount(mounted);
    mounted = null;
    // Disabling reader chrome releases the native lock.
    await vi.waitFor(() =>
      expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: false }),
    );
  });

  it('cycles the reading details between page, chapter time, and book time', async () => {
    sessionConfig.spineHrefs = ['c1.xhtml', 'c2.xhtml'];
    const countSectionWords = vi.fn(async () => 2_000);
    (MockReaderSession.prototype as { countSectionWords?: unknown }).countSectionWords =
      countSectionWords;
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:time-left',
          bookId: 'book-time-left',
          title: 'Time Left',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
      sessionHooks.onLocation?.(
        {
          cfi: 'epubcfi(/6/2!/4/2)',
          xpath: null,
          percentage: 0,
          href: 'c1.xhtml',
          spineIndex: 0,
          pageIndex: 0,
          pageCount: 10,
        },
        'page',
      );
      await settle();
      await vi.waitFor(() => expect(countSectionWords).toHaveBeenCalledTimes(2), {
        timeout: 3_000,
      });
      await settle();

      target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
      flushSync();
      const detail = await vi.waitFor(() => {
        const button = target.querySelector<HTMLButtonElement>('.reader-progress-detail');
        expect(button?.textContent).toContain('Page 1 of 10');
        return button!;
      });
      detail.click();
      flushSync();
      // 2,000 words at the default 238 wpm.
      expect(detail.textContent?.trim()).toBe('9 min left in chapter');
      detail.click();
      flushSync();
      expect(detail.textContent?.trim()).toBe('17 min left in book');
      // Cycling keeps the controls closed.
      expect(target.querySelector('.reader-controls-bottom')).toBeNull();
      detail.click();
      flushSync();
      expect(detail.textContent).toContain('Page 1 of 10');
    } finally {
      delete (MockReaderSession.prototype as { countSectionWords?: unknown }).countSectionWords;
    }
  });

  it('shows a locale clock in the reading details footer unless turned off', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ readingShortcuts: true })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:clock',
        bookId: 'book-clock',
        title: 'Clock',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
    flushSync();
    // The left slot shows the chapter by default and switches to the clock on tap.
    const left = await vi.waitFor(() => {
      const button = target.querySelector<HTMLButtonElement>(
        'footer.reader-bottom .reader-footer-left',
      );
      expect(button?.getAttribute('aria-label')).toMatch(/Tap to show the time/);
      return button!;
    });
    expect(left.querySelector('time')).toBeNull();
    left.click();
    flushSync();
    await vi.waitFor(() => {
      expect(left.querySelector('time.reader-footer-clock')?.textContent).toMatch(/\d/);
    });
    expect(left.getAttribute('aria-label')).toMatch(/Tap to show the chapter/);
    // Tapping never opens the reader controls, and the choice is saved.
    expect(target.querySelector('.reader-controls-bottom')).toBeNull();
    await vi.waitFor(() => {
      const saved = setPreferencesMock.mock.calls
        .map(([entries]) => (entries as ReadonlyMap<string, string>).get('appearance'))
        .filter(Boolean)
        .at(-1);
      expect(JSON.parse(saved!).footerLeft).toBe('clock');
    });
    left.click();
    flushSync();
    expect(left.querySelector('time')).toBeNull();
  });

  it.each([
    ['bar', false],
    ['subtle', true],
  ] as const)('draws the reading details footer with the %s style', async (footerStyle, subtle) => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ readingShortcuts: true, footerStyle })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: `blob:footer-${footerStyle}`,
        bookId: `book-footer-${footerStyle}`,
        title: 'Footer Style',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
    flushSync();
    const footer = await vi.waitFor(() => {
      const element = target.querySelector<HTMLElement>('footer.reader-bottom');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(footer.dataset.footerStyle).toBe(footerStyle);
    expect(footer.classList.contains('reader-bottom-subtle')).toBe(subtle);
    expect(footer.querySelector('.reader-footer-left')).not.toBeNull();
    expect(footer.querySelector('.reader-footer-right')).not.toBeNull();
  });

  it('saves the reading details style chosen in Reading appearance', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:footer-style-ui',
        bookId: 'book-footer-style-ui',
        title: 'Footer Style',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
    flushSync();
    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();
    const styleSelect = [...target.querySelectorAll<HTMLLabelElement>('#reader-appearance label')]
      .find((label) => label.textContent?.includes('Reading details style'))
      ?.querySelector<HTMLSelectElement>('select');
    expect(styleSelect?.value).toBe('bar');
    expect([...styleSelect!.options].map((option) => option.textContent?.trim())).toEqual([
      'Bar',
      'Subtle text',
    ]);
    styleSelect!.value = 'subtle';
    styleSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await vi.waitFor(() => {
      const saved = setPreferencesMock.mock.calls
        .map(([entries]) => (entries as ReadonlyMap<string, string>).get('appearance'))
        .filter(Boolean)
        .at(-1);
      expect(JSON.parse(saved!).footerStyle).toBe('subtle');
    });
  });

  it.each([
    ['subtle', 'always', true],
    ['subtle', 'tapped', false],
    ['bar', 'always', false],
  ] as const)(
    'with the %s style and %s visibility, shows the reading details while chrome is hidden: %s',
    async (footerStyle, footerVisibility, shown) => {
      getPreferencesMock.mockResolvedValue(
        new Map([
          ['appearance', JSON.stringify({ readingShortcuts: true, footerStyle, footerVisibility })],
        ]),
      );
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: `blob:footer-${footerStyle}-${footerVisibility}`,
          bookId: `book-footer-${footerStyle}-${footerVisibility}`,
          title: 'Footer Visibility',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(target.querySelector('.reader-progress-reveal')).not.toBeNull(),
      );
      flushSync();
      expect(target.querySelector('.reader-toolbar')).toBeNull();
      const footer = target.querySelector<HTMLElement>('footer.reader-bottom');
      if (!shown) {
        expect(footer).toBeNull();
        return;
      }
      expect(footer).not.toBeNull();
      expect(footer!.dataset.footerVisibility).toBe('always');
      expect(footer!.classList.contains('reader-bottom-subtle')).toBe(true);
      // The chip opens the full controls instead of hiding the always-on details.
      const chip = target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
      expect(chip.getAttribute('aria-pressed')).toBeNull();
      expect(chip.getAttribute('aria-label')).toBe('Show reading controls');
      chip.click();
      flushSync();
      await vi.waitFor(() => expect(target.querySelector('.reader-toolbar')).not.toBeNull());
      await vi.waitFor(() =>
        expect(
          target.querySelector('footer.reader-bottom:not(.reader-controls-bottom)'),
        ).toBeNull(),
      );
    },
  );

  it('offers the always-on choice only for the subtle reading details style', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:footer-visibility-ui',
        bookId: 'book-footer-visibility-ui',
        title: 'Footer Visibility',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
    flushSync();
    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();
    const findSelect = (text: string) =>
      [...target.querySelectorAll<HTMLLabelElement>('#reader-appearance label')]
        .find((label) => label.textContent?.includes(text))
        ?.querySelector<HTMLSelectElement>('select');
    expect(findSelect('Show reading details')).toBeUndefined();
    const styleSelect = findSelect('Reading details style')!;
    styleSelect.value = 'subtle';
    styleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    const visibilitySelect = findSelect('Show reading details');
    expect(visibilitySelect?.value).toBe('tapped');
    expect([...visibilitySelect!.options].map((option) => option.textContent?.trim())).toEqual([
      'When tapped',
      'Always',
    ]);
    visibilitySelect!.value = 'always';
    visibilitySelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await vi.waitFor(() => {
      const saved = setPreferencesMock.mock.calls
        .map(([entries]) => (entries as ReadonlyMap<string, string>).get('appearance'))
        .filter(Boolean)
        .at(-1);
      expect(JSON.parse(saved!)).toMatchObject({
        footerStyle: 'subtle',
        footerVisibility: 'always',
      });
    });
  });

  it('moves keyboard focus to the reveal button when the footer auto-hides with focus inside it', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ readingShortcuts: true })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:footer-focus',
        bookId: 'book-footer-focus',
        title: 'Footer Focus',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    const reveal = target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      reveal.focus();
      reveal.click();
      flushSync();
      const left = target.querySelector<HTMLButtonElement>(
        'footer.reader-bottom .reader-footer-left',
      )!;
      expect(left).not.toBeNull();
      // Keyboard user tabs into the footer and activates the chapter/clock toggle.
      left.focus();
      left.click();
      flushSync();
      expect(document.activeElement).toBe(left);

      // The chrome auto-hide fires 5 s later and removes the footer.
      vi.advanceTimersByTime(5_000);
      flushSync();
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(target.querySelector('footer.reader-bottom')).toBeNull());

    // Focus must not fall back to <body>; the reveal button that opened the footer is the
    // natural place (like the toolbar hide path, which refocuses the top reveal button).
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(reveal);
  });

  it('moves keyboard focus into the toolbar when the always-on chip opens the controls', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([
        [
          'appearance',
          JSON.stringify({
            readingShortcuts: true,
            footerStyle: 'subtle',
            footerVisibility: 'always',
          }),
        ],
      ]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:footer-chip-focus',
        bookId: 'book-footer-chip-focus',
        title: 'Footer Chip Focus',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    const chip = target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
    chip.focus();
    expect(document.activeElement).toBe(chip);
    chip.click();
    flushSync();
    const toolbar = await vi.waitFor(() => {
      const element = target.querySelector<HTMLElement>('.reader-toolbar');
      expect(element).not.toBeNull();
      return element!;
    });
    // The chip goes inert while the controls are open, so focus must land in the toolbar
    // instead of falling back to <body>.
    await vi.waitFor(() => expect(toolbar.contains(document.activeElement)).toBe(true));
  });

  it('keeps the always-on footer and its focus when the chrome auto-hide fires', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([
        [
          'appearance',
          JSON.stringify({
            readingShortcuts: true,
            footerStyle: 'subtle',
            footerVisibility: 'always',
          }),
        ],
      ]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:footer-always-focus',
        bookId: 'book-footer-always-focus',
        title: 'Footer Always Focus',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('footer.reader-bottom')).not.toBeNull());
    const dispatchPointer = (
      element: Element,
      type: string,
      props: { pointerId: number; pointerType: string; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: props.clientX,
        clientY: props.clientY,
      });
      Object.assign(event, { pointerId: props.pointerId, pointerType: props.pointerType });
      element.dispatchEvent(event);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // An upward swipe marks the footer as tapped-shown (footerVisible) on top of the
      // always-on details, and arms the chrome auto-hide timer.
      const bottomReveal = target.querySelector<HTMLElement>('.reader-bottom-reveal')!;
      dispatchPointer(bottomReveal, 'pointerdown', {
        pointerId: 1,
        pointerType: 'touch',
        clientX: 180,
        clientY: 830,
      });
      dispatchPointer(bottomReveal, 'pointermove', {
        pointerId: 1,
        pointerType: 'touch',
        clientX: 182,
        clientY: 790,
      });
      dispatchPointer(bottomReveal, 'pointerup', {
        pointerId: 1,
        pointerType: 'touch',
        clientX: 182,
        clientY: 790,
      });
      flushSync();
      const left = target.querySelector<HTMLButtonElement>(
        'footer.reader-bottom .reader-footer-left',
      )!;
      left.focus();
      expect(document.activeElement).toBe(left);

      vi.advanceTimersByTime(5_000);
      flushSync();
    } finally {
      vi.useRealTimers();
    }
    // The always-on details stay on screen, so focus inside them must not be moved away.
    const footer = target.querySelector<HTMLElement>('footer.reader-bottom');
    expect(footer).not.toBeNull();
    expect(footer!.dataset.footerVisibility).toBe('always');
    expect(document.activeElement).toBe(
      target.querySelector('footer.reader-bottom .reader-footer-left'),
    );
  });

  it('defines a selected word in a dialog after consent to the online lookup', async () => {
    dictionaryMocks.defineTermMock
      .mockResolvedValueOnce({ kind: 'needs-consent' })
      .mockResolvedValueOnce({
        kind: 'result',
        result: {
          term: 'fox',
          meanings: [{ partOfSpeech: 'noun', senses: [{ definition: 'A small wild canine.' }] }],
          source: 'online',
          attribution: 'Wiktionary contributors, via the Free Dictionary API',
          license: 'CC BY-SA 3.0',
        },
      });
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:define',
        bookId: 'book-define',
        title: 'Define',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());

    sessionHooks.onSelection?.({ cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:5)', text: 'Foxes!' });
    flushSync();
    const defineButton = await vi.waitFor(() => {
      const button = target.querySelector<HTMLButtonElement>('[data-reader-define]');
      expect(button?.textContent?.trim()).toBe('Define');
      return button!;
    });
    defineButton.click();
    flushSync();

    const dialog = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>('#reader-dictionary');
      expect(element?.textContent).toContain('dictionaryapi.dev');
      return element!;
    });
    expect(dictionaryMocks.defineTermMock).toHaveBeenCalledWith(
      'foxes',
      expect.objectContaining({ store: null, signal: expect.any(AbortSignal) }),
    );
    dialog.querySelector<HTMLButtonElement>('[data-dictionary-allow-online]')!.click();
    await vi.waitFor(() => {
      expect(dictionaryMocks.saveDictionarySettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ onlineLookup: true }),
      );
      expect(dialog.textContent).toContain('A small wild canine.');
      expect(dialog.textContent).toContain('CC BY-SA 3.0');
    });

    const closeButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Close',
    )!;
    closeButton.click();
    flushSync();
    await vi.waitFor(() => expect(document.querySelector('#reader-dictionary')).toBeNull());
  });

  it('offers Define only for word-sized selections', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:define-long',
        bookId: 'book-define-long',
        title: 'Define',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    sessionHooks.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:40)',
      text: 'A whole sentence is far too long to define here.',
    });
    flushSync();
    await vi.waitFor(() => expect(target.querySelector('.reader-selection-banner')).not.toBeNull());
    expect(target.querySelector('[data-reader-define]')).toBeNull();
  });

  it('drags the real neighbouring column live and slides taps and drags from the scrolled position', async () => {
    const animateCalls: Array<{ target: Element; keyframes: Keyframe[] }> = [];
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value(this: Element, keyframes: Keyframe[]) {
        animateCalls.push({ target: this, keyframes });
        return {
          finished: Promise.resolve(),
          cancel: vi.fn(),
          commitStyles: vi.fn(),
        } as unknown as Animation;
      },
    });
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:column-drag',
          bookId: 'book-column-drag',
          title: 'Column Drag',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
      const activeSession = sessionInstances.at(-1)!;
      const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
      // epub.js paginated layout: one wide column view inside a horizontally scrolled container.
      const container = document.createElement('div');
      container.className = 'epub-container';
      const view = document.createElement('div');
      view.className = 'epub-view';
      container.append(view);
      viewportEl.replaceChildren(container);
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 400 });
      Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 4000 });
      container.scrollLeft = 800;
      const scrollBy = (delta: number) => {
        container.scrollLeft += delta;
        container.dispatchEvent(new Event('scroll'));
      };
      nextSessionMock.mockImplementation(async () => scrollBy(400));
      previousSessionMock.mockImplementation(async () => scrollBy(-400));

      // A tap turn keeps the old page in place for the scroll frame, then slides it away.
      activeSession.onTap?.('next');
      await vi.waitFor(() => expect(animateCalls).toHaveLength(1));
      expect(animateCalls[0]!.target).toBe(view);
      expect(animateCalls[0]!.keyframes).toEqual([
        { transform: 'translate3d(400px, 0, 0)' },
        { transform: 'translate3d(0px, 0, 0)' },
      ]);
      expect(viewportEl.style.transform).toBe('');

      // Dragging moves the column view (revealing the real next page), not the viewport.
      const handler = activeSession.swipeDragHandler!;
      expect(handler({ phase: 'move', deltaX: -150 })).toBe(false);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      expect(view.style.transform).toBe('translate3d(-150px, 0px, 0px)');
      expect(viewportEl.style.transform).toBe('');

      // Releasing lets the session turn at once; the slide continues from the finger.
      expect(handler({ phase: 'end', deltaX: -150, action: 'next' })).toBe(false);
      activeSession.onTap?.('next');
      await vi.waitFor(() => expect(animateCalls).toHaveLength(2));
      expect(animateCalls[1]!.keyframes[0]).toEqual({ transform: 'translate3d(250px, 0, 0)' });

      // A short drag snaps back.
      handler({ phase: 'move', deltaX: 60 });
      handler({ phase: 'end', deltaX: 60, action: null });
      await vi.waitFor(() => expect(animateCalls).toHaveLength(3));
      expect(animateCalls[2]!.keyframes.at(-1)).toEqual({ transform: 'translate3d(0px, 0, 0)' });
    } finally {
      nextSessionMock.mockReset();
      nextSessionMock.mockImplementation(() => Promise.resolve());
      previousSessionMock.mockReset();
      previousSessionMock.mockImplementation(() => Promise.resolve());
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('lets the page follow a horizontal drag and finishes the turn after it slides out', async () => {
    const animateCalls: Keyframe[][] = [];
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: (keyframes: Keyframe[]) => {
        animateCalls.push(keyframes);
        return {
          finished: Promise.resolve(),
          cancel: vi.fn(),
          commitStyles: vi.fn(),
        } as unknown as Animation;
      },
    });
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:page-drag',
          bookId: 'book-drag',
          title: 'Page Drag',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
      const activeSession = sessionInstances.at(-1)!;
      const handler = activeSession.swipeDragHandler!;
      expect(handler).toBeTypeOf('function');
      const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
      Object.defineProperty(viewportEl, 'clientWidth', { configurable: true, value: 400 });

      expect(handler({ phase: 'move', deltaX: -120 })).toBe(false);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      expect(viewportEl.style.transform).toBe('translate3d(-120px, 0px, 0px)');

      nextSessionMock.mockClear();
      expect(handler({ phase: 'end', deltaX: -120, action: 'next' })).toBe(true);
      expect(nextSessionMock).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledOnce());
      expect(animateCalls[0]?.at(-1)).toEqual({ transform: 'translate3d(-400px, 0, 0)' });

      // Turning the preference off hands drags back to the plain swipe turn.
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
      flushSync();
      target.querySelector<HTMLButtonElement>('button[aria-controls="reader-appearance"]')?.click();
      flushSync();
      const toggle = Array.from(
        target.querySelectorAll<HTMLLabelElement>('#reader-appearance label'),
      ).find((label) => label.textContent?.trim() === 'Animate page turns');
      const checkbox = toggle?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(checkbox?.checked).toBe(true);
      checkbox?.click();
      flushSync();
      expect(checkbox?.checked).toBe(false);
      expect(handler({ phase: 'move', deltaX: -30 })).toBe(false);
      expect(viewportEl.style.transform).toBe('');
    } finally {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('rubber-bands the last page back when a drag past 30% hits the end of the book', async () => {
    const animateCalls: Keyframe[][] = [];
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: (keyframes: Keyframe[]) => {
        animateCalls.push(keyframes);
        return {
          finished: Promise.resolve(),
          cancel: vi.fn(),
          commitStyles: vi.fn(),
        } as unknown as Animation;
      },
    });
    sessionConfig.spineHrefs = ['chapter-1.xhtml', 'chapter-2.xhtml'];
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:end-drag',
          bookId: 'book-end-drag',
          title: 'End Drag',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
      const activeSession = sessionInstances.at(-1)!;
      // Last page of the last chapter: there is no next page to turn to.
      sessionState.callbacks!.onLocation(
        makeLocation({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'chapter-2.xhtml',
          spineIndex: 1,
          pageIndex: 4,
          pageCount: 5,
          percentage: 1,
        }),
        'restore',
      );
      flushSync();
      const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
      Object.defineProperty(viewportEl, 'clientWidth', { configurable: true, value: 400 });
      nextSessionMock.mockClear();
      nextSessionMock.mockImplementation(async () => undefined); // epub.js next() at the end: no relocation

      const handler = activeSession.swipeDragHandler!;
      handler({ phase: 'move', deltaX: -160 });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      handler({ phase: 'end', deltaX: -160, action: 'next' });
      await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledOnce());
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

      // The page should rubber-band back from the finger, never slide fully out of view
      // (a blank viewport) and then slide back in.
      const offscreen = animateCalls.filter((frames) =>
        frames.some((frame) => frame.transform === 'translate3d(-400px, 0, 0)'),
      );
      expect(animateCalls.map((frames) => frames.map((f) => f.transform).join(' -> '))).toEqual([
        'translate3d(-160px, 0, 0) -> translate3d(0px, 0, 0)',
      ]);
      expect(offscreen).toHaveLength(0);
    } finally {
      sessionConfig.spineHrefs = [];
      nextSessionMock.mockReset();
      nextSessionMock.mockImplementation(() => Promise.resolve());
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('confirms validated external book links before opening them in the system browser', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:external-links',
        bookId: 'book-external',
        title: 'External Links',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    const activeSession = sessionInstances.at(-1)!;
    expect(activeSession.externalLinkHandler).toBeTypeOf('function');

    const opener = document.createElement('a');
    document.body.append(opener);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      // Unsafe schemes never reach the dialog even if a caller bypasses the session validator.
      activeSession.externalLinkHandler!('javascript:alert(1)', opener);
      flushSync();
      expect(target.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull();

      activeSession.externalLinkHandler!('https://archiveofourown.org/works/1', opener);
      flushSync();
      await vi.waitFor(() => {
        expect(target.textContent).toContain('Open link in browser?');
        expect(target.textContent).toContain('archiveofourown.org');
      });
      const cancel = Array.from(target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Cancel',
      );
      cancel?.click();
      flushSync();
      await vi.waitFor(() => expect(target.textContent).not.toContain('Open link in browser?'));
      expect(clickSpy).not.toHaveBeenCalled();

      activeSession.externalLinkHandler!('https://archiveofourown.org/works/1', opener);
      flushSync();
      const confirm = await vi.waitFor(() => {
        const button = Array.from(target.querySelectorAll('button')).find(
          (btn) => btn.textContent?.trim() === 'Open link',
        );
        expect(button).toBeDefined();
        return button!;
      });
      confirm.click();
      flushSync();
      expect(clickSpy).toHaveBeenCalledOnce();
      const launched = clickSpy.mock.contexts[0] as HTMLAnchorElement;
      expect(launched.href).toBe('https://archiveofourown.org/works/1');
      expect(launched.target).toBe('_blank');
      expect(launched.rel).toBe('noopener noreferrer');
    } finally {
      clickSpy.mockRestore();
      opener.remove();
    }
  });

  it('opens the EPUB while native chrome setup is pending', async () => {
    nativeState.isNative = true;
    let releaseChrome!: () => void;
    const heldChrome = new Promise<undefined>((resolve) => {
      releaseChrome = () => resolve(undefined);
    });
    readerChromeSetEnabledMock.mockImplementationOnce(() => heldChrome);
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:native-book',
          bookId: 'book-chrome',
          title: 'Native Book',
          defaultMode: 'dark',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      await vi.waitFor(() => {
        expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });
        expect(openSessionMock).toHaveBeenCalledOnce();
      });
    } finally {
      releaseChrome();
    }
  });

  it('restores shell SystemBars style and shows bars when opening a book fails', async () => {
    nativeState.isNative = true;
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ mode: 'light' })]]),
    );
    openSessionMock.mockRejectedValueOnce(new Error('corrupt epub'));

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:broken-native-book',
        bookId: 'book-5',
        title: 'Broken Native Book',
        defaultMode: 'dark',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
      expect(systemBarsSetStyleMock.mock.calls).toEqual([
        [{ style: 'LIGHT' }],
        [{ style: 'DARK' }],
      ]);
      expect(systemBarsHideMock).toHaveBeenCalledWith({ animation: 'NONE' });
      expect(systemBarsShowMock).toHaveBeenCalledWith({ animation: 'NONE' });
      expect(readerChromeSetEnabledMock).toHaveBeenLastCalledWith({ enabled: false });
    });
  });

  it('keeps replacement Reader bars, insets chrome, and window settings intact across delayed teardown on Android and iOS', async () => {
    for (const platform of ['android', 'ios'] as const) {
      nativeState.isNative = true;
      nativeState.platform = platform;
      vi.clearAllMocks();

      getPreferencesMock
        .mockResolvedValueOnce(
          new Map([
            ['appearance', JSON.stringify({ mode: 'dark', keepAwake: false, volumeButtons: true })],
          ]),
        )
        .mockResolvedValueOnce(
          new Map([
            ['appearance', JSON.stringify({ mode: 'light', keepAwake: true, volumeButtons: true })],
          ]),
        );

      let rejectFirstOpen!: (reason?: unknown) => void;
      openSessionMock
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectFirstOpen = reject;
            }),
        )
        .mockResolvedValueOnce(undefined);

      const firstTarget = document.createElement('div');
      const secondTarget = document.createElement('div');
      document.body.append(firstTarget, secondTarget);

      document.documentElement.style.setProperty(
        '--safe-area-inset-top',
        platform === 'android' ? '24px' : '59px',
      );
      document.documentElement.style.setProperty(
        '--safe-area-inset-bottom',
        platform === 'android' ? '16px' : '34px',
      );

      let firstReader: Record<string, unknown> | null = null;
      let secondReader: Record<string, unknown> | null = null;
      try {
        firstReader = mount(Reader, {
          target: firstTarget,
          props: {
            bookUrl: `blob:first-${platform}`,
            bookId: `book-first-${platform}`,
            title: 'First Book',
            defaultMode: 'dark',
            onBack: vi.fn(),
            onRelocated: vi.fn(),
          },
        });
        flushSync();

        await vi.waitFor(() => {
          expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'DARK' });
          expect(systemBarsHideMock).toHaveBeenCalledWith({ animation: 'NONE' });
          expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });
        });

        secondReader = mount(Reader, {
          target: secondTarget,
          props: {
            bookUrl: `blob:second-${platform}`,
            bookId: `book-second-${platform}`,
            title: 'Second Book',
            defaultMode: 'dark',
            onBack: vi.fn(),
            onRelocated: vi.fn(),
          },
        });
        flushSync();

        await vi.waitFor(() => {
          expect(openSessionMock).toHaveBeenCalledTimes(2);
          expect(systemBarsSetStyleMock).toHaveBeenLastCalledWith({ style: 'LIGHT' });
          expect(keepAwakeSetEnabledMock).toHaveBeenLastCalledWith({ enabled: true });
          expect(volumeButtonsSetEnabledMock).toHaveBeenLastCalledWith({
            enabled: true,
          });
          if (platform === 'android') {
            expect(readerChromeSetPageButtonsMock).toHaveBeenLastCalledWith({ enabled: true });
          }
        });

        systemBarsSetStyleMock.mockClear();
        systemBarsHideMock.mockClear();
        systemBarsShowMock.mockClear();
        readerChromeSetEnabledMock.mockClear();
        readerChromeSetPageButtonsMock.mockClear();
        keepAwakeSetEnabledMock.mockClear();
        volumeButtonsSetEnabledMock.mockClear();

        rejectFirstOpen(new Error('delayed open failure'));
        await settle();
        await unmount(firstReader);
        firstReader = null;
        await settle();

        expect(systemBarsShowMock).not.toHaveBeenCalled();
        expect(systemBarsSetStyleMock).not.toHaveBeenCalled();
        expect(readerChromeSetEnabledMock).not.toHaveBeenCalledWith({ enabled: false });
        expect(readerChromeSetPageButtonsMock).not.toHaveBeenCalledWith({ enabled: false });
        expect(keepAwakeSetEnabledMock).not.toHaveBeenCalledWith({ enabled: false });
        expect(volumeButtonsSetEnabledMock).not.toHaveBeenCalledWith({ enabled: false });
        expect(secondTarget.querySelector('.reader-shell')?.getAttribute('data-mode')).toBe(
          'light',
        );
        expect(document.title).toContain('Second Book');
        expect(document.documentElement.style.getPropertyValue('--safe-area-inset-top')).toBe(
          platform === 'android' ? '24px' : '59px',
        );
        expect(document.documentElement.style.getPropertyValue('--safe-area-inset-bottom')).toBe(
          platform === 'android' ? '16px' : '34px',
        );

        await unmount(secondReader);
        secondReader = null;

        await vi.waitFor(() => {
          expect(systemBarsSetStyleMock).toHaveBeenCalledWith({ style: 'DARK' });
          expect(systemBarsShowMock).toHaveBeenCalledWith({ animation: 'NONE' });
          expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: false });
          if (platform === 'android') {
            expect(readerChromeSetPageButtonsMock).toHaveBeenCalledWith({ enabled: false });
          }
          expect(keepAwakeSetEnabledMock).toHaveBeenCalledWith({ enabled: false });
          expect(volumeButtonsSetEnabledMock).toHaveBeenCalledWith({ enabled: false });
        });
      } finally {
        if (firstReader) await unmount(firstReader);
        if (secondReader) await unmount(secondReader);
        document.documentElement.style.removeProperty('--safe-area-inset-top');
        document.documentElement.style.removeProperty('--safe-area-inset-bottom');
        firstTarget.remove();
        secondTarget.remove();
      }
    }
  });

  it('preserves selection and note drafts across close, navigation, and resize/reflow while clearing unedited selections on navigation', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:draft-book',
        bookId: 'book-draft',
        title: 'Draft Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    const shell = target.querySelector<HTMLElement>('.reader-shell');
    expect(shell?.style.getPropertyValue('--reader-margin')).toBe('24px');

    sessionState.callbacks!.onLocation(makeLocation(), 'restore');
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:14)',
      text: 'Selected passage',
    });
    flushSync();

    expect(target.querySelector('.reader-bottom-overlays .reader-selection-banner')).not.toBeNull();

    // Without a draft, navigation clears selectedText.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:0)', pageIndex: 1 }),
      'page',
    );
    flushSync();
    expect(target.querySelector('.reader-selection-banner')).toBeNull();

    // Open Notes with an active selection and verify restore/resize reflow while open keeps it.
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/4,/1:0,/1:18)',
      text: 'Guarded quote',
    });
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');

    // Simulate soft-keyboard / viewport resize reflow before typing a draft.
    sessionState.callbacks!.onSelection?.(null);
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:6)', pageIndex: 1 }),
      'restore',
    );
    flushSync();
    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');

    // Type a selection note draft; closing, resizing/reflowing, and navigating must preserve both.
    const draftTextarea = target.querySelector<HTMLTextAreaElement>(
      '#reader-annotations textarea',
    )!;
    draftTextarea.value = 'In-progress selection note';
    draftTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Simulate margin slider / viewport resize reflow + navigation while panel is closed.
    sessionState.callbacks!.onSelection?.(null);
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/6/1:0)', percentage: 0.5 }),
      'restore',
    );
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/4!/4/2/1:0)', href: 'chapter-2.xhtml', percentage: 0.6 }),
      'page',
    );
    flushSync();

    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Reopen Notes and confirm both selectedText and annotationDraft survived.
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');
    expect(target.querySelector<HTMLTextAreaElement>('#reader-annotations textarea')?.value).toBe(
      'In-progress selection note',
    );
  });

  it('caps bookmarks at MAX_BOOKMARKS with an alert and allows adding after deleting one', async () => {
    const fullBookmarks: StoredReaderLocation[] = Array.from(
      { length: MAX_BOOKMARKS },
      (_, index) => ({
        id: `epubcfi(/6/2!/4/${index + 1})|chapter-1.xhtml`,
        cfi: `epubcfi(/6/2!/4/${index + 1})`,
        href: 'chapter-1.xhtml',
        percentage: 0.1,
        label: `Bookmark ${index + 1}`,
        savedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    getPreferencesMock.mockResolvedValueOnce(
      new Map([[readerPreferenceKeys('book-bm').bookmarks, serializeLocations(fullBookmarks)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:bm-book',
        bookId: 'book-bm',
        title: 'Bookmark Cap Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/9!/4/2/1:0)', href: 'overflow.xhtml' }),
      'restore',
    );
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')?.click();
    flushSync();

    setPreferencesMock.mockClear();
    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-bookmarks [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_BOOKMARKS} bookmarks per book.`,
    );
    expect(setPreferencesMock).not.toHaveBeenCalled();

    // Deleting a bookmark clears the limit message once confirmed and frees a slot.
    target.querySelector<HTMLButtonElement>('[aria-label="Delete Bookmark 1"]')?.click();
    flushSync();
    expect(target.querySelector('#reader-bookmarks [role="alert"]')).not.toBeNull();
    const confirmDeleteBookmarkButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete bookmark');
    expect(confirmDeleteBookmarkButton).toBeDefined();
    confirmDeleteBookmarkButton!.click();
    flushSync();
    expect(target.querySelector('#reader-bookmarks [role="alert"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-bookmarks [role="alert"]')).toBeNull();
    expect(
      target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')
        ?.textContent,
    ).toContain('Remove bookmark at this page');
  });

  it('caps annotations at MAX_ANNOTATIONS, retains annotationDrafts across navigation and reflow, and updates --reader-margin', async () => {
    const fullAnnotations: StoredAnnotation[] = Array.from(
      { length: MAX_ANNOTATIONS },
      (_, index) => ({
        id: `2026:epubcfi(/6/2!/4/${index + 1})`,
        cfi: `epubcfi(/6/2!/4/${index + 1})`,
        excerpt: `Saved quote ${index + 1}`,
        note: `Saved note ${index + 1}`,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [readerPreferenceKeys('book-ann').annotations, serializeAnnotations(fullAnnotations)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:ann-book',
        bookId: 'book-ann',
        title: 'Annotation Cap Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    sessionState.callbacks!.onLocation(makeLocation(), 'restore');
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();

    setPreferencesMock.mockClear();
    const bannerButtons = Array.from(
      target.querySelectorAll<HTMLButtonElement>('.reader-selection-banner button'),
    );
    const highlightBtn = bannerButtons.find((btn) => btn.textContent?.trim() === 'Highlight')!;
    highlightBtn.click();
    flushSync();

    // Opens annotations panel with limit alert without falsely reporting or persisting a save.
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(target.querySelector('#reader-annotations [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_ANNOTATIONS} highlights per book.`,
    );
    expect(setPreferencesMock).not.toHaveBeenCalled();

    // Start editing an existing highlight's note, then switch to Reading appearance -> saved-note edit resets cleanly on panel switch.
    target.querySelector<HTMLButtonElement>('[aria-label="Edit note for Saved quote 1"]')?.click();
    flushSync();
    const noteEditor = target.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    )!;
    noteEditor.value = 'Unsaved card edit cleared on panel switch';
    noteEditor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Switch to Reading appearance and change Page margins -> updates --reader-margin.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')?.click();
    flushSync();
    const marginInput = target.querySelector<HTMLInputElement>('[aria-label="Page margins"]')!;
    marginInput.value = '48';
    marginInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.style.getPropertyValue('--reader-margin')).toBe('48px');

    // Simulate viewport resize reflow + page navigation.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/8/1:0)', pageIndex: 1 }),
      'restore',
    );
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/4!/4/2/1:0)', href: 'chapter-2.xhtml' }),
      'page',
    );
    flushSync();

    // Reopen Notes: saved-card edit state and per-card drafts were cleared when switching panels, so all cards render in read mode.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();
    expect(target.querySelector('[data-reader-focus="annotation-editor"]')).toBeNull();

    // Delete one highlight to free a slot, then save a new highlight.
    target
      .querySelector<HTMLButtonElement>('[aria-label="Delete highlight Saved quote 2"]')
      ?.click();
    flushSync();
    const confirmDeleteHighlightButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete highlight');
    expect(confirmDeleteHighlightButton).toBeDefined();
    confirmDeleteHighlightButton!.click();
    flushSync();

    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();
    target
      .querySelector<HTMLFormElement>('#reader-annotations form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSync();

    expect(target.querySelector('#reader-annotations [role="alert"]')).toBeNull();
    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Highlight saved.');
  });

  it('isolates background siblings and presentation backdrop across all reader modals', async () => {
    let syncMode: 'synced' | 'conflict' = 'synced';
    const onSyncLatest = vi.fn(() =>
      syncMode === 'synced'
        ? Promise.resolve(null)
        : Promise.resolve({
            xpath: '/body/DocFragment[2]/body/p[4]',
            percentage: 0.7,
            accept: () => Promise.reject(new Error('Sync jump failed')),
          }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-isolation',
        title: 'Isolation Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.25,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 4,
      },
      'restore',
    );
    await settle();

    const main = target.querySelector<HTMLElement>('main.reader-shell')!;
    const srHeading = target.querySelector<HTMLElement>('h1.sr-only')!;
    const selectionStatus = target.querySelector<HTMLElement>('p.sr-only[role="status"]')!;
    const liveLocation = target.querySelector<HTMLElement>('p.sr-only[aria-live="polite"]')!;
    const keyboardHelp = target.querySelector<HTMLElement>('#reader-keyboard-help')!;
    const progressBar = target.querySelector<HTMLElement>('.reader-progress[role="progressbar"]')!;

    const expectBackgroundInert = (expected: boolean) => {
      expect(main.getAttribute('aria-describedby')).toBe(expected ? null : 'reader-keyboard-help');
      expect(isInertOrInsideInert(srHeading)).toBe(expected);
      expect(isInertOrInsideInert(selectionStatus)).toBe(expected);
      expect(isInertOrInsideInert(liveLocation)).toBe(expected);
      expect(isInertOrInsideInert(keyboardHelp)).toBe(expected);
      expect(isInertOrInsideInert(progressBar)).toBe(expected);
    };

    expectBackgroundInert(false);

    // Reveal controls and trigger a synced toast so readerSyncMessage is also rendered
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();

    const syncToast = Array.from(target.querySelectorAll<HTMLElement>('p[role="status"]')).find(
      (node) => node.textContent?.includes('Reading progress synced.'),
    );
    expect(syncToast).toBeDefined();
    expect(isInertOrInsideInert(syncToast!)).toBe(false);

    const subpanels = [
      { control: 'reader-appearance', panelId: '#reader-appearance' },
      { control: 'reader-contents', panelId: '#reader-contents' },
      { control: 'reader-bookmarks', panelId: '#reader-bookmarks' },
      { control: 'reader-annotations', panelId: '#reader-annotations' },
      { control: 'reader-search', panelId: '#reader-search' },
    ] as const;

    for (const { control, panelId } of subpanels) {
      target.querySelector<HTMLButtonElement>(`[aria-controls="${control}"]`)!.click();
      await settle();

      const panel = target.querySelector<HTMLElement>(panelId);
      expect(panel).not.toBeNull();
      expect(isInertOrInsideInert(panel)).toBe(false);
      expectBackgroundInert(true);
      expect(isInertOrInsideInert(syncToast!)).toBe(true);

      for (const dialogStatus of panel!.querySelectorAll<HTMLElement>('[role="status"]')) {
        expect(isInertOrInsideInert(dialogStatus)).toBe(false);
      }

      expect(target.querySelector('.reader-panel-backdrop')).toBeNull();
      const backdrop = panel!.parentElement as HTMLElement | null;
      expect(backdrop).not.toBeNull();
      expect(backdrop!.classList.contains('dialog-backdrop-reader-sheet')).toBe(true);
      expect(backdrop!.tagName).toBe('DIV');
      expect(backdrop!.getAttribute('role')).toBe('presentation');
      expect(backdrop!.getAttribute('aria-hidden')).toBeNull();

      // Clicking the presentation backdrop still closes the active panel
      backdrop!.click();
      await settle();
      expect(target.querySelector(panelId)).toBeNull();
      expectBackgroundInert(false);
      expect(isInertOrInsideInert(syncToast!)).toBe(false);
    }

    // Trigger sync conflict alertdialog, then transition to error alertdialog
    syncMode = 'conflict';
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();

    const syncDialog = target.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
    expect(syncDialog).not.toBeNull();
    expectBackgroundInert(true);

    const goToLatest = Array.from(syncDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Go to latest position'),
    )!;
    goToLatest.click();
    await settle();

    const errorDialog = Array.from(
      target.querySelectorAll<HTMLElement>('[role="alertdialog"][aria-modal="true"]'),
    ).find((dialog) => dialog.textContent?.includes('Sync jump failed'));
    expect(errorDialog).toBeDefined();
    expectBackgroundInert(true);
    expect(isInertOrInsideInert(errorDialog!.querySelector('#reader-error-description'))).toBe(
      false,
    );

    for (const wrapper of target.querySelectorAll<HTMLElement>('[role="presentation"].z-40')) {
      if (!wrapper.contains(errorDialog!)) {
        expect(isInertOrInsideInert(wrapper)).toBe(true);
      }
    }

    const dismissButton = Array.from(
      errorDialog!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Dismiss')!;
    dismissButton.click();
    await settle();
    expectBackgroundInert(false);
  });

  it('retains focus across Add note, Save highlight, Cancel, closeAnnotations, and external Tab keys', async () => {
    visiblePassagesMock.mockReturnValue([
      { cfi: 'epubcfi(/6/2!/4/2)', text: 'First visible passage on page' },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-annotations-focus',
        title: 'Annotations Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // 1. Highlight while annotationsVisible is false preserves EPUB iframe focus
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/4)',
      text: 'Quick inline highlight',
    });
    await settle();

    const highlightBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Highlight',
    )!;
    highlightBtn.focus();
    highlightBtn.click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(document.activeElement).toBe(target.querySelector('.reader-viewport iframe'));

    // 2. Add note mounts #reader-annotations and focuses annotation-editor after tick
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/6)',
      text: 'Selected passage for note',
    });
    await settle();

    const addNoteBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Add note',
    )!;
    addNoteBtn.focus();
    addNoteBtn.click();
    await settle();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(annotationsDialog).not.toBeNull();
    const noteEditor = annotationsDialog!.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    );
    expect(noteEditor).not.toBeNull();
    expect(document.activeElement).toBe(noteEditor);

    // Save edited note -> focuses annotation-edit button for that specific note
    noteEditor!.closest('form')!.requestSubmit();
    await settle();
    const editBtn = Array.from(
      annotationsDialog!.querySelectorAll<HTMLButtonElement>(
        '[data-reader-focus="annotation-edit"]',
      ),
    ).find((btn) => btn.getAttribute('aria-label')?.includes('Selected passage for note'));
    expect(editBtn).toBeDefined();
    expect(document.activeElement).toBe(editBtn);

    // External Tab and Shift+Tab from document.body trap back into #reader-annotations
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(forwardTab);
    const closeNotesBtn = annotationsDialog!.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeNotesBtn);

    (document.activeElement as HTMLElement | null)?.blur();
    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(backwardTab);
    const focusableInModal =
      annotationsDialog!.querySelectorAll<HTMLButtonElement>('button:not([disabled])');
    expect(backwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusableInModal[focusableInModal.length - 1]);

    // Closing #reader-annotations after Add note unmounted opener restores focus to Notes toolbar button
    closeNotesBtn.click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();
    const notesToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    );
    expect(document.activeElement).toBe(notesToolbarBtn);

    // 3. Save highlight on selectedText form inside #reader-annotations moves focus to saved row control
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/8)',
      text: 'Modal saved highlight excerpt',
    });
    await settle();
    notesToolbarBtn!.click();
    await settle();

    const reopenedDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const saveHighlightBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('form button[type="submit"]'),
    ).find((btn) => btn.textContent?.trim() === 'Save highlight')!;
    saveHighlightBtn.focus();
    saveHighlightBtn.closest('form')!.requestSubmit();
    await settle();

    const savedEditBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('[data-reader-focus="annotation-edit"]'),
    ).find((btn) => btn.getAttribute('aria-label')?.includes('Modal saved highlight excerpt'));
    expect(savedEditBtn).toBeDefined();
    expect(document.activeElement).toBe(savedEditBtn);

    // 4. Cancel on selectedText form focuses passage-select when visiblePassages is non-empty
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/10)',
      text: 'Canceled selection with passages',
    });
    await settle();

    const cancelWithPassagesBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelWithPassagesBtn.focus();
    cancelWithPassagesBtn.click();
    await settle();

    const passageSelect = reopenedDialog.querySelector<HTMLSelectElement>(
      '[data-reader-focus="passage-select"]',
    );
    expect(passageSelect).not.toBeNull();
    expect(document.activeElement).toBe(passageSelect);

    // 5. Cancel on selectedText form falls back to Close highlights and notes when visiblePassages is empty
    reopenedDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    visiblePassagesMock.mockReturnValue([]);

    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/12)',
      text: 'Canceled selection without passages',
    });
    await settle();
    notesToolbarBtn!.click();
    await settle();

    const emptyPassagesDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const cancelWithoutPassagesBtn = Array.from(
      emptyPassagesDialog.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelWithoutPassagesBtn.focus();
    cancelWithoutPassagesBtn.click();
    await settle();

    expect(emptyPassagesDialog.querySelector('[data-reader-focus="passage-select"]')).toBeNull();
    expect(document.activeElement).toBe(
      emptyPassagesDialog.querySelector('[aria-label="Close highlights and notes"]'),
    );
  });

  it('focuses and centers one active TOC chapter, falls back on front matter, and retains tapped single-page fragments until location.cfi changes', async () => {
    sessionConfig.spineHrefs = [
      'Text/cover.xhtml',
      'Text/part-1.xhtml',
      'Text/part-1_split_001.xhtml',
      'Text/epilogue.xhtml',
    ];
    tocMock.mockReturnValue([
      ...Array.from({ length: 12 }, (_, index) => ({
        label: `Prelude ${index + 1}`,
        href: `Text/prelude-${index + 1}.xhtml`,
        children: [],
      })),
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml#part-1',
        children: [
          {
            label: 'Chapter 1',
            href: 'Text/part-1.xhtml#ch-1',
            children: [
              {
                label: 'Scene 1.2',
                href: 'Text/part-1.xhtml#scene-2',
                children: [],
              },
            ],
          },
        ],
      },
      { label: 'Epilogue', href: 'Text/epilogue.xhtml', children: [] },
      { label: 'Epilogue (Duplicate)', href: 'Text/epilogue.xhtml', children: [] },
      ...Array.from({ length: 4 }, (_, index) => ({
        label: `Appendix ${index + 1}`,
        href: `Text/appendix-${index + 1}.xhtml`,
        children: [],
      })),
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:toc-book',
        bookId: 'book-toc',
        title: 'Omnibus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const openContents = async () => {
      const revealBtn = target.querySelector<HTMLButtonElement>(
        '.reader-top-reveal[aria-label="Show reading controls"]',
      );
      revealBtn?.click();
      await settle();
      const contentsBtn = target.querySelector<HTMLButtonElement>(
        '[aria-controls="reader-contents"]',
      );
      expect(contentsBtn).not.toBeNull();
      contentsBtn!.click();
      await settle();
    };

    // 1. Front matter before first TOC chapter highlights zero rows and focuses Close
    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'Text/cover.xhtml',
        percentage: 0.02,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'restore',
    );
    await settle();
    await openContents();

    expect(target.querySelectorAll('#reader-contents [aria-current="location"]')).toHaveLength(0);
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    );
    expect(document.activeElement).toBe(closeBtn);
    closeBtn!.click();
    await settle();

    // 2. Multi-anchor chapter centers scrollTop and focuses the single active anchor row
    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '/body/DocFragment[2]/body/h1[1]',
        href: 'Text/part-1.xhtml',
        percentage: 0.3,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 1,
        passedAnchors: ['part-1', 'ch-1'],
      },
      'page',
    );
    await settle();
    await openContents();

    const activeButtons = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0]!.textContent?.trim()).toBe('Chapter 1');
    expect(document.activeElement).toBe(activeButtons[0]);

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .dialog-body')!;
    const expectedCenterOffset = Math.floor(
      (TOC_FALLBACK_VIEWPORT_HEIGHT_PX - TOC_ROW_HEIGHT_PX) / 2,
    );
    expect(scrollContainer.scrollTop).toBe(13 * TOC_ROW_HEIGHT_PX - expectedCenterOffset);

    // 3. Tapping Scene 1.2 on a single-page multi-anchor chapter retains it until location.cfi changes
    const sceneBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
    ).find((btn) => btn.textContent?.trim() === 'Scene 1.2')!;
    displayMock.mockImplementationOnce(async () => {
      // Single-page file reports the same page start.cfi where passedAnchors only has 'part-1'
      currentHandlers()?.onRelocated(
        {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          xpath: '/body/DocFragment[2]/body/h1[1]',
          href: 'Text/part-1.xhtml',
          percentage: 0.3,
          spineIndex: 1,
          pageIndex: 0,
          pageCount: 1,
          passedAnchors: ['part-1'],
        },
        'jump',
      );
    });
    sceneBtn.click();
    await settle();
    expect(displayMock).toHaveBeenCalledWith('Text/part-1.xhtml#scene-2');
    expect(target.querySelector('#reader-contents')).toBeNull();

    await openContents();
    const retainedActive = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(retainedActive).toHaveLength(1);
    expect(retainedActive[0]!.textContent?.trim()).toBe('Scene 1.2');
    expect(document.activeElement).toBe(retainedActive[0]);
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settle();

    // 4. Advancing to split continuation section clears retained fragment and resolves backward to Scene 1.2;
    //    advancing to duplicate bare section highlights at most one row
    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        xpath: '/body/DocFragment[3]/body/p[1]',
        href: 'Text/part-1_split_001.xhtml',
        percentage: 0.55,
        spineIndex: 2,
        pageIndex: 0,
        pageCount: 2,
      },
      'page',
    );
    await settle();
    await openContents();
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settle();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        xpath: '/body/DocFragment[4]/body/p[1]',
        href: 'Text/epilogue.xhtml',
        percentage: 0.9,
        spineIndex: 3,
        pageIndex: 0,
        pageCount: 1,
      },
      'page',
    );
    await settle();
    await openContents();
    const epilogueActive = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(epilogueActive).toHaveLength(1);
    expect(epilogueActive[0]!.textContent?.trim()).toBe('Epilogue');
    expect(document.activeElement).toBe(epilogueActive[0]);
  });

  it('focuses the active virtualized TOC row on open, preserves scrollTop on Tab, and surfaces display errors', async () => {
    const totalChapters = 180;
    sessionConfig.spineHrefs = Array.from(
      { length: totalChapters },
      (_, idx) => `Text/ch-${idx + 1}.xhtml`,
    );
    tocMock.mockReturnValue(
      Array.from({ length: totalChapters }, (_, idx) => ({
        label: `Chapter ${idx + 1}`,
        href: `Text/ch-${idx + 1}.xhtml#start`,
        children: [],
      })),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:virtual-toc-book',
        bookId: 'book-virtual-toc',
        title: 'Long Serial',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/242!/4/2/1:0)',
        xpath: '/body/DocFragment[121]/body/p[1]',
        href: 'Text/ch-121.xhtml',
        percentage: 0.67,
        spineIndex: 120,
        pageIndex: 0,
        pageCount: 4,
        passedAnchors: ['start'],
      },
      'page',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settle();

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .dialog-body')!;
    const activeRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="120"]',
    );
    expect(activeRowBtn).not.toBeNull();
    expect(activeRowBtn!.getAttribute('aria-current')).toBe('location');
    expect(document.activeElement).toBe(activeRowBtn);

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(100 * TOC_ROW_HEIGHT_PX);

    // Pressing ArrowDown from focused row 120 advances to row 121 without snapping scrollTop back to row 0, and Tab wraps to Close
    const arrowDownEvent = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    activeRowBtn!.dispatchEvent(arrowDownEvent);
    await settle();
    const nextRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="121"]',
    );
    expect(nextRowBtn).not.toBeNull();
    expect(document.activeElement).toBe(nextRowBtn);
    expect(scrollContainer.scrollTop).toBe(initialScrollTop);

    // Clicking a missing section surfaces the error via openReaderError and restores focus on Dismiss
    displayMock.mockRejectedValueOnce(new Error('No Section Found'));
    nextRowBtn!.click();
    await settle();

    const errorDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(errorDialog).not.toBeNull();
    expect(errorDialog!.textContent).toContain('No Section Found');
    expect(target.querySelector('#reader-contents')).not.toBeNull();

    const dismissBtn = Array.from(errorDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    );
    expect(dismissBtn).toBeDefined();
    expect(document.activeElement).toBe(dismissBtn);

    dismissBtn!.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    expect(document.activeElement).toBe(nextRowBtn);
  });

  it('ignores stale TOC selection completions and errors after another selection or close/reopen', async () => {
    const createDeferred = () => {
      let resolve!: () => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    sessionConfig.spineHrefs = ['Text/part-1.xhtml', 'Text/epilogue.xhtml'];
    tocMock.mockReturnValue([
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml#part-1',
        children: [
          { label: 'Chapter 1', href: 'Text/part-1.xhtml#ch-1', children: [] },
          { label: 'Scene 1.2', href: 'Text/part-1.xhtml#scene-2', children: [] },
        ],
      },
      { label: 'Epilogue', href: 'Text/epilogue.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:toc-races',
        bookId: 'book-toc-races',
        title: 'Race Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const samePageLocation: ReaderLocation = {
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      xpath: '/body/DocFragment[1]/body/h1[1]',
      href: 'Text/part-1.xhtml',
      percentage: 0.25,
      spineIndex: 0,
      pageIndex: 0,
      pageCount: 1,
      passedAnchors: ['part-1'],
    };
    currentHandlers()?.onRelocated(samePageLocation, 'restore');
    await settle();

    const openContents = async () => {
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
        ?.click();
      await settle();
      const contentsBtn = target.querySelector<HTMLButtonElement>(
        '[aria-controls="reader-contents"]',
      );
      expect(contentsBtn).not.toBeNull();
      contentsBtn!.click();
      await settle();
    };

    const findTocButton = (label: string): HTMLButtonElement => {
      const btn = Array.from(
        target.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
      ).find((candidate) => candidate.textContent?.trim() === label);
      expect(btn).toBeDefined();
      return btn!;
    };

    // 1. Delayed selection followed by another selection where older settles while newer is still pending
    await openContents();
    const firstSelection = createDeferred();
    const secondSelection = createDeferred();
    displayMock
      .mockImplementationOnce(() => firstSelection.promise)
      .mockImplementationOnce(() => secondSelection.promise);

    findTocButton('Chapter 1').click();
    await settle();
    expect(target.querySelector('#reader-contents')).not.toBeNull();

    findTocButton('Scene 1.2').click();
    await settle();
    expect(displayMock).toHaveBeenNthCalledWith(1, 'Text/part-1.xhtml#ch-1');
    expect(displayMock).toHaveBeenNthCalledWith(2, 'Text/part-1.xhtml#scene-2');

    // Older selection resolves while newer selection is still in flight:
    // must not close TOC or clear pendingTocSelection owned by Scene 1.2
    firstSelection.resolve();
    await settle();
    expect(target.querySelector('#reader-contents')).not.toBeNull();

    // Newer selection relocates on same single-page CFI and resolves -> closes TOC and retains Scene 1.2
    currentHandlers()?.onRelocated(samePageLocation, 'jump');
    secondSelection.resolve();
    await settle();
    expect(target.querySelector('#reader-contents')).toBeNull();

    await openContents();
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');

    // 2. Delayed bare selection settles AFTER a newer fragment selection already completed and TOC reopened
    const staleBareSelection = createDeferred();
    displayMock
      .mockImplementationOnce(() => staleBareSelection.promise)
      .mockImplementationOnce(async () => {
        currentHandlers()?.onRelocated(samePageLocation, 'jump');
      });

    findTocButton('Epilogue').click();
    await settle();
    expect(target.querySelector('#reader-contents')).not.toBeNull();

    findTocButton('Scene 1.2').click();
    await settle();
    expect(target.querySelector('#reader-contents')).toBeNull();

    // Reopen TOC before stale bare selection resolves
    await openContents();
    const reopenedSceneBtn = findTocButton('Scene 1.2');
    expect(document.activeElement).toBe(reopenedSceneBtn);

    staleBareSelection.resolve();
    await settle();

    // Older bare selection must neither close the reopened panel nor clear Scene 1.2 state
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    expect(document.activeElement).toBe(reopenedSceneBtn);
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');

    // 3. Delayed failing selection followed by newer succeeding selection: must not show stale error or clear newer state
    const staleFailingSelection = createDeferred();
    displayMock
      .mockImplementationOnce(() => staleFailingSelection.promise)
      .mockImplementationOnce(async () => {
        currentHandlers()?.onRelocated(samePageLocation, 'jump');
      });

    findTocButton('Chapter 1').click();
    await settle();
    findTocButton('Scene 1.2').click();
    await settle();
    expect(target.querySelector('#reader-contents')).toBeNull();

    staleFailingSelection.reject(new Error('Stale selection failure'));
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    await openContents();
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');

    // 4. Delayed selection followed by close/reopen (both resolve and reject)
    const delayedBeforeReopenResolve = createDeferred();
    displayMock.mockImplementationOnce(() => delayedBeforeReopenResolve.promise);
    findTocButton('Chapter 1').click();
    await settle();

    // Close TOC and immediately reopen it while Chapter 1 display() is still pending
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settle();
    expect(target.querySelector('#reader-contents')).toBeNull();

    await openContents();
    const activeAfterReopen = findTocButton('Scene 1.2');
    expect(document.activeElement).toBe(activeAfterReopen);

    delayedBeforeReopenResolve.resolve();
    await settle();

    // Must not close the reopened TOC or overwrite Scene 1.2 with Chapter 1
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    expect(document.activeElement).toBe(activeAfterReopen);
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');

    const delayedBeforeReopenReject = createDeferred();
    displayMock.mockImplementationOnce(() => delayedBeforeReopenReject.promise);
    findTocButton('Chapter 1').click();
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settle();
    await openContents();
    const activeAfterSecondReopen = findTocButton('Scene 1.2');
    expect(document.activeElement).toBe(activeAfterSecondReopen);

    delayedBeforeReopenReject.reject(new Error('Closed panel failure'));
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    expect(document.activeElement).toBe(activeAfterSecondReopen);
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');
  });

  it('guards asynchronous virtualized TOC Tab focus completion across Escape, reopen, and top-level alerts', async () => {
    const totalChapters = 180;
    sessionConfig.spineHrefs = Array.from(
      { length: totalChapters },
      (_, idx) => `Text/ch-${idx + 1}.xhtml`,
    );
    tocMock.mockReturnValue(
      Array.from({ length: totalChapters }, (_, idx) => ({
        label: `Chapter ${idx + 1}`,
        href: `Text/ch-${idx + 1}.xhtml`,
        children: [],
      })),
    );

    const onSyncLatest = vi.fn(() =>
      Promise.resolve({
        xpath: '/body/DocFragment[5]/body/p[1]',
        percentage: 0.2,
        accept: () => Promise.resolve(),
      }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:virtual-toc-focus-race',
        bookId: 'book-virtual-toc-focus-race',
        title: 'Focus Race Serial',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'Text/ch-1.xhtml',
        percentage: 0.01,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'restore',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    const contentsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsBtn.focus();
    contentsBtn.click();
    await settle();

    const getTailRenderedRow = (): HTMLButtonElement => {
      const buttons = Array.from(
        target.querySelectorAll<HTMLButtonElement>('#reader-contents [data-toc-index]'),
      );
      // Exclude sentinel index 179 so we pick the last contiguous window row (next index not yet rendered)
      const nonSentinel = buttons.filter((btn) => Number(btn.dataset.tocIndex) < totalChapters - 1);
      return nonSentinel.at(-1)!;
    };

    // 1. ArrowDown at window boundary raced by Escape before tick settles must not move focus away from opener
    const tailRow = getTailRenderedRow();
    tailRow.focus();
    tailRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    target
      .querySelector<HTMLElement>('#reader-contents')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    await settle();

    expect(target.querySelector('#reader-contents')).toBeNull();
    expect(document.activeElement).toBe(contentsBtn);

    // 2. ArrowDown at window boundary raced by panel close + reopen must keep focus on the newly opened active row
    contentsBtn.click();
    await settle();
    const tailRowBeforeReopen = getTailRenderedRow();
    tailRowBeforeReopen.focus();
    tailRowBeforeReopen.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    contentsBtn.click();
    await settle();

    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('#reader-contents [data-toc-index="0"]'),
    );

    // 3. ArrowDown at window boundary raced by a top-level alert must not steal focus from the alertdialog
    const tailRowBeforeAlert = getTailRenderedRow();
    tailRowBeforeAlert.focus();
    tailRowBeforeAlert.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();

    const alertDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(alertDialog).not.toBeNull();
    expect(alertDialog!.contains(document.activeElement)).toBe(true);
  });

  it('skips getVisiblePassages while selectedText hides passage-select and refreshes on Cancel or Save highlight', async () => {
    visiblePassagesMock.mockClear();
    visiblePassagesMock.mockReturnValue([
      { cfi: 'epubcfi(/6/2!/4/2)', text: 'Deferred visible passage' },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-deferred-passages',
        title: 'Deferred Passages Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Active selection before opening Notes skips getVisiblePassages on openAnnotations and restore onLocation
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/4)',
      text: 'Selection hiding passage selector',
    });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    const notesToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    )!;
    notesToolbarBtn.click();
    await settle();

    const dialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(dialog).not.toBeNull();
    expect(visiblePassagesMock).not.toHaveBeenCalled();
    expect(dialog.querySelector('[data-reader-focus="passage-select"]')).toBeNull();

    currentHandlers()?.onRelocated(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:4)', pageIndex: 1 }),
      'restore',
    );
    await settle();
    expect(visiblePassagesMock).not.toHaveBeenCalled();

    // Cancel clears selectedText, refreshes stale passages once, and focuses passage-select
    const cancelBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelBtn.focus();
    cancelBtn.click();
    await settle();

    expect(visiblePassagesMock).toHaveBeenCalledTimes(1);
    const passageSelect = dialog.querySelector<HTMLSelectElement>(
      '[data-reader-focus="passage-select"]',
    );
    expect(passageSelect).not.toBeNull();
    expect(document.activeElement).toBe(passageSelect);

    // Close Notes, select text again, reopen Notes (still skipped), and Save highlight refreshes stale passages
    dialog.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!.click();
    await settle();

    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/6)',
      text: 'Saved selection with deferred passages',
    });
    await settle();
    notesToolbarBtn.click();
    await settle();
    expect(visiblePassagesMock).toHaveBeenCalledTimes(1);

    const reopenedDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const saveBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('form button[type="submit"]'),
    ).find((btn) => btn.textContent?.trim() === 'Save highlight')!;
    saveBtn.closest('form')!.requestSubmit();
    await settle();

    expect(visiblePassagesMock).toHaveBeenCalledTimes(2);
    expect(reopenedDialog.querySelector('[data-reader-focus="passage-select"]')).not.toBeNull();
  });

  it('skips getVisiblePassages while selectedText hides the passage picker and refreshes on cancel or save', async () => {
    visiblePassagesMock.mockClear();
    visiblePassagesMock.mockReturnValue([
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', text: 'Current page passage' },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:notes-book',
        bookId: 'book-4',
        title: 'Notes Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'chapter-1.xhtml',
        percentage: 0.1,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 5,
      },
      'restore',
    );
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/4/1:0,/1:0,/1:16)',
      text: 'Selected passage',
    });
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await tick();
    flushSync();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(annotationsDialog).not.toBeNull();
    expect(annotationsDialog?.textContent).toContain('Selected passage');
    expect(annotationsDialog?.querySelector('select')).toBeNull();
    expect(visiblePassagesMock).not.toHaveBeenCalled();

    // Relocating while a selection draft keeps selectedText active also skips getVisiblePassages.
    const noteTextarea = annotationsDialog?.querySelector<HTMLTextAreaElement>('textarea');
    expect(noteTextarea).not.toBeNull();
    noteTextarea!.value = 'Draft note';
    noteTextarea!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        xpath: '//body/DocFragment[1]/body/p[3]',
        href: 'chapter-1.xhtml',
        percentage: 0.3,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 5,
      },
      'page',
    );
    await tick();
    flushSync();
    expect(visiblePassagesMock).not.toHaveBeenCalled();

    // Canceling selectedText while Notes remains open refreshes visiblePassages and reveals the passage select.
    const cancelButton = [...(annotationsDialog?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    expect(cancelButton).not.toBeUndefined();
    cancelButton!.click();
    await tick();
    flushSync();

    expect(visiblePassagesMock).toHaveBeenCalledTimes(1);
    expect(annotationsDialog?.querySelector('select')?.textContent).toContain(
      'Current page passage',
    );

    // Selecting again, reopening Notes, and saving selectedText while Notes stays open also refreshes passages.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await vi.waitFor(() => {
      expect(target.querySelector('#reader-annotations')).toBeNull();
    });

    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/8/1:0,/1:0,/1:14)',
      text: 'Second excerpt',
    });
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await tick();
    flushSync();
    expect(visiblePassagesMock).toHaveBeenCalledTimes(1);

    const reopenedDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(reopenedDialog?.textContent).toContain('Second excerpt');
    reopenedDialog?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    await tick();
    flushSync();

    expect(visiblePassagesMock).toHaveBeenCalledTimes(2);
    expect(reopenedDialog?.querySelector('select')?.textContent).toContain('Current page passage');
  });

  it('refreshes visible passages without stealing modal focus when clipboard copy resolves after opening Notes', async () => {
    let resolveClipboardWrite: () => void = () => {};
    const writeTextMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClipboardWrite = resolve;
        }),
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    visiblePassagesMock.mockClear();
    visiblePassagesMock.mockReturnValue([
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', text: 'Current page passage' },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:notes-copy-race-book',
        bookId: 'book-copy-race',
        title: 'Copy Race Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'chapter-1.xhtml',
        percentage: 0.1,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 5,
      },
      'restore',
    );
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/4/1:0,/1:0,/1:14)',
      text: 'Copied excerpt',
    });
    await tick();
    flushSync();

    const copyButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Copy text',
    );
    expect(copyButton).toBeDefined();
    copyButton!.focus();
    copyButton!.click();
    expect(writeTextMock).toHaveBeenCalledWith('Copied excerpt');

    // Open Notes while clipboard write is still in flight; selectedText still hides passage select.
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await tick();
    flushSync();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(annotationsDialog).not.toBeNull();
    expect(visiblePassagesMock).not.toHaveBeenCalled();
    expect(annotationsDialog?.querySelector('select')).toBeNull();

    const closeNotesButton = annotationsDialog?.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    );
    closeNotesButton?.focus();
    expect(document.activeElement).toBe(closeNotesButton);

    // Resolving clipboard copy clears selectedText, populates visiblePassages, and keeps focus inside Notes.
    resolveClipboardWrite();
    await vi.waitFor(() => {
      expect(visiblePassagesMock).toHaveBeenCalledTimes(1);
    });
    await tick();
    flushSync();

    expect(annotationsDialog?.querySelector('select')?.textContent).toContain(
      'Current page passage',
    );
    expect(document.activeElement).toBe(closeNotesButton);
    expect(document.activeElement).not.toBe(target.querySelector('.reader-viewport iframe'));

    // Second excerpt: when focus is inside the unmounting selectedText form, resolving copy moves focus to passage-select.
    closeNotesButton?.click();
    await tick();
    flushSync();

    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/6/1:0,/1:0,/1:14)',
      text: 'Second copied excerpt',
    });
    await tick();
    flushSync();

    const copyButtonAgain = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Copy text',
    );
    expect(copyButtonAgain).toBeDefined();
    copyButtonAgain?.click();
    expect(writeTextMock).toHaveBeenLastCalledWith('Second copied excerpt');

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await tick();
    flushSync();

    const reopenedAnnotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    const saveHighlightButton = reopenedAnnotationsDialog?.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    );
    expect(saveHighlightButton).not.toBeNull();
    saveHighlightButton?.focus();
    expect(document.activeElement).toBe(saveHighlightButton);

    resolveClipboardWrite();
    await vi.waitFor(() => {
      expect(visiblePassagesMock).toHaveBeenCalledTimes(2);
    });
    await tick();
    flushSync();
    await tick();

    const passageSelect = reopenedAnnotationsDialog?.querySelector<HTMLSelectElement>(
      '[data-reader-focus="passage-select"]',
    );
    expect(passageSelect).not.toBeNull();
    expect(document.activeElement).toBe(passageSelect);
  });

  it('passes book title to ReaderSession and persists navigation relocations while skipping restore', async () => {
    const onRelocated = vi.fn();
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-title-reloc',
        title: 'Parable of the Sower',
        onBack: vi.fn(),
        onRelocated,
      },
    });
    await settle();

    const session = sessionInstances[0]!;
    expect(session.title).toBe('Parable of the Sower');
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();
    expect(onRelocated).not.toHaveBeenCalled();

    const nextLocation = makeLocation({
      cfi: 'epubcfi(/6/2!/4/4/1:0)',
      xpath: '//body/DocFragment[1]/body/p[2]',
      percentage: 0.5,
      pageIndex: 1,
      pageCount: 4,
    });
    session.onLocation?.(nextLocation, 'page');
    flushSync();
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
      ...nextLocation,
      chapterLabel: null,
    });
  });

  it('guards panel close focus against stealing focus, restores on Escape, and keeps sync alert inert behind error', async () => {
    let resolveSync!: (value: { xpath: string | null; percentage: number | null }) => void;
    const onSyncLatest = vi.fn(
      () =>
        new Promise<{ xpath: string | null; percentage: number | null }>((resolve) => {
          resolveSync = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-focus-guards',
        title: 'Wild Seed',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();
    sessionInstances[0]!.onLocation?.(makeLocation(), 'restore');
    flushSync();

    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();

    // Pressing Escape from an open modal clears inert and restores focus to its opener.
    const contentsButton = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsButton.focus();
    contentsButton.click();
    await settle();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(false);
    expect(document.activeElement).toBe(contentsButton);

    // Closing Appearance and opening Notes in the same turn does not steal focus back to Appearance.
    (document.activeElement as HTMLElement | null)?.blur();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    const appearanceDialog = target.querySelector<HTMLElement>('#reader-appearance')!;
    appearanceDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!
      .click();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(annotationsDialog.contains(document.activeElement)).toBe(true);
    expect((target.querySelector('.reader-top') as HTMLElement).inert).toBe(true);
    annotationsDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!
      .click();
    await settle();

    // Sync confirmation stays inert behind a runtime error alertdialog and regains focus on dismiss.
    (document.activeElement as HTMLElement | null)?.blur();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    flushSync();

    sessionInstances[0]!.next.mockRejectedValueOnce(new Error('Chapter unavailable.'));
    target.querySelector<HTMLButtonElement>('.tap-zones [aria-label="Next page"]')!.click();
    await settle();

    resolveSync({ xpath: '//body/DocFragment[2]/body/p[2]', percentage: 0.6 });
    await settle();

    const dialogs = target.querySelectorAll<HTMLElement>('[role="alertdialog"]');
    expect(dialogs).toHaveLength(2);
    expect((dialogs[0]!.parentElement as HTMLElement).inert).toBe(true);
    expect(dialogs[1]!.contains(document.activeElement)).toBe(true);

    Array.from(dialogs[1]!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Dismiss')!
      .click();
    await settle();

    const remainingDialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect((remainingDialog.parentElement as HTMLElement).inert).toBe(false);
    expect(remainingDialog.contains(document.activeElement)).toBe(true);

    Array.from(remainingDialog.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('Stay here'))!
      .click();
    await settle();
    expect(document.activeElement).toBe(target.querySelector('[data-reader-focus="sync-latest"]'));
  });

  it('confines top-reveal tap strip to the reserved gutter and supports touch, keyboard, and TalkBack activation without intercepting EPUB content', async () => {
    expect(readerSource).toMatch(/--reader-bottom-gutter:\s*3rem;/);
    expect(readerSource).toMatch(
      /\.reader-viewport\s*\{[^}]*top:\s*var\(--reader-viewport-top,\s*var\(--reader-safe-top\)\);[^}]*bottom:\s*calc\(var\(--reader-safe-bottom\)\s*\+\s*var\(--reader-bottom-gutter\)\);/s,
    );
    expect(readerSource).toMatch(
      /\.reader-top-reveal\s*\{[^}]*height:\s*var\(--reader-safe-top\);[^}]*pointer-events:\s*auto;/s,
    );
    expect(readerSource).not.toMatch(/\.reader-top-reveal\s*\{[^}]*pointer-events:\s*none;/s);
    expect(readerSource).not.toMatch(/\.reader-top-reveal:focus(?![-\w])[^{]*\{[^}]*height:/s);
    expect(readerSource).toMatch(
      /\.reader-top-reveal:focus-visible::after\s*\{[^}]*height:\s*max\(var\(--reader-safe-top\),\s*2\.75rem\);[^}]*pointer-events:\s*none;/s,
    );
    expect(readerSource).toMatch(
      /\.reader-bottom-reveal\s*\{[^}]*height:\s*max\(2\.5rem,\s*calc\(var\(--reader-inset-bottom\)\s*\+\s*1\.5rem\)\);/s,
    );
    expect(readerSource).toMatch(
      /@media\s*\(max-height:\s*28rem\)\s*\{[\s\S]*?\.reader-toolbar-actions\s*:global\(button\)\s*\{[^}]*min-height:\s*48px;/,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-top-reveal',
        title: 'Dawn',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const session = sessionInstances[0]!;
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();

    const frame = target.querySelector<HTMLIFrameElement>('.reader-viewport iframe')!;
    frame.setAttribute('tabindex', '-1');

    // 1. Touch tap in the reserved top gutter (detail: 1, unfocused) reveals controls without stealing EPUB frame focus,
    // and even if pointerdown focuses the button before click, toolbar focus is not forced so auto-hide keeps .reader-top-reveal unfocused.
    vi.useFakeTimers();
    try {
      frame.focus();
      const touchReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
      touchReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await settle();
      expect(target.querySelector('.reader-top')).not.toBeNull();
      expect(document.activeElement).toBe(frame);

      session.onTap?.('next');
      await settle();
      expect(session.next).toHaveBeenCalledOnce();

      session.onTap?.('center');
      await settle();
      expect(target.querySelector('.reader-top')).toBeNull();

      const mouseReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
      mouseReveal.focus();
      mouseReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await settle();
      expect(target.querySelector('.reader-top')).not.toBeNull();
      expect(target.querySelector('.reader-top')!.contains(document.activeElement)).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(target.querySelector('.reader-top')).toBeNull();
      expect(document.activeElement).not.toBe(target.querySelector('.reader-top-reveal'));
    } finally {
      vi.useRealTimers();
    }

    // 2. Keyboard activation (focused top-reveal + Enter/Space detail: 0 click) reveals controls and focuses the toolbar.
    const keyboardReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    keyboardReveal.focus();
    expect(document.activeElement).toBe(keyboardReveal);
    keyboardReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await settle();
    expect(target.querySelector('.reader-top')).not.toBeNull();
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]'),
    );

    session.onTap?.('center');
    await settle();
    expect(target.querySelector('.reader-top')).toBeNull();

    // 3. TalkBack ACTION_CLICK (detail: 0 click without prior DOM focus on topRevealButton) reveals controls
    // and transfers focus to the toolbar instead of stranding focus when .reader-top-reveal unmounts.
    frame.focus();
    const talkBackReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    talkBackReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await settle();
    expect(target.querySelector('.reader-top')).not.toBeNull();
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]'),
    );
  });

  it('keeps one ordered Back handler chain across alerts, panels, controls, footer, link returns, and exit', async () => {
    const onBack = vi.fn();
    let backHandler: (() => boolean) | null = null;
    const unregisterBack = vi.fn(() => {
      backHandler = null;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-back',
        title: 'Imago',
        onBack,
        onRelocated: vi.fn(),
        onSyncLatest: vi.fn(async () => ({
          xpath: '//body/DocFragment[2]/body/p[3]',
          percentage: 0.8,
        })),
        registerBackHandler: (handler: () => boolean) => {
          backHandler = handler;
          return unregisterBack;
        },
      },
    });
    await settle();
    const session = sessionInstances[0]!;
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();

    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();

    // 1. Sync confirmation dialog closes on Back without exiting reader.
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(false);

    // 2. Reader modal panel closes on Back before controls or reader exit.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-appearance')).toBeNull();
    expect(target.querySelector('[data-controls]')).not.toBeNull();

    // 3. Visible controls hide on Back and focus topRevealButton before link return; footer-only hides without stealing focus.
    session.onLocation?.(
      makeLocation({
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'chapter-2.xhtml',
        spineIndex: 1,
      }),
      'link',
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter-1.xhtml' },
    );
    flushSync();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(target.querySelector('.reader-top-reveal'));
    expect(session.displayCfi).not.toHaveBeenCalled();

    const progressChip = target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
    progressChip.focus();
    progressChip.click();
    flushSync();
    expect(target.querySelector('.reader-bottom')).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('.reader-bottom')).toBeNull();
    expect(document.activeElement).toBe(progressChip);
    expect(session.displayCfi).not.toHaveBeenCalled();

    // 4. Link return target returns to origin location (and hides any revealed chrome on next Back) before exiting.
    expect(backHandler!()).toBe(true);
    await settle();
    expect(session.displayCfi).toHaveBeenCalledWith('epubcfi(/6/2!/4/2/1:0)', 'return');
    session.onLocation?.(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter-1.xhtml', spineIndex: 0 }),
      'return',
    );
    await settle();
    expect(target.querySelector('[data-controls]')).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('[data-controls]')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();

    // 5. With panels closed, no link return target, and controls/footer hidden, Back exits reader.
    expect(backHandler!()).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();

    await unmount(mounted);
    mounted = null;
    expect(unregisterBack).toHaveBeenCalledOnce();
  });

  it('applies reader color-scheme on .reader-shell independently of app mode across mixed-mode combinations', async () => {
    document.documentElement.dataset.theme = 'fennec';
    document.documentElement.dataset.mode = 'light';
    document.documentElement.style.colorScheme = 'light';
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, mode: 'dark' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:test-book',
          bookId: 'book-mixed',
          title: 'Mixed Mode Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      await settle();

      getHandlers()?.onRelocated(
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          xpath: null,
          href: 'ch1.xhtml',
          percentage: 0.42,
          spineIndex: 0,
          pageIndex: 1,
          pageCount: 5,
        },
        'restore',
      );
      await settle();

      const shell = target.querySelector<HTMLElement>('main.reader-shell')!;
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(shell.dataset.mode).toBe('dark');
      expect(getComputedStyle(shell).colorScheme).toBe('dark');

      const progressBar = shell.querySelector<HTMLElement>('.reader-progress[role="progressbar"]')!;
      expect(getComputedStyle(progressBar).colorScheme).toBe('dark');
      expect(progressBar.getAttribute('aria-valuenow')).toBe('42');
      expect(progressBar.querySelector<HTMLElement>('.reader-progress-fill')?.style.width).toBe(
        '42%',
      );

      // Reveal toolbar, move keyboard focus to Text button, and open Appearance panel
      shell.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      await settle();

      const textBtn = shell.querySelector<HTMLButtonElement>(
        '[aria-controls="reader-appearance"]',
      )!;
      expect(getComputedStyle(textBtn).colorScheme).toBe('dark');
      textBtn.focus();
      expect(document.activeElement).toBe(textBtn);

      textBtn.click();
      await settle();

      const appearanceDialog = shell.querySelector<HTMLElement>('#reader-appearance')!;
      expect(getComputedStyle(appearanceDialog).colorScheme).toBe('dark');
      const darkBtn = Array.from(
        appearanceDialog.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.trim().toLowerCase() === 'dark')!;
      const lightBtn = Array.from(
        appearanceDialog.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.trim().toLowerCase() === 'light')!;
      expect(darkBtn.getAttribute('aria-pressed')).toBe('true');
      expect(lightBtn.getAttribute('aria-pressed')).toBe('false');

      // Inverse mixed-mode combination: dark app + light reader
      document.documentElement.dataset.mode = 'dark';
      document.documentElement.style.colorScheme = 'dark';
      lightBtn.focus();
      expect(document.activeElement).toBe(lightBtn);
      lightBtn.click();
      await settle();

      expect(document.documentElement.dataset.mode).toBe('dark');
      expect(shell.dataset.mode).toBe('light');
      expect(getComputedStyle(shell).colorScheme).toBe('light');
      expect(getComputedStyle(progressBar).colorScheme).toBe('light');
      expect(getComputedStyle(textBtn).colorScheme).toBe('light');
      expect(getComputedStyle(appearanceDialog).colorScheme).toBe('light');
      expect(lightBtn.getAttribute('aria-pressed')).toBe('true');
      expect(darkBtn.getAttribute('aria-pressed')).toBe('false');

      // Toggle progress bar off and back on inside the mixed-mode appearance panel
      const progressCheckbox = Array.from(
        appearanceDialog.querySelectorAll<HTMLInputElement>('input.checkbox[type="checkbox"]'),
      ).find((input) => input.closest('label')?.textContent?.toLowerCase().includes('progress'))!;
      expect(getComputedStyle(progressCheckbox).colorScheme).toBe('light');
      progressCheckbox.focus();
      expect(document.activeElement).toBe(progressCheckbox);
      progressCheckbox.checked = false;
      progressCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
      expect(shell.querySelector('.reader-progress[role="progressbar"]')).toBeNull();

      progressCheckbox.checked = true;
      progressCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
      const restoredProgress = shell.querySelector<HTMLElement>(
        '.reader-progress[role="progressbar"]',
      )!;
      expect(getComputedStyle(restoredProgress).colorScheme).toBe('light');
      expect(
        restoredProgress.querySelector<HTMLElement>('.reader-progress-fill')?.style.width,
      ).toBe('42%');

      // Keyboard Escape closes the panel and restores focus to the toolbar Text button
      appearanceDialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await settle();
      expect(shell.querySelector('#reader-appearance')).toBeNull();
      expect(document.activeElement).toBe(textBtn);

      const progressRevealBtn = shell.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
      expect(getComputedStyle(progressRevealBtn).colorScheme).toBe('light');
      progressRevealBtn.focus();
      progressRevealBtn.click();
      await settle();
      const bottomBar = shell.querySelector<HTMLElement>('footer.reader-bottom')!;
      expect(getComputedStyle(bottomBar).colorScheme).toBe('light');
      expect(progressRevealBtn.getAttribute('aria-pressed')).toBe('true');
    } finally {
      delete document.documentElement.dataset.theme;
      delete document.documentElement.dataset.mode;
      document.documentElement.style.removeProperty('color-scheme');
    }
  });

  it('steps search matches incrementally with a non-modal match bar, preserves pre-search Return across jumps, and dismisses via Escape and Android Back', async () => {
    const onRelocated = vi.fn();
    let backHandler: (() => boolean) | null = null;
    const registerBackHandler = vi.fn((handler: () => boolean) => {
      backHandler = handler;
      return () => {
        if (backHandler === handler) backHandler = null;
      };
    });

    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 5', href: 'chapter-5.xhtml', children: [] },
      { label: 'Chapter 8', href: 'chapter-8.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:search-book',
        bookId: 'book-search-1',
        title: 'Search Book',
        onBack: vi.fn(),
        onRelocated,
        registerBackHandler,
      },
    });
    await settle();

    const originLocation = makeLocation({
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      href: 'chapter-1.xhtml',
      spineIndex: 0,
    });
    currentHandlers()!.onRelocated(originLocation, 'restore');
    await settle();

    // Open search dialog from top toolbar
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const firstStep: ReaderSearchStepOutcome = {
      match: {
        cfi: 'epubcfi(/6/10!/4/2/1:4)',
        excerpt: 'A lantern flickered in Chapter 5.',
        href: 'chapter-5.xhtml',
        spineIndex: 4,
        segments: [
          { text: 'A ', match: false },
          { text: 'lantern', match: true },
          { text: ' flickered in Chapter 5.', match: false },
        ],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 2,
      scannedChapters: 4,
      totalChapters: 10,
    };
    stepSearchMock.mockResolvedValueOnce(firstStep);
    displayCfiMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(
        makeLocation({
          cfi: 'epubcfi(/6/10!/4/2/1:4)',
          href: 'chapter-5.xhtml',
          spineIndex: 4,
        }),
        'search',
      );
      return true;
    });

    const queryInput = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = 'lantern';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const form = queryInput.closest('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();

    expect(stepSearchMock).toHaveBeenCalledWith(
      'lantern',
      expect.objectContaining({
        pivotCfi: 'epubcfi(/6/2!/4/2/1:0)',
        direction: 'next',
        inclusive: true,
      }),
    );
    expect(displayCfiMock).toHaveBeenCalledWith('epubcfi(/6/10!/4/2/1:4)', 'search');
    expect(onRelocated).not.toHaveBeenCalled();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith('epubcfi(/6/10!/4/2/1:4)');
    // Search modal closes so the reader page and floating match bar are visible
    expect(target.querySelector('#reader-search')).toBeNull();

    const matchBar = target.querySelector<HTMLElement>('#reader-search-match-bar');
    expect(matchBar).not.toBeNull();
    expect(isInertOrInsideInert(matchBar)).toBe(false);
    expect(matchBar!.textContent).toContain('Chapter 5 · 1 of 2');

    const barButtons = Array.from(matchBar!.querySelectorAll<HTMLButtonElement>('button'));
    expect(barButtons.map((btn) => btn.textContent?.trim())).toEqual([
      'Previous',
      'All results',
      'Next',
      'Return',
      'Close',
    ]);
    for (const btn of barButtons) {
      expect(btn.classList.contains('min-h-11')).toBe(true);
      expect(btn.classList.contains('min-w-11')).toBe(true);
    }

    // Step Next to Chapter 8 — subsequent navigation relocation must NOT overwrite searchReturnTarget
    const secondStep: ReaderSearchStepOutcome = {
      match: {
        cfi: 'epubcfi(/6/16!/4/4/1:8)',
        excerpt: 'Another lantern glowed in Chapter 8.',
        href: 'chapter-8.xhtml',
        spineIndex: 7,
        segments: [
          { text: 'Another ', match: false },
          { text: 'lantern', match: true },
          { text: ' glowed in Chapter 8.', match: false },
        ],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 1,
      scannedChapters: 3,
      totalChapters: 10,
    };
    stepSearchMock.mockResolvedValueOnce(secondStep);
    displayCfiMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(
        makeLocation({
          cfi: 'epubcfi(/6/16!/4/4/1:8)',
          href: 'chapter-8.xhtml',
          spineIndex: 7,
        }),
        'search',
      );
      return true;
    });

    const nextBtn = matchBar!.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')!;
    nextBtn.focus();
    flushSync(() => nextBtn.click());
    nextBtn.blur();
    await settle();
    expect(document.activeElement).toBe(nextBtn);

    expect(stepSearchMock).toHaveBeenLastCalledWith(
      'lantern',
      expect.objectContaining({
        pivotCfi: 'epubcfi(/6/10!/4/2/1:4)',
        direction: 'next',
        inclusive: false,
      }),
    );
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith('epubcfi(/6/16!/4/4/1:8)');

    // Opening any modal panel marks the non-modal match bar inert
    const contentsDialog = await openContentsDialog();
    expect(isInertOrInsideInert(target.querySelector('#reader-search-match-bar'))).toBe(true);
    contentsDialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(isInertOrInsideInert(target.querySelector('#reader-search-match-bar'))).toBe(false);

    // Manually turning pages to Chapter 10 updates location.cfi so stepping Next pivots from Chapter 10
    currentHandlers()!.onRelocated(
      makeLocation({
        cfi: 'epubcfi(/6/20!/4/2/1:0)',
        href: 'chapter-10.xhtml',
        spineIndex: 9,
      }),
      'page',
    );
    await settle();

    stepSearchMock.mockResolvedValueOnce({
      match: {
        cfi: 'epubcfi(/6/20!/4/6/1:12)',
        excerpt: 'Final lantern in Chapter 10.',
        href: 'chapter-10.xhtml',
        spineIndex: 9,
        segments: [
          { text: 'Final ', match: false },
          { text: 'lantern', match: true },
          { text: ' in Chapter 10.', match: false },
        ],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 1,
      scannedChapters: 1,
      totalChapters: 10,
    });
    nextBtn.click();
    await settle();
    expect(stepSearchMock).toHaveBeenLastCalledWith(
      'lantern',
      expect.objectContaining({
        pivotCfi: 'epubcfi(/6/20!/4/2/1:0)',
        direction: 'next',
        inclusive: true,
      }),
    );

    // Return restores the original Chapter 1 pre-search target (with display(href) fallback if displayCfi returns false)
    // Because Chapter 10 committed via 'navigation' during search, Return persists the restored Chapter 1 target via onRelocated.
    expect(onRelocated).toHaveBeenCalledTimes(1);
    expect(onRelocated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/20!/4/2/1:0)',
        href: 'chapter-10.xhtml',
      }),
    );
    displayCfiMock.mockResolvedValueOnce(false);
    displayMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(originLocation, 'search');
    });
    const returnBtn = target.querySelector<HTMLButtonElement>(
      '#reader-search-match-bar [aria-label="Return to page before search"]',
    )!;
    returnBtn.click();
    await settle();

    expect(displayCfiMock).toHaveBeenLastCalledWith('epubcfi(/6/2!/4/2/1:0)', 'search');
    expect(displayMock).toHaveBeenLastCalledWith('chapter-1.xhtml', 'search');
    expect(onRelocated).toHaveBeenCalledTimes(2);
    expect(onRelocated).toHaveBeenLastCalledWith({
      ...originLocation,
      chapterLabel: 'Chapter 1',
    });
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(null);
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();

    // Trigger another search hit to verify Close button, Escape, and Android Back dismissal commit once each
    onRelocated.mockClear();
    setPreferencesMock.mockClear();
    const chapter5SearchLocation = makeLocation({
      cfi: 'epubcfi(/6/10!/4/2/1:4)',
      href: 'chapter-5.xhtml',
      spineIndex: 4,
      percentage: 0.45,
    });
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce(firstStep);
    displayCfiMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(chapter5SearchLocation, 'search');
      return true;
    });
    target
      .querySelector<HTMLInputElement>('#reader-search-query')!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();

    // Dismiss via Close button commits ReaderLocation once to onRelocated and readerHistory:<bookId>
    target
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Close search match bar"]',
      )!
      .click();
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
      ...chapter5SearchLocation,
      chapterLabel: 'Chapter 5',
    });
    expect(setPreferencesMock).toHaveBeenCalledWith(
      new Map([
        [
          readerPreferenceKeys('book-search-1').history,
          expect.stringContaining('epubcfi(/6/10!/4/2/1:4)'),
        ],
      ]),
    );

    // Re-open search hit to verify Escape dismissal commits once
    onRelocated.mockClear();
    setPreferencesMock.mockClear();
    const chapter8SearchLocation = makeLocation({
      cfi: 'epubcfi(/6/16!/4/4/1:8)',
      href: 'chapter-8.xhtml',
      spineIndex: 7,
      percentage: 0.75,
    });
    const revealControlsBtn = target.querySelector<HTMLButtonElement>(
      '.reader-top-reveal[aria-label="Show reading controls"]',
    );
    revealControlsBtn?.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce(secondStep);
    displayCfiMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(chapter8SearchLocation, 'search');
      return true;
    });
    target
      .querySelector<HTMLInputElement>('#reader-search-query')!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();

    // Dismiss via Escape from reading view keyboard handler (first hide controls if visible)
    const hideControlsTap = target.querySelector<HTMLButtonElement>(
      '.tap-zones button[aria-label="Hide reading controls"]',
    );
    hideControlsTap?.click();
    await settle();

    // Clicking All results on the match bar while controls are hidden reveals #reader-search without committing
    target
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Show all search results"]',
      )!
      .click();
    await settle();
    const reopenedDialog = target.querySelector<HTMLElement>('#reader-search');
    expect(reopenedDialog).not.toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();
    reopenedDialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    target
      .querySelector<HTMLButtonElement>('.tap-zones button[aria-label="Hide reading controls"]')
      ?.click();
    await settle();

    currentHandlers()!.onKeydown(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(null);
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
      ...chapter8SearchLocation,
      chapterLabel: 'Chapter 8',
    });
    expect(setPreferencesMock).toHaveBeenCalledWith(
      new Map([
        [
          readerPreferenceKeys('book-search-1').history,
          expect.stringContaining('epubcfi(/6/16!/4/4/1:8)'),
        ],
      ]),
    );

    // Re-open search hit and dismiss via Android Back handler
    onRelocated.mockClear();
    setPreferencesMock.mockClear();
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce(firstStep);
    displayCfiMock.mockImplementationOnce(async () => {
      currentHandlers()!.onRelocated(chapter5SearchLocation, 'search');
      return true;
    });
    target
      .querySelector<HTMLInputElement>('#reader-search-query')!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    target
      .querySelector<HTMLButtonElement>('.tap-zones button[aria-label="Hide reading controls"]')
      ?.click();
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();
    expect(backHandler).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(null);
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
      ...chapter5SearchLocation,
      chapterLabel: 'Chapter 5',
    });
  });

  it('keeps transient search stepping out of history, restores localNavigationDuringSession on Return for auto-sync, and commits search locations on Sync, Marks, Notes, and exit/backgrounding', async () => {
    const isNativeSpy = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const getPlatformSpy = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    let appStateListener: ((state: { isActive: boolean }) => void) | null = null;
    appAddListenerMock.mockImplementation((async (
      eventName: string,
      listener: (state: { isActive: boolean }) => void,
    ) => {
      if (eventName === 'appStateChange') {
        appStateListener = listener;
      }
      return {
        remove: async () => {
          if (appStateListener === listener) appStateListener = null;
        },
      };
    }) as typeof appAddListenerMock);

    try {
      const onRelocated = vi.fn();
      const onBack = vi.fn();
      let beforeFlushHandler: (() => void) | null = null;
      const registerBeforeFlush = vi.fn((flush: () => void) => {
        beforeFlushHandler = flush;
        return () => {
          if (beforeFlushHandler === flush) beforeFlushHandler = null;
        };
      });
      const callOrder: string[] = [];
      onRelocated.mockImplementation((loc: ReaderLocation) => {
        callOrder.push(`relocated:${loc.cfi}`);
      });
      const onSyncLatest = vi.fn(async (manual: boolean) => {
        callOrder.push(`sync:${manual}`);
        if (!manual) {
          return {
            xpath: '//body/DocFragment[3]/body/p[2]',
            percentage: 0.6,
            accept: vi.fn(async () => {}),
          };
        }
        return {
          xpath: '//body/DocFragment[5]/body/p[1]',
          percentage: 0.5,
        };
      });

      tocMock.mockReturnValue([
        { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
        { label: 'Chapter 5', href: 'chapter-5.xhtml', children: [] },
        { label: 'Chapter 8', href: 'chapter-8.xhtml', children: [] },
      ]);

      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:search-commit-book',
          bookId: 'book-search-commit',
          title: 'Search Commit Book',
          initialCfi: null,
          onBack,
          onRelocated,
          onSyncLatest,
          registerBeforeFlush,
        },
      });
      await vi.waitFor(() => {
        expect(currentHandlers()).not.toBeNull();
        expect(appStateListener).not.toBeNull();
      });
      await settle();

      const chapter1Loc = makeLocation({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'chapter-1.xhtml',
        percentage: 0.05,
        spineIndex: 0,
      });
      const chapter5Loc = makeLocation({
        cfi: 'epubcfi(/6/10!/4/2/1:4)',
        xpath: '//body/DocFragment[5]/body/p[1]',
        href: 'chapter-5.xhtml',
        percentage: 0.5,
        spineIndex: 4,
      });
      const chapter8Loc = makeLocation({
        cfi: 'epubcfi(/6/16!/4/4/1:8)',
        xpath: '//body/DocFragment[8]/body/p[2]',
        href: 'chapter-8.xhtml',
        percentage: 0.8,
        spineIndex: 7,
      });

      currentHandlers()!.onRelocated(chapter1Loc, 'restore');
      await settle();
      expect(appStateListener).not.toBeNull();
      expect(beforeFlushHandler).not.toBeNull();

      const jumpViaSearch = async (query: string, loc: ReaderLocation) => {
        if (!target.querySelector('#reader-search')) {
          target
            .querySelector<HTMLButtonElement>(
              '.reader-top-reveal[aria-label="Show reading controls"]',
            )
            ?.click();
          await settle();
          target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
          await settle();
        }
        stepSearchMock.mockResolvedValueOnce({
          match: {
            cfi: loc.cfi,
            excerpt: `Match in ${loc.href}`,
            href: loc.href,
            spineIndex: loc.spineIndex,
            segments: [{ text: query, match: true }],
          },
          wrapped: false,
          chapterMatchIndex: 0,
          chapterMatchCount: 1,
          scannedChapters: 1,
          totalChapters: 3,
        });
        displayCfiMock.mockImplementationOnce(async () => {
          currentHandlers()!.onRelocated(loc, 'search');
          return true;
        });
        const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input
          .closest('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await settle();
      };

      // 1. Step through matches via Find, Next, Previous, and All results — zero commits, auto-sync suppressed during preview
      await jumpViaSearch('beacon', chapter5Loc);

      stepSearchMock.mockResolvedValueOnce({
        match: {
          cfi: chapter8Loc.cfi,
          excerpt: 'Second beacon',
          href: chapter8Loc.href,
          spineIndex: chapter8Loc.spineIndex,
          segments: [{ text: 'beacon', match: true }],
        },
        wrapped: false,
        chapterMatchIndex: 0,
        chapterMatchCount: 1,
        scannedChapters: 2,
        totalChapters: 3,
      });
      displayCfiMock.mockImplementationOnce(async () => {
        currentHandlers()!.onRelocated(chapter8Loc, 'search');
        return true;
      });
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Next search match"]',
        )!
        .click();
      await settle();

      stepSearchMock.mockResolvedValueOnce({
        match: {
          cfi: chapter5Loc.cfi,
          excerpt: 'First beacon',
          href: chapter5Loc.href,
          spineIndex: chapter5Loc.spineIndex,
          segments: [{ text: 'beacon', match: true }],
        },
        wrapped: false,
        chapterMatchIndex: 0,
        chapterMatchCount: 1,
        scannedChapters: 1,
        totalChapters: 3,
      });
      displayCfiMock.mockImplementationOnce(async () => {
        currentHandlers()!.onRelocated(chapter5Loc, 'search');
        return true;
      });
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Previous search match"]',
        )!
        .click();
      await settle();

      streamSearchMock.mockResolvedValueOnce({
        results: [
          {
            cfi: chapter8Loc.cfi,
            excerpt: 'Second beacon',
            href: chapter8Loc.href,
            spineIndex: chapter8Loc.spineIndex,
            segments: [{ text: 'beacon', match: true }],
          },
        ],
        scannedChapters: 3,
        totalChapters: 3,
        truncated: false,
        limit: 1000,
      });
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Show all search results"]',
        )!
        .click();
      await settle();
      displayCfiMock.mockImplementationOnce(async () => {
        currentHandlers()!.onRelocated(chapter8Loc, 'search');
        return true;
      });
      target.querySelector<HTMLButtonElement>('#reader-search ol button')!.click();
      await settle();

      expect(onRelocated).not.toHaveBeenCalled();
      expect(setPreferencesMock).not.toHaveBeenCalled();

      // 2. Clicking Return on an unnavigated book restores Chapter 1 without committing and keeps auto resume sync active
      displayCfiMock.mockImplementationOnce(async () => {
        currentHandlers()!.onRelocated(chapter1Loc, 'search');
        return true;
      });
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Return to page before search"]',
        )!
        .click();
      await settle();

      expect(onRelocated).not.toHaveBeenCalled();
      expect(setPreferencesMock).not.toHaveBeenCalled();

      const chapter3ServerLoc = makeLocation({
        cfi: 'epubcfi(/6/6!/4/2/2:0)',
        xpath: '//body/DocFragment[3]/body/p[2]',
        href: 'chapter-3.xhtml',
        percentage: 0.6,
        spineIndex: 2,
      });
      displayServerLocationMock.mockImplementationOnce(async () => {
        currentHandlers()!.onRelocated(chapter3ServerLoc, 'restore');
        return true;
      });
      appStateListener!({ isActive: false });
      appStateListener!({ isActive: true });
      await settle();
      expect(onSyncLatest).toHaveBeenCalledWith(false);
      expect(displayServerLocationMock).toHaveBeenCalledWith('//body/DocFragment[3]/body/p[2]');

      // 3. Tapping toolbar Sync on a searched chapter commits pendingSearchLocation BEFORE onSyncLatest(true) without opening confirmation dialog
      callOrder.length = 0;
      onRelocated.mockClear();
      setPreferencesMock.mockClear();
      await jumpViaSearch('beacon', chapter5Loc);
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
        ?.click();
      await settle();
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      await settle();

      expect(callOrder).toEqual([`relocated:${chapter5Loc.cfi}`, 'sync:true']);
      expect(target.querySelector('#reader-sync-confirm-title')).toBeNull();
      expect(setPreferencesMock).toHaveBeenCalledWith(
        new Map([
          [
            readerPreferenceKeys('book-search-commit').history,
            expect.stringContaining(chapter5Loc.cfi),
          ],
        ]),
      );
      // Dismissing match bar afterward does not double-commit
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Close search match bar"]',
        )!
        .click();
      await settle();
      expect(onRelocated).toHaveBeenCalledTimes(1);

      // 4. Saving a bookmark on an uncommitted search match commits pendingSearchLocation once
      onRelocated.mockClear();
      await jumpViaSearch('beacon', chapter8Loc);
      target.querySelector<HTMLButtonElement>('.reader-bookmark-corner')!.click();
      await settle();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
        ...chapter8Loc,
        chapterLabel: 'Chapter 8',
      });
      target
        .querySelector<HTMLButtonElement>(
          '#reader-search-match-bar [aria-label="Close search match bar"]',
        )!
        .click();
      await settle();
      expect(onRelocated).toHaveBeenCalledTimes(1);

      // 5. Saving a highlight/annotation on an uncommitted search match commits pendingSearchLocation once
      onRelocated.mockClear();
      await jumpViaSearch('beacon', chapter5Loc);
      currentHandlers()!.onSelection({
        cfi: chapter5Loc.cfi,
        text: 'Beacon excerpt',
      });
      await settle();
      const highlightBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'Highlight',
      )!;
      highlightBtn.click();
      await settle();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
        ...chapter5Loc,
        chapterLabel: 'Chapter 5',
      });

      // 6. visibilitychange ('hidden'), registerBeforeFlush / appStateChange (!isActive), and requestBack commit uncommitted search locations once each
      onRelocated.mockClear();
      await jumpViaSearch('beacon', chapter8Loc);
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      await settle();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
        ...chapter8Loc,
        chapterLabel: 'Chapter 8',
      });

      onRelocated.mockClear();
      await jumpViaSearch('beacon', chapter5Loc);
      beforeFlushHandler!();
      appStateListener!({ isActive: false });
      await settle();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
        ...chapter5Loc,
        chapterLabel: 'Chapter 5',
      });

      onRelocated.mockClear();
      await jumpViaSearch('beacon', chapter8Loc);
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
        ?.click();
      await settle();
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      await settle();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith({
        ...chapter8Loc,
        chapterLabel: 'Chapter 8',
      });
      expect(onBack).toHaveBeenCalledOnce();
    } finally {
      appAddListenerMock.mockImplementation(async () => ({ remove: async () => {} }));
      getPlatformSpy.mockRestore();
      isNativeSpy.mockRestore();
    }
  });

  it('streams progressive All results with safe <mark> segments, live chapter progress, and a 1,000-match cap warning', async () => {
    tocMock.mockReturnValue([{ label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] }]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:stream-book',
        bookId: 'book-stream-1',
        title: 'Stream Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    currentHandlers()!.onRelocated(makeLocation(), 'restore');
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    let resolveStream: ((value: ReaderSearchProgress) => void) | null = null;
    let emitProgress: ((progress: ReaderSearchProgress) => void) | null = null;
    streamSearchMock.mockImplementationOnce((_query, options) => {
      emitProgress = options?.onProgress ?? null;
      return new Promise<ReaderSearchProgress>((resolve) => {
        resolveStream = resolve;
      });
    });

    const searchDialog = target.querySelector<HTMLElement>('#reader-search')!;
    const queryInput = searchDialog.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = '<img src=x onerror=alert(1)>';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const findAllBtn = searchDialog.querySelector<HTMLButtonElement>('[data-search-find-all]')!;
    findAllBtn.click();
    await settle();

    const partialResult: ReaderSearchProgress = {
      results: [
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          excerpt: 'Safe prefix <img src=x onerror=alert(1)> suffix.',
          href: 'chapter-1.xhtml',
          spineIndex: 0,
          segments: [
            { text: 'Safe prefix ', match: false },
            { text: '<img src=x onerror=alert(1)>', match: true },
            { text: ' suffix.', match: false },
          ],
        },
      ],
      scannedChapters: 3,
      totalChapters: 12,
      truncated: false,
      limit: 1000,
    };
    emitProgress!(partialResult);
    await settle();

    expect(searchDialog.textContent).toContain('Searching chapter 3 of 12 (1 found)…');
    const marks = searchDialog.querySelectorAll('mark.reader-search-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe('<img src=x onerror=alert(1)>');
    // Verify untrusted markup in excerpts is never parsed as HTML
    expect(searchDialog.querySelector('img')).toBeNull();

    const finalResult: ReaderSearchProgress = {
      ...partialResult,
      scannedChapters: 6,
      totalChapters: 12,
      truncated: true,
    };
    emitProgress!(finalResult);
    resolveStream!(finalResult);
    await settle();

    const warning = searchDialog.querySelector<HTMLElement>('.reader-search-limit-warning');
    expect(warning).not.toBeNull();
    expect(warning!.textContent).toContain('up to 1,000 matches at a time');

    // Selecting a streamed result closes #reader-search, highlights the match CFI, and opens the match bar
    const resultBtn = searchDialog.querySelector<HTMLButtonElement>('ol button')!;
    resultBtn.click();
    await settle();
    expect(target.querySelector('#reader-search')).toBeNull();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith('epubcfi(/6/2!/4/2/1:0)');
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
  });

  it('appends bounded search continuations and ignores a result after search closes', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:search-continuation',
        bookId: 'book-search-continuation',
        title: 'Search continuation',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    currentHandlers()!.onRelocated(makeLocation(), 'restore');
    await settle();
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const cursor = {
      query: 'needle',
      sectionIndex: 1,
      sectionCursor: { query: 'needle', lowerOffset: 20, segmentIndex: 0 },
    };
    const firstResult: ReaderSearchResult = {
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      excerpt: 'First needle result',
      segments: [{ text: 'First needle result', match: true }],
      href: 'chapter-1.xhtml',
      spineIndex: 0,
    };
    streamSearchMock.mockResolvedValueOnce({
      results: [firstResult],
      scannedChapters: 1,
      totalChapters: 3,
      truncated: true,
      limit: 1000,
      nextCursor: cursor,
    });

    const dialog = target.querySelector<HTMLElement>('#reader-search')!;
    const queryInput = dialog.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = 'needle';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    dialog.querySelector<HTMLButtonElement>('[data-search-find-all]')!.click();
    await settle();
    expect(dialog.querySelectorAll('ol button')).toHaveLength(1);

    let resolveContinuation: ((progress: ReaderSearchProgress) => void) | null = null;
    streamSearchMock.mockImplementationOnce((query, options) => {
      expect(query).toBe('needle');
      expect(options?.cursor).toEqual(cursor);
      return new Promise<ReaderSearchProgress>((resolve) => {
        resolveContinuation = resolve;
      });
    });
    const continueButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.includes('Continue results'),
    );
    expect(continueButton).toBeDefined();
    continueButton!.click();
    await settle();
    expect(streamSearchMock).toHaveBeenCalledTimes(2);

    dialog.querySelector<HTMLButtonElement>('[aria-label="Close book search"]')!.click();
    await settle();
    const focusAfterClose = document.activeElement;
    resolveContinuation!({
      results: [
        {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'Second needle result',
          segments: [{ text: 'Second needle result', match: true }],
          href: 'chapter-2.xhtml',
          spineIndex: 1,
        },
      ],
      scannedChapters: 1,
      totalChapters: 3,
      truncated: false,
      limit: 1000,
      nextCursor: null,
    });
    await settle();
    expect(document.activeElement).toBe(focusAfterClose);
    expect(target.querySelector('#reader-search')).toBeNull();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    expect(target.querySelectorAll('#reader-search ol button')).toHaveLength(1);
    expect(target.querySelector('#reader-search')?.textContent).not.toContain(
      'Second needle result',
    );
  });

  it('keeps #reader-search open with resultUnavailable when displayCfi returns false and prevents superseded bookmark, link, or sync fallbacks', async () => {
    const keys = readerPreferenceKeys('book-nav-guards');
    const savedBookmark: StoredReaderLocation = {
      id: 'epubcfi(/6/4!/4/2/10:0)|chapter-2.xhtml',
      cfi: 'epubcfi(/6/4!/4/2/10:0)',
      href: 'chapter-2.xhtml',
      percentage: 0.45,
      label: 'Chapter 2 mid-page',
      savedAt: '2026-02-01T00:00:00.000Z',
    };
    getPreferencesMock.mockResolvedValueOnce(
      new Map([[keys.bookmarks, serializeLocations([savedBookmark])]]),
    );
    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 3', href: 'chapter-3.xhtml', children: [] },
    ]);
    streamSearchMock.mockResolvedValue({
      scannedChapters: 3,
      totalChapters: 3,
      truncated: false,
      limit: 1000,
      results: [
        {
          cfi: 'epubcfi(/6/99!/4/2/1:0)',
          excerpt: 'Removed passage match',
          segments: [{ text: 'Removed passage match', match: true }],
          href: 'removed.xhtml',
          spineIndex: 4,
        },
        {
          cfi: 'epubcfi(/6/6!/4/2/4:0)',
          excerpt: 'Valid passage match',
          segments: [{ text: 'Valid passage match', match: true }],
          href: 'chapter-3.xhtml',
          spineIndex: 2,
        },
      ],
    });

    const onSyncLatest = vi.fn(() =>
      Promise.resolve({
        xpath: '//body/DocFragment[2]/body/p[8]',
        percentage: 0.65,
        accept: () => Promise.resolve(),
      }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:nav-guards',
        bookId: 'book-nav-guards',
        title: 'Navigation Guards Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    currentHandlers()?.onRelocated(makeLocation(), 'restore');
    await settle();

    // 1. Unavailable search result keeps #reader-search open and renders resultUnavailable alert.
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const searchInput = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'passage';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    target.querySelector<HTMLButtonElement>('[data-search-find-all]')!.click();
    await settle();

    const resultButtons = target.querySelectorAll<HTMLButtonElement>('#reader-search ol button');
    expect(resultButtons).toHaveLength(2);

    displayCfiMock.mockResolvedValueOnce(false);
    resultButtons[0]!.click();
    await settle();

    expect(target.querySelector('#reader-search')).not.toBeNull();
    expect(target.querySelector('#reader-search [role="alert"]')?.textContent).toContain(
      'This search result is no longer available in the current EPUB.',
    );

    // Valid search result closes #reader-search and hides reading controls.
    displayCfiMock.mockResolvedValueOnce(true);
    resultButtons[1]!.click();
    await settle();
    expect(target.querySelector('#reader-search')).toBeNull();
    expect(target.querySelector('header.reader-top')).toBeNull();

    // 2. Superseded bookmark jump (displayCfi resolving false after TOC jump started) skips saved.href page-1 fallback.
    displayMock.mockClear();
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    let resolveBookmarkCfi!: (value: boolean) => void;
    displayCfiMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveBookmarkCfi = resolve;
        }),
    );

    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')!.click();
    await settle();
    expect(displayCfiMock).toHaveBeenLastCalledWith(savedBookmark.cfi);

    // User switches to Contents and jumps to Chapter 3 before bookmark displayCfi settles.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settle();
    const chapter3Btn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
    ).find((btn) => btn.textContent?.trim() === 'Chapter 3')!;
    chapter3Btn.click();
    await settle();
    expect(displayMock).toHaveBeenCalledExactlyOnceWith('chapter-3.xhtml');

    resolveBookmarkCfi(false);
    await settle();
    // Must NOT fall back to display('chapter-2.xhtml').
    expect(displayMock).toHaveBeenCalledExactlyOnceWith('chapter-3.xhtml');

    // 3. Superseded Return-to-link jump skips target.href fallback and keeps new navigation intact.
    currentHandlers()?.onRelocated(
      makeLocation({ cfi: 'epubcfi(/6/6!/4/8/1:0)', href: 'chapter-3.xhtml', spineIndex: 2 }),
      'link',
      { cfi: 'epubcfi(/6/2!/4/6/1:0)', href: 'chapter-1.xhtml' },
    );
    await settle();

    let resolveLinkReturnCfi!: (value: boolean) => void;
    displayCfiMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLinkReturnCfi = resolve;
        }),
    );
    displayMock.mockClear();

    target
      .querySelector<HTMLButtonElement>('[aria-label^="Return to previous reading location"]')!
      .click();
    await settle();

    // User turns to next page while Return-to-link CFI jump is in flight.
    nextSessionMock.mockClear();
    target.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click();
    await settle();
    expect(nextSessionMock).toHaveBeenCalledOnce();

    resolveLinkReturnCfi(false);
    await settle();
    expect(displayMock).not.toHaveBeenCalled();

    // 4. Superseded confirmSyncLocation skips displayServerPercentage fallback when user turns page mid-sync.
    let resolveServerXPath!: (value: boolean) => void;
    displayServerLocationMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveServerXPath = resolve;
        }),
    );
    displayServerPercentageMock.mockClear();

    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();
    const goToLatestBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.includes('Go to latest position'))!;
    goToLatestBtn.click();
    await settle();
    expect(displayServerLocationMock).toHaveBeenCalledOnce();

    target.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click();
    await settle();
    resolveServerXPath(false);
    await settle();
    expect(displayServerPercentageMock).not.toHaveBeenCalled();
  });
});

describe('Reader virtualized Marks and Notes dialogs', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetHandlers();
    visiblePassagesMock.mockReturnValue([]);
    sessionHooks.onLocation = null;
    sessionHooks.onSelection = null;
    readingDirectionMock.mockReturnValue('ltr');
    tocMock.mockReturnValue([{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }]);
    syncViewportLayoutMock.mockReset();
    displayCfiMock.mockResolvedValue(true);
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = (() => {
        const anim = {
          currentTime: 0,
          playState: 'running',
          effect: null,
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
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockImplementation(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        onLocation: (...args: unknown[]) => void,
        _onTap: unknown,
        onSelection?: (selection: { cfi: string; text: string } | null) => void,
      ) => {
        sessionHooks.onLocation = onLocation;
        sessionHooks.onSelection = onSelection ?? null;
      },
    );
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    document.documentElement.style.fontSize = '';
    document.documentElement.style.removeProperty('--text-scaling');
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
  });

  it('renders windowed Notes and Marks lists with aria-setsize/posinset, accounts for offsetTop, and updates spacers via ResizeObserver', async () => {
    const observedCallbacks = new Map<Element, ResizeObserverCallback>();
    class TrackingResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(element: Element): void {
        observedCallbacks.set(element, this.cb);
      }
      unobserve(element: Element): void {
        observedCallbacks.delete(element);
      }
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TrackingResizeObserver);

    const savedAnnotations = Array.from({ length: 200 }, (_, idx) => ({
      id: `note-${idx}`,
      cfi: `epubcfi(/6/${((idx % 20) + 1) * 2}!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: `Annotation passage number ${idx + 1}`,
      note: idx % 3 === 0 ? `Saved note ${idx + 1}` : '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));
    const savedBookmarks = Array.from({ length: 100 }, (_, idx) => ({
      id: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)|Text/ch1.xhtml`,
      cfi: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      href: 'Text/ch1.xhtml',
      percentage: idx / 100,
      label: `Bookmark ${idx + 1}`,
      savedAt: '2026-06-01T00:00:00.000Z',
    }));

    getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerAnnotations:book-v1', JSON.stringify(savedAnnotations)],
        ['readerBookmarks:book-v1', JSON.stringify(savedBookmarks)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:v1',
        bookId: 'book-v1',
        title: 'Virtualized Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    // Show reading controls and open Notes
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(notesPanel).not.toBeNull();
    const notesBody = notesPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(notesBody, 'clientHeight', { configurable: true, value: 400 });
    const notesList = notesPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(notesList, 'offsetTop', { configurable: true, value: 220 });

    notesBody.scrollTop = 0;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const initialCards = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')];
    expect(initialCards.length).toBeLessThan(12);
    expect(initialCards[0]?.getAttribute('aria-setsize')).toBe('200');
    expect(initialCards[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(initialCards.at(-1)?.getAttribute('aria-posinset')).toBe(String(initialCards.length));
    expect(notesList.querySelectorAll('[data-virtual-spacer="annotations"]').length).toBe(1);

    // ResizeObserver expands card 0 (e.g. 200% text scaling / tall editor) and updates spacer height without overlap
    const spacerBefore = Number.parseFloat(
      notesList.querySelector<HTMLElement>('[data-virtual-spacer="annotations"]')!.style.height,
    );
    const firstCard = initialCards[0]!;
    const cardObserver = observedCallbacks.get(firstCard);
    expect(cardObserver).toBeDefined();
    cardObserver!(
      [
        {
          target: firstCard,
          borderBoxSize: [{ blockSize: 320, inlineSize: 300 }],
          contentRect: { height: 320 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    await settle();
    const spacerAfter = Number.parseFloat(
      notesList.querySelector<HTMLElement>('[data-virtual-spacer="annotations"]')!.style.height,
    );
    // Card 0 grew from 132px to 320px, pushing card 4 out of the visible + overscan window and adding 140px (132 + 8 gap) to the spacer
    expect(spacerAfter).toBe(spacerBefore + 140);

    // Scrolling past listOffsetTop (220px) into the middle of the list mounts a single contiguous mid-list range with two spacers
    notesBody.scrollTop = 220 + 70 * 140;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const midIndices = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')].map(
      (el) => Number(el.dataset.annotationIndex),
    );
    expect(midIndices[0]).toBeGreaterThan(0);
    expect(midIndices.at(-1)).toBeLessThan(199);
    for (let i = 1; i < midIndices.length; i += 1) {
      expect(midIndices[i]).toBe(midIndices[i - 1]! + 1);
    }
    expect(midIndices.some((idx) => idx >= 68 && idx <= 73)).toBe(true);
    expect(notesList.querySelectorAll('[data-virtual-spacer="annotations"]').length).toBe(2);

    // Open Marks dialog and verify virtualized bookmark windowing forms a single contiguous range with two spacers
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const marksPanel = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    const marksBody = marksPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(marksBody, 'clientHeight', { configurable: true, value: 360 });
    const marksList = marksPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(marksList, 'offsetTop', { configurable: true, value: 180 });

    marksBody.scrollTop = 180 + 45 * 68;
    marksBody.dispatchEvent(new Event('scroll'));
    await settle();

    const markCards = [...marksList.querySelectorAll<HTMLElement>('[data-bookmark-index]')];
    expect(markCards.length).toBeLessThan(15);
    expect(markCards[0]?.getAttribute('aria-setsize')).toBe('100');
    const markPosInSets = markCards.map((el) => Number(el.getAttribute('aria-posinset')));
    expect(markPosInSets[0]).toBeGreaterThan(1);
    expect(markPosInSets.at(-1)).toBeLessThan(100);
    for (let i = 1; i < markPosInSets.length; i += 1) {
      expect(markPosInSets[i]).toBe(markPosInSets[i - 1]! + 1);
    }
    expect(marksList.querySelectorAll('[data-virtual-spacer="bookmarks"]').length).toBe(2);
    expect(markCards.some((el) => Number(el.dataset.bookmarkIndex) >= 43)).toBe(true);
  });

  it('bridges Tab and Shift+Tab across unmounted cards while preserving modal boundary wrapping', async () => {
    const savedAnnotations = Array.from({ length: 50 }, (_, idx) => ({
      id: `note-${idx}`,
      cfi: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: `Passage ${idx + 1}`,
      note: '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));
    getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-tab', JSON.stringify(savedAnnotations)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tab',
        bookId: 'book-tab',
        title: 'Tab Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    const notesBody = notesPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(notesBody, 'clientHeight', { configurable: true, value: 300 });
    notesBody.scrollTop = 0;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const closeBtn = notesPanel.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first dialog control wraps via trapModalKeydown to the Delete button of boundary card 49
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
    );
    await settle();

    const card49 = notesPanel.querySelector<HTMLElement>('[data-annotation-index="49"]')!;
    const card49Buttons = [...card49.querySelectorAll<HTMLButtonElement>('button')];
    expect(document.activeElement).toBe(card49Buttons.at(-1));

    // Tab forward from Delete button of boundary card 49 wraps back to Close button
    card49Buttons
      .at(-1)!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(closeBtn);

    // Reset scroll to top so cards 0..N are mounted and N+1 is unmounted across the spacer
    notesBody.scrollTop = 0;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const mountedIndices = [
      ...notesPanel.querySelectorAll<HTMLElement>('[data-annotation-index]'),
    ].map((el) => Number(el.dataset.annotationIndex));
    const edgeMountedIndex = mountedIndices.filter((idx) => idx < 49).at(-1)!;
    expect(mountedIndices).not.toContain(edgeMountedIndex + 1);

    const edgeCard = notesPanel.querySelector<HTMLElement>(
      `[data-annotation-index="${edgeMountedIndex}"]`,
    )!;
    const edgeButtons = [...edgeCard.querySelectorAll<HTMLButtonElement>('button')];
    const lastButtonInEdgeCard = edgeButtons.at(-1)!;
    lastButtonInEdgeCard.focus();

    // Forward Tab from the last button of edgeMountedIndex bridges across the spacer to mount & focus card edgeMountedIndex + 1
    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastButtonInEdgeCard.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    await settle();

    const newlyMountedNext = notesPanel.querySelector<HTMLElement>(
      `[data-annotation-index="${edgeMountedIndex + 1}"]`,
    );
    expect(newlyMountedNext).not.toBeNull();
    expect(document.activeElement).toBe(newlyMountedNext!.querySelector('button'));

    // Also test Shift+Tab bridging backward from the first mounted card at mid-scroll when the preceding card is unmounted
    notesBody.scrollTop = 25 * 140;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const midWindowCards = [...notesPanel.querySelectorAll<HTMLElement>('[data-annotation-index]')];
    const firstMidIndex = Number(midWindowCards[0]!.dataset.annotationIndex);
    expect(firstMidIndex).toBeGreaterThan(0);
    expect(notesPanel.querySelector(`[data-annotation-index="${firstMidIndex - 1}"]`)).toBeNull();

    const firstMidBtn = midWindowCards[0]!.querySelector<HTMLButtonElement>('button')!;
    firstMidBtn.focus();
    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    firstMidBtn.dispatchEvent(backwardTab);
    expect(backwardTab.defaultPrevented).toBe(true);
    await settle();

    const newlyMountedPrev = notesPanel.querySelector<HTMLElement>(
      `[data-annotation-index="${firstMidIndex - 1}"]`,
    );
    expect(newlyMountedPrev).not.toBeNull();
    expect(document.activeElement).toBe(
      [...newlyMountedPrev!.querySelectorAll<HTMLButtonElement>('button')].at(-1),
    );
  });

  it('scrolls and mounts an offscreen card on startSelectionNote, escapes selector IDs, and clips aria-label excerpts to 60 chars', async () => {
    const longExcerpt = `Important opening words ${'x'.repeat(480)}`;
    const trickyCfi = `epubcfi(/6/10[chap"5\\a]!/4/2/1:0)`;
    const savedAnnotations = Array.from({ length: 120 }, (_, idx) => ({
      id: idx === 95 ? `id-"quote"|95:[test]` : `note-${idx}`,
      cfi: idx === 95 ? trickyCfi : `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: idx === 0 ? longExcerpt.slice(0, 500) : `Saved passage ${idx + 1}`,
      note: idx === 95 ? 'Existing note on offscreen passage' : '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-focus', JSON.stringify(savedAnnotations)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:focus',
        bookId: 'book-focus',
        title: 'Focus & Labels Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    const qsaSpy = vi.spyOn(HTMLElement.prototype, 'querySelectorAll');

    // Trigger text selection matching offscreen card #95 and click "Add note" (startSelectionNote)
    sessionHooks.onSelection?.({
      cfi: trickyCfi,
      text: 'Saved passage 96',
    });
    await settle();

    const addNoteBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Add note',
    );
    expect(addNoteBtn).toBeDefined();
    qsaSpy.mockClear();
    addNoteBtn!.click();
    await settle();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(notesPanel).not.toBeNull();
    const notesBody = notesPanel.querySelector<HTMLElement>('.dialog-body')!;
    expect(notesBody.scrollTop).toBeGreaterThan(0);

    // Offscreen card #95 with special selector characters is mounted and its textarea has focus
    const editor = notesPanel.querySelector<HTMLTextAreaElement>(
      `[data-reader-focus="annotation-editor"]`,
    );
    expect(editor).not.toBeNull();
    expect(editor?.dataset.readerFocusId).toBe('id-"quote"|95:[test]');
    expect(document.activeElement).toBe(editor);

    // Verify focusReaderTarget never scanned '[data-reader-focus]' via querySelectorAll
    expect(qsaSpy.mock.calls.some(([selector]) => selector === '[data-reader-focus]')).toBe(false);

    // Scroll back to top to verify card 0 keeps visible button prefixes first and clips excerpt previews to <= 60 chars
    notesBody.scrollTop = 0;
    notesBody.dispatchEvent(new Event('scroll'));
    await settle();

    const card0 = notesPanel.querySelector<HTMLElement>('[data-annotation-index="0"]')!;
    expect(card0).not.toBeNull();
    // Full 500-char excerpt remains visible in the card button text
    expect(card0.querySelector('button')?.textContent).toContain(longExcerpt.slice(0, 500));

    const editBtn = card0.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-edit"]',
    )!;
    const deleteBtn = [...card0.querySelectorAll<HTMLButtonElement>('button')].at(-1)!;
    const editLabel = editBtn.getAttribute('aria-label')!;
    const deleteLabel = deleteBtn.getAttribute('aria-label')!;

    expect(editLabel.startsWith('Edit note')).toBe(true);
    expect(deleteLabel.startsWith('Delete')).toBe(true);
    // "Edit note for “" (15) + <=60-char excerpt + "”" (1) <= 76 chars (down from >515 chars)
    expect(editLabel.length).toBeLessThanOrEqual(76);
    expect(deleteLabel.length).toBeLessThanOrEqual(79);
    expect(editLabel).toContain('…');
    expect(deleteLabel).toContain('…');

    // Verify uncapped Markdown export still includes all 120 annotations even when virtualized
    const copyMarkdownBtn = [...notesPanel.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    )!;
    copyMarkdownBtn.click();
    await settle();
    expect(writeTextMock).toHaveBeenCalledOnce();
    const exportedMarkdown = String(writeTextMock.mock.calls[0]?.[0] ?? '');
    expect(exportedMarkdown).toContain('Saved passage 50');
    expect(exportedMarkdown).toContain('Saved passage 120');
  });

  it('includes the active TOC chapterLabel in onRelocated payloads for navigation and link relocations', async () => {
    const Reader = (await import('./Reader.svelte')).default;
    tocMock.mockReturnValue([
      { label: 'Chapter 1: Dawn', href: 'ch1.xhtml', children: [] },
      { label: 'Chapter 2: Dusk', href: 'ch2.xhtml#sec-1', children: [] },
    ]);
    sessionConfig.spineHrefs = ['cover.xhtml', 'ch1.xhtml', 'ch2.xhtml', 'ch2-part2.xhtml'];

    const relocatedCalls: ReaderLocation[] = [];
    const target = document.createElement('div');
    document.body.appendChild(target);
    const reader = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:toc-labels',
        bookId: 'book-toc-labels',
        title: 'TOC Labels Book',
        onBack: vi.fn(),
        onRelocated: (loc: ReaderLocation) => {
          relocatedCalls.push(loc);
        },
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        percentage: 0.02,
        href: 'cover.xhtml',
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'page',
    );
    await settle();

    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/6!/4/2)',
        xpath: '//body/DocFragment[3]/body/p[1]',
        percentage: 0.35,
        href: 'ch2.xhtml#sec-1',
        spineIndex: 2,
        pageIndex: 0,
        pageCount: 4,
      },
      'page',
    );
    await settle();

    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/8!/4/2)',
        xpath: '//body/DocFragment[4]/body/p[1]',
        percentage: 0.85,
        href: 'ch2-part2.xhtml',
        spineIndex: 3,
        pageIndex: 2,
        pageCount: 4,
      },
      'link',
    );
    await settle();
    expect(relocatedCalls).toHaveLength(2);

    const stayButton = target.querySelectorAll<HTMLButtonElement>('.reader-link-return button')[1];
    expect(stayButton).toBeDefined();
    stayButton?.click();
    await settle();

    expect(relocatedCalls).toEqual([
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2)',
        chapterLabel: null,
      }),
      expect.objectContaining({
        cfi: 'epubcfi(/6/6!/4/2)',
        chapterLabel: 'Chapter 2: Dusk',
      }),
      expect.objectContaining({
        cfi: 'epubcfi(/6/8!/4/2)',
        chapterLabel: 'Chapter 2: Dusk',
      }),
    ]);

    await unmount(reader);
    target.remove();
  });

  it('aligns tall 200%-text Delete controls inside .dialog-body on Shift+Tab from Close and anchors scroll on ResizeObserver growth', async () => {
    document.documentElement.style.fontSize = '32px';
    document.documentElement.style.setProperty('--text-scaling', '1');

    const observedCallbacks = new Map<Element, ResizeObserverCallback>();
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element): void {
        observedCallbacks.set(el, this.cb);
      }
      unobserve(el: Element): void {
        observedCallbacks.delete(el);
      }
      disconnect(): void {
        observedCallbacks.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const sixtyBookmarks = Array.from({ length: 60 }, (_, idx) => ({
      id: `bm-${idx}`,
      cfi: `epubcfi(/6/2!/4/${idx + 2})`,
      href: `ch-${idx + 1}.xhtml`,
      percentage: idx / 60,
      label: `Bookmark ${idx + 1}: Very long chapter section bookmark label at 200 percent text scaling`,
      savedAt: '2026-06-01T00:00:00.000Z',
    }));
    const sixtyAnnotations = Array.from({ length: 60 }, (_, idx) => ({
      id: `ann-${idx}`,
      cfi: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: `Highlighted passage ${idx + 1} spanning multiple lines at 200 percent text size on a 320x568 viewport.`,
      note: `Detailed reader note ${idx + 1} that makes the card taller than the compact dialog body.`,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));

    getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerBookmarks:book-200pct', JSON.stringify(sixtyBookmarks)],
        ['readerAnnotations:book-200pct', JSON.stringify(sixtyAnnotations)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:200pct',
        bookId: 'book-200pct',
        title: '200 Percent Scaling Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    // 1. #reader-annotations at 320x568 & 200% text with 60 tall cards (520px card > 320px dialog-body)
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    const notesBody = notesPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(notesBody, 'clientHeight', { configurable: true, value: 320 });
    vi.spyOn(notesBody, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: 120,
          bottom: 440,
          left: 0,
          right: 320,
          width: 320,
          height: 320,
        }) as DOMRect,
    );

    const closeNotesBtn = notesPanel.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    closeNotesBtn.focus();
    closeNotesBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
    );
    await settle();

    const lastNoteCard = notesPanel.querySelector<HTMLElement>('[data-annotation-index="59"]')!;
    expect(lastNoteCard).not.toBeNull();
    const lastNoteDeleteBtn = [...lastNoteCard.querySelectorAll<HTMLButtonElement>('button')].at(
      -1,
    )!;
    expect(document.activeElement).toBe(lastNoteDeleteBtn);

    // Simulate tall 520px card at 200% text where Delete button sits near card bottom (offset +464..+508)
    let card58Height = 264;
    const card59Height = 520;
    vi.spyOn(lastNoteDeleteBtn, 'getBoundingClientRect').mockImplementation(() => {
      const card59TopInBody = 58 * (264 + 8) + (card58Height + 8) - notesBody.scrollTop + 120;
      const btnTop = card59TopInBody + (card59Height - 56);
      return {
        top: btnTop,
        bottom: btnTop + 44,
        left: 16,
        right: 304,
        width: 288,
        height: 44,
      } as DOMRect;
    });

    // ResizeObserver measures card 59 at 520px and card 58 above it expanding from 264px to 440px (+176px)
    const card58 = notesPanel.querySelector<HTMLElement>('[data-annotation-index="58"]')!;
    card58Height = 440;
    observedCallbacks.get(card58)?.(
      [
        {
          target: card58,
          borderBoxSize: [{ blockSize: 440, inlineSize: 288 }],
          contentRect: { height: 440 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
        {
          target: lastNoteCard,
          borderBoxSize: [{ blockSize: 520, inlineSize: 288 }],
          contentRect: { height: 520 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    await settle();

    const noteBodyRect = notesBody.getBoundingClientRect();
    const noteDeleteRect = lastNoteDeleteBtn.getBoundingClientRect();
    expect(noteDeleteRect.top).toBeGreaterThanOrEqual(noteBodyRect.top);
    expect(noteDeleteRect.bottom).toBeLessThanOrEqual(noteBodyRect.bottom);

    // 2. #reader-bookmarks at 320x568 & 200% text with 60 tall cards (380px card > 320px dialog-body)
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const marksPanel = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    const marksBody = marksPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(marksBody, 'clientHeight', { configurable: true, value: 320 });
    vi.spyOn(marksBody, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: 120,
          bottom: 440,
          left: 0,
          right: 320,
          width: 320,
          height: 320,
        }) as DOMRect,
    );

    const closeMarksBtn = marksPanel.querySelector<HTMLButtonElement>(
      '[aria-label="Close bookmarks and history"]',
    )!;
    closeMarksBtn.focus();
    closeMarksBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
    );
    await settle();

    const lastMarkCard = marksPanel.querySelector<HTMLElement>('[data-bookmark-index="59"]')!;
    expect(lastMarkCard).not.toBeNull();
    const lastMarkDeleteBtn = marksPanel.querySelector<HTMLButtonElement>(
      '[data-reader-focus="bookmark-delete"][data-reader-focus-id="bm-59"]',
    )!;
    expect(document.activeElement).toBe(lastMarkDeleteBtn);

    vi.spyOn(lastMarkDeleteBtn, 'getBoundingClientRect').mockImplementation(() => {
      const card59TopInBody = 59 * (120 + 8) - marksBody.scrollTop + 120;
      const btnTop = card59TopInBody + (380 - 52);
      return {
        top: btnTop,
        bottom: btnTop + 44,
        left: 240,
        right: 284,
        width: 44,
        height: 44,
      } as DOMRect;
    });
    observedCallbacks.get(lastMarkCard)?.(
      [
        {
          target: lastMarkCard,
          borderBoxSize: [{ blockSize: 380, inlineSize: 288 }],
          contentRect: { height: 380 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    await settle();

    const marksBodyRect = marksBody.getBoundingClientRect();
    const markDeleteRect = lastMarkDeleteBtn.getBoundingClientRect();
    expect(markDeleteRect.top).toBeGreaterThanOrEqual(marksBodyRect.top);
    expect(markDeleteRect.bottom).toBeLessThanOrEqual(marksBodyRect.bottom);
  });

  it('supports bookmark rename Cancel, Escape and Android Back edit cancellation, and resets saved-note edits on close', async () => {
    const backState: { handler: (() => boolean) | null } = { handler: null };
    const initialBookmarks = [
      {
        id: 'bm-1',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'ch-1.xhtml',
        percentage: 0.1,
        label: 'Original chapter bookmark',
        savedAt: '2026-06-01T00:00:00.000Z',
      },
    ];
    const initialAnnotations = [
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/2!/4/4)',
        excerpt: 'Persisted passage quote',
        note: 'Persisted note text',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      },
    ];

    getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerBookmarks:book-inline-edit', JSON.stringify(initialBookmarks)],
        ['readerAnnotations:book-inline-edit', JSON.stringify(initialAnnotations)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:inline-edit',
        bookId: 'book-inline-edit',
        title: 'Inline Edit Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        registerBackHandler: (handler: () => boolean) => {
          backState.handler = handler;
          return () => {
            backState.handler = null;
          };
        },
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    // 1. Bookmark rename renders Save and Cancel; clicking Cancel restores original label and focuses Rename
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const marksPanel = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    marksPanel.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-rename"]')!.click();
    await settle();

    const bookmarkInput = marksPanel.querySelector<HTMLInputElement>(
      '[data-reader-focus="bookmark-editor"]',
    )!;
    expect(bookmarkInput).not.toBeNull();
    const formButtons = [...bookmarkInput.closest('form')!.querySelectorAll('button')];
    expect(formButtons.map((b) => b.textContent?.trim())).toEqual(['Save', 'Cancel']);

    bookmarkInput.value = 'Discarded bookmark rename';
    bookmarkInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    formButtons[1]!.click();
    await settle();

    expect(marksPanel.querySelector('[data-reader-focus="bookmark-editor"]')).toBeNull();
    expect(marksPanel.textContent).toContain('Original chapter bookmark');
    expect(marksPanel.textContent).not.toContain('Discarded bookmark rename');
    expect(document.activeElement).toBe(
      marksPanel.querySelector('[data-reader-focus="bookmark-rename"]'),
    );

    // 2. Escape during bookmark rename cancels only the rename while keeping #reader-bookmarks open
    marksPanel.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-rename"]')!.click();
    await settle();
    const escapeInBookmark = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    marksPanel
      .querySelector<HTMLInputElement>('[data-reader-focus="bookmark-editor"]')!
      .dispatchEvent(escapeInBookmark);
    await settle();
    expect(escapeInBookmark.defaultPrevented).toBe(true);
    expect(target.querySelector('#reader-bookmarks')).not.toBeNull();
    expect(marksPanel.querySelector('[data-reader-focus="bookmark-editor"]')).toBeNull();
    expect(document.activeElement).toBe(
      marksPanel.querySelector('[data-reader-focus="bookmark-rename"]'),
    );

    // 3. Android Back during bookmark rename cancels only the rename while keeping #reader-bookmarks open
    marksPanel.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-rename"]')!.click();
    await settle();
    expect(backState.handler?.()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-bookmarks')).not.toBeNull();
    expect(marksPanel.querySelector('[data-reader-focus="bookmark-editor"]')).toBeNull();
    expect(document.activeElement).toBe(
      marksPanel.querySelector('[data-reader-focus="bookmark-rename"]'),
    );

    // 4. Escape and Android Back during saved-note edit cancel only the edit while keeping #reader-annotations open
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;

    notesPanel.querySelector<HTMLButtonElement>('[data-reader-focus="annotation-edit"]')!.click();
    await settle();
    const noteTextarea = notesPanel.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    )!;
    noteTextarea.value = 'Unsaved draft before Escape';
    noteTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    noteTextarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(notesPanel.querySelector('[data-reader-focus="annotation-editor"]')).toBeNull();
    expect(notesPanel.textContent).toContain('Persisted note text');
    expect(document.activeElement).toBe(
      notesPanel.querySelector('[data-reader-focus="annotation-edit"]'),
    );

    notesPanel.querySelector<HTMLButtonElement>('[data-reader-focus="annotation-edit"]')!.click();
    await settle();
    expect(backState.handler?.()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(notesPanel.querySelector('[data-reader-focus="annotation-editor"]')).toBeNull();
    expect(document.activeElement).toBe(
      notesPanel.querySelector('[data-reader-focus="annotation-edit"]'),
    );

    // 5. Closing #reader-annotations during a saved-note edit resets editingAnnotationId and annotationDrafts
    // while keeping active page-selection highlight drafts untouched
    sessionHooks.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/99)',
      text: 'Active page selection passage',
    });
    await settle();
    const selectionDraftTextarea = notesPanel.querySelector<HTMLTextAreaElement>('form textarea')!;
    selectionDraftTextarea.value = 'Unsaved page selection highlight note';
    selectionDraftTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    notesPanel.querySelector<HTMLButtonElement>('[data-reader-focus="annotation-edit"]')!.click();
    await settle();
    const dirtySavedEditor = notesPanel.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    )!;
    dirtySavedEditor.value = 'Dirty saved-card draft to discard on close';
    dirtySavedEditor.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    notesPanel
      .querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const reopenedNotesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(reopenedNotesPanel.querySelector('[data-reader-focus="annotation-editor"]')).toBeNull();
    expect(reopenedNotesPanel.textContent).toContain('Persisted note text');
    expect(reopenedNotesPanel.textContent).not.toContain(
      'Dirty saved-card draft to discard on close',
    );
    expect(reopenedNotesPanel.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe(
      'Unsaved page selection highlight note',
    );
  });

  it('resolves chapterLabel and bookmark state in a single pass per relocation without duplicate location commits or empty-TOC reindexing', async () => {
    const compareSpy = vi.spyOn(
      EpubCFI.prototype as unknown as { compare: (a: unknown, b: unknown) => number },
      'compare',
    );
    const localTarget = document.createElement('div');
    document.body.appendChild(localTarget);

    const keys = readerPreferenceKeys('book-single-pass');
    getPreferencesMock.mockResolvedValue(
      new Map([
        [
          keys.bookmarks,
          JSON.stringify([
            {
              id: 'epubcfi(/6/6!/4/2/1:12)|ch2.xhtml',
              cfi: 'epubcfi(/6/6!/4/2/1:12)',
              href: 'ch2.xhtml',
              percentage: 0.35,
              label: '35% · ch2.xhtml',
              savedAt: '2026-01-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    tocMock.mockReturnValue([
      {
        label: 'Chapter 1: Dawn',
        href: 'ch1.xhtml',
        children: [],
      },
      {
        label: 'Chapter 2: Dusk',
        href: 'ch2.xhtml',
        children: [],
      },
    ]);
    sessionConfig.spineHrefs = ['cover.xhtml', 'ch1.xhtml', 'ch2.xhtml', 'ch2-cont.xhtml'];

    const relocatedCalls: ReaderLocation[] = [];
    const reader = mount(Reader, {
      target: localTarget,
      props: {
        bookUrl: 'blob:single-pass',
        bookId: 'book-single-pass',
        title: 'Single Pass Book',
        onBack: vi.fn(),
        onRelocated: (loc: ReaderLocation) => {
          relocatedCalls.push(loc);
        },
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    const tocBaselineCalls = tocMock.mock.calls.length;
    const cornerButton = localTarget.querySelector<HTMLButtonElement>('.reader-bookmark-corner');
    expect(cornerButton).not.toBeNull();
    compareSpy.mockClear();

    // Page relocation into bookmarked range updates title, bookmark corner, and onRelocated in one pass.
    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        endCfi: 'epubcfi(/6/6!/4/4/1:40)',
        xpath: '//body/DocFragment[3]/body/p[1]',
        percentage: 0.35,
        href: 'ch2.xhtml',
        spineIndex: 2,
        pageIndex: 1,
        pageCount: 4,
      },
      'page',
    );
    await settle();

    expect(relocatedCalls).toHaveLength(1);
    expect(relocatedCalls[0]).toEqual(
      expect.objectContaining({
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        chapterLabel: 'Chapter 2: Dusk',
      }),
    );
    expect(document.title).toContain('Chapter 2: Dusk');
    expect(cornerButton?.getAttribute('aria-pressed')).toBe('true');
    expect(cornerButton?.dataset.bookmarked).toBe('true');
    // Single-pass location commit evaluates findBookmarksInRange once (1 bound order + 2 range checks = 3 compares, not 6).
    expect(compareSpy).toHaveBeenCalledTimes(3);
    // Live tocIndex is reused on steady-state turns without re-querying session.tableOfContents().
    expect(tocMock.mock.calls.length).toBe(tocBaselineCalls);

    // Continuation spine section inherits preceding chapter label in one pass and clears bookmark state.
    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        endCfi: 'epubcfi(/6/8!/4/4/1:30)',
        xpath: '//body/DocFragment[4]/body/p[1]',
        percentage: 0.5,
        href: 'ch2-cont.xhtml',
        spineIndex: 3,
        pageIndex: 0,
        pageCount: 2,
      },
      'page',
    );
    await settle();

    expect(relocatedCalls).toHaveLength(2);
    expect(relocatedCalls[1]).toEqual(
      expect.objectContaining({
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        chapterLabel: 'Chapter 2: Dusk',
      }),
    );
    expect(cornerButton?.getAttribute('aria-pressed')).toBe('false');
    expect(cornerButton?.dataset.bookmarked).toBeUndefined();
    expect(tocMock.mock.calls.length).toBe(tocBaselineCalls);

    await unmount(reader);
    localTarget.remove();

    // Also verify an empty-TOC book does not call session.tableOfContents() on subsequent turns.
    const emptyTarget = document.createElement('div');
    document.body.appendChild(emptyTarget);
    tocMock.mockClear();
    tocMock.mockReturnValue([]);
    sessionConfig.spineHrefs = ['section-1.xhtml', 'section-2.xhtml'];
    const emptyRelocated: ReaderLocation[] = [];
    const emptyReader = mount(Reader, {
      target: emptyTarget,
      props: {
        bookUrl: 'blob:empty-toc',
        bookId: 'book-empty-toc',
        title: 'Empty TOC Book',
        onBack: vi.fn(),
        onRelocated: (loc: ReaderLocation) => {
          emptyRelocated.push(loc);
        },
      },
    });
    await vi.waitFor(() => expect(tocMock).toHaveBeenCalled());
    await settle();
    const afterOpenCalls = tocMock.mock.calls.length;

    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '//body/DocFragment[2]/body/p[1]',
        percentage: 0.5,
        href: 'section-2.xhtml',
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 1,
      },
      'page',
    );
    await settle();

    expect(emptyRelocated).toEqual([
      expect.objectContaining({
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        chapterLabel: null,
      }),
    ]);
    expect(tocMock.mock.calls.length).toBe(afterOpenCalls);

    await unmount(emptyReader);
    emptyTarget.remove();
    sessionConfig.spineHrefs = [];
    compareSpy.mockRestore();
  });

  it('auto-commits excursions after reading on, search acceptance, and manual sync Stay here', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const relocatedCalls: ReaderLocation[] = [];
    const onBack = vi.fn();
    let beforeFlush = null as (() => void) | null;
    const onSyncLatest = vi.fn(async () => ({
      xpath: '//body/DocFragment[3]/body/p[1]',
      percentage: 0.9,
      accept: vi.fn(async () => undefined),
    }));

    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'ch1.xhtml', children: [] },
      { label: 'Chapter 2', href: 'ch2.xhtml', children: [] },
      { label: 'Notes', href: 'notes.xhtml', children: [] },
    ]);

    const reader = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:excursion-commits',
        bookId: 'book-excursion-commits',
        title: 'Excursion Commits',
        initialCfi: 'epubcfi(/6/2!/4/2)',
        onBack,
        onRelocated: (loc: ReaderLocation) => relocatedCalls.push(loc),
        onSyncLatest,
        registerBeforeFlush: (handler: () => void) => {
          beforeFlush = handler;
          return () => {
            beforeFlush = null;
          };
        },
      },
    });
    await settle();

    const ch1Loc: ReaderLocation = {
      cfi: 'epubcfi(/6/2!/4/2)',
      xpath: '//body/DocFragment[1]/body/p[1]',
      percentage: 0.1,
      href: 'ch1.xhtml',
      spineIndex: 0,
      pageIndex: 0,
      pageCount: 4,
    };
    const ch2Landing: ReaderLocation = {
      cfi: 'epubcfi(/6/4!/4/2)',
      xpath: '//body/DocFragment[2]/body/p[1]',
      percentage: 0.4,
      href: 'ch2.xhtml',
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 4,
    };
    const ch2Turn1: ReaderLocation = {
      ...ch2Landing,
      cfi: 'epubcfi(/6/4!/4/4)',
      xpath: '//body/DocFragment[2]/body/p[2]',
      percentage: 0.45,
      pageIndex: 1,
    };
    const notesLanding: ReaderLocation = {
      cfi: 'epubcfi(/6/6!/4/2)',
      xpath: '//body/DocFragment[3]/body/p[1]',
      percentage: 0.7,
      href: 'notes.xhtml',
      spineIndex: 2,
      pageIndex: 0,
      pageCount: 5,
    };

    sessionHooks.onLocation?.(ch1Loc, 'restore');
    await settle();

    // 1. Explicit jump stays gated (with Back to) while browsing 2 pages, then commits on the 3rd
    sessionHooks.onLocation?.(ch2Landing, 'jump');
    await settle();
    expect(relocatedCalls).toEqual([]);
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    sessionHooks.onLocation?.(ch2Turn1, 'page');
    await settle();
    sessionHooks.onLocation?.({ ...ch2Turn1, cfi: 'epubcfi(/6/4!/4/6)', pageIndex: 2 }, 'page');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(relocatedCalls).toEqual([]);
    sessionHooks.onLocation?.({ ...ch2Turn1, cfi: 'epubcfi(/6/4!/4/8)', pageIndex: 3 }, 'page');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(relocatedCalls).toEqual([expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/8)' })]);

    // 2. Link excursion stays gated for 2 turns in the same spine, then commits on the 3rd turn
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(notesLanding, 'link');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    sessionHooks.onLocation?.({ ...notesLanding, cfi: 'epubcfi(/6/6!/4/4)', pageIndex: 1 }, 'page');
    await settle();
    sessionHooks.onLocation?.({ ...notesLanding, cfi: 'epubcfi(/6/6!/4/6)', pageIndex: 2 }, 'page');
    await settle();
    expect(relocatedCalls).toEqual([]);
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    sessionHooks.onLocation?.({ ...notesLanding, cfi: 'epubcfi(/6/6!/4/8)', pageIndex: 3 }, 'page');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(relocatedCalls).toEqual([expect.objectContaining({ cfi: 'epubcfi(/6/6!/4/8)' })]);

    // 3. Link excursion also auto-commits immediately when a page turn crosses spine sections
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(ch2Landing, 'link');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    sessionHooks.onLocation?.(notesLanding, 'page');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(relocatedCalls).toEqual([expect.objectContaining({ cfi: notesLanding.cfi })]);

    // 4. Accepting a search match while returnStack is active clears returnStack and calls onRelocated
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(ch2Landing, 'link');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    sessionHooks.onLocation?.(
      { ...notesLanding, cfi: 'epubcfi(/6/6!/4/10)', pageIndex: 3 },
      'search',
    );
    await settle();
    beforeFlush?.();
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(relocatedCalls).toEqual([expect.objectContaining({ cfi: 'epubcfi(/6/6!/4/10)' })]);

    // 5. flushPendingReaderState (backgrounding) leaves jump excursions gated, like links
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(ch1Loc, 'jump');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    beforeFlush?.();
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(relocatedCalls).toEqual([]);

    // 6. Manual Sync -> Stay here during a link excursion clears returnStack and commits local location
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(ch2Landing, 'link');
    await settle();
    beforeFlush?.();
    await settle();
    expect(relocatedCalls).toEqual([]);
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('[data-reader-focus="sync-latest"]')!.click();
    await settle();
    const stayDialogBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Stay here');
    expect(stayDialogBtn).toBeDefined();
    stayDialogBtn?.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(relocatedCalls).toEqual([expect.objectContaining({ cfi: ch2Landing.cfi })]);

    // 7. Same-CFI jump does not create an excursion, and jumping from an already-queued return origin
    //    keeps returnStack deduplicated while switching activeExcursion to jump
    relocatedCalls.length = 0;
    sessionHooks.onLocation?.(ch2Landing, 'jump');
    await settle();
    expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

    sessionHooks.onLocation?.(ch1Loc, 'link');
    await settle();
    sessionHooks.onLocation?.(ch2Landing, 'link');
    await settle();
    expect(
      target.querySelector('[aria-label^="Return (2) to previous reading location"]'),
    ).not.toBeNull();

    sessionHooks.onLocation?.(notesLanding, 'jump');
    await settle();
    expect(
      target.querySelector('[aria-label^="Return (2) to previous reading location"]'),
    ).not.toBeNull();

    sessionHooks.onLocation?.({ ...notesLanding, cfi: 'epubcfi(/6/6!/4/4)', pageIndex: 1 }, 'page');
    await settle();
    expect(
      target.querySelector('[aria-label^="Return (2) to previous reading location"]'),
    ).not.toBeNull();
    expect(relocatedCalls).toEqual([]);

    // 8. Unmounting during an active jump excursion keeps the synced position (browsing only)
    await unmount(reader);
    expect(relocatedCalls).toEqual([]);
    target.remove();
  });

  it('resolves chapter match index and total in openSearchResult for both complete and mid-chapter truncated batches', async () => {
    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 2', href: 'chapter-2.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:search-counter',
        bookId: 'book-search-counter',
        title: 'Search Counter Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    currentHandlers()!.onRelocated(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter-1.xhtml', spineIndex: 0 }),
      'restore',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const chapter1Matches: ReaderSearchResult[] = [
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'First lantern in Chapter 1',
        segments: [{ text: 'lantern', match: true }],
        href: 'chapter-1.xhtml',
        spineIndex: 0,
      },
      {
        cfi: 'epubcfi(/6/2!/4/4/1:0)',
        excerpt: 'Second lantern in Chapter 1',
        segments: [{ text: 'lantern', match: true }],
        href: 'chapter-1.xhtml',
        spineIndex: 0,
      },
      {
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        excerpt: 'Third lantern in Chapter 1',
        segments: [{ text: 'lantern', match: true }],
        href: 'chapter-1.xhtml',
        spineIndex: 0,
      },
    ];

    streamSearchMock.mockResolvedValueOnce({
      results: chapter1Matches,
      scannedChapters: 2,
      totalChapters: 2,
      truncated: false,
      limit: 1000,
      nextCursor: null,
    });

    const searchDialog = target.querySelector<HTMLElement>('#reader-search')!;
    const queryInput = searchDialog.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = 'lantern';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchDialog.querySelector<HTMLButtonElement>('[data-search-find-all]')!.click();
    await settle();

    stepSearchMock.mockClear();
    const resultButtons = searchDialog.querySelectorAll<HTMLButtonElement>('ol button');
    expect(resultButtons).toHaveLength(3);
    resultButtons[1]!.click();
    await settle();

    expect(stepSearchMock).not.toHaveBeenCalled();
    const matchBar = target.querySelector<HTMLElement>('#reader-search-match-bar')!;
    expect(matchBar).not.toBeNull();
    expect(matchBar.querySelector('.reader-search-bar-meta')?.textContent?.trim()).toBe(
      'Chapter 1 · 2 of 3',
    );
    expect(matchBar.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      'Chapter 1 · 2 of 3',
    );

    // Mid-chapter truncated batch resolves true chapter total via stepSearch
    streamSearchMock.mockResolvedValueOnce({
      results: chapter1Matches.slice(0, 2),
      scannedChapters: 1,
      totalChapters: 2,
      truncated: true,
      limit: 1000,
      nextCursor: {
        query: 'lantern',
        sectionIndex: 0,
        sectionCursor: { query: 'lantern', lowerOffset: 42, segmentIndex: 2 },
      },
    });
    matchBar.querySelector<HTMLButtonElement>('[aria-label="Show all search results"]')!.click();
    await settle();

    stepSearchMock.mockResolvedValueOnce({
      match: chapter1Matches[1]!,
      wrapped: false,
      chapterMatchIndex: 1,
      chapterMatchCount: 5,
      scannedChapters: 1,
      totalChapters: 2,
    });
    target.querySelectorAll<HTMLButtonElement>('#reader-search ol button')[1]!.click();
    await settle();

    expect(stepSearchMock).toHaveBeenCalledOnce();
    const updatedBar = target.querySelector<HTMLElement>('#reader-search-match-bar')!;
    expect(updatedBar.querySelector('.reader-search-bar-meta')?.textContent?.trim()).toBe(
      'Chapter 1 · 2 of 5',
    );
    expect(updatedBar.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      'Chapter 1 · 2 of 5',
    );
  });

  it('virtualizes 3,000 accumulated search results across three Continue results batches while preserving ARIA set counts and Tab focus bridging', async () => {
    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 2', href: 'chapter-2.xhtml', children: [] },
      { label: 'Chapter 3', href: 'chapter-3.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:search-virtual-3000',
        bookId: 'book-search-virtual-3000',
        title: 'Virtualized Search Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    currentHandlers()!.onRelocated(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter-1.xhtml', spineIndex: 0 }),
      'restore',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const makeBatchResults = (batchIndex: number): ReaderSearchResult[] =>
      Array.from({ length: 1000 }, (_, offset) => {
        const globalIndex = batchIndex * 1000 + offset;
        return {
          cfi: `epubcfi(/6/${(batchIndex + 1) * 2}!/4/${(offset + 1) * 2}/1:0)`,
          excerpt: `Virtualized match #${globalIndex + 1} in chapter ${batchIndex + 1}`,
          segments: [
            { text: 'Virtualized ', match: false },
            { text: 'match', match: true },
            { text: ` #${globalIndex + 1} in chapter ${batchIndex + 1}`, match: false },
          ],
          href: `chapter-${batchIndex + 1}.xhtml`,
          spineIndex: batchIndex,
        };
      });

    const cursor1 = { query: 'match', sectionIndex: 1, sectionCursor: null };
    const cursor2 = { query: 'match', sectionIndex: 2, sectionCursor: null };

    streamSearchMock
      .mockResolvedValueOnce({
        results: makeBatchResults(0),
        scannedChapters: 1,
        totalChapters: 3,
        truncated: true,
        limit: 1000,
        nextCursor: cursor1,
      })
      .mockResolvedValueOnce({
        results: makeBatchResults(1),
        scannedChapters: 1,
        totalChapters: 3,
        truncated: true,
        limit: 1000,
        nextCursor: cursor2,
      })
      .mockResolvedValueOnce({
        results: makeBatchResults(2),
        scannedChapters: 1,
        totalChapters: 3,
        truncated: false,
        limit: 1000,
        nextCursor: null,
      });

    const searchPanel = target.querySelector<HTMLElement>('#reader-search')!;
    const searchBody = searchPanel.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(searchBody, 'clientHeight', { configurable: true, value: 360 });

    const queryInput = searchPanel.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = 'match';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchPanel.querySelector<HTMLButtonElement>('[data-search-find-all]')!.click();
    await settle();

    const clickContinue = () => {
      const continueBtn = [...searchPanel.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.includes('Continue results'),
      );
      expect(continueBtn).toBeDefined();
      continueBtn!.click();
    };

    clickContinue();
    await settle();
    clickContinue();
    await settle();

    expect(searchPanel.textContent).toContain('3000 matches shown.');

    const list = searchPanel.querySelector<HTMLOListElement>('ol')!;
    Object.defineProperty(list, 'offsetTop', { configurable: true, value: 140 });
    searchBody.scrollTop = 0;
    searchBody.dispatchEvent(new Event('scroll'));
    await settle();

    const initialMountedRows = [
      ...list.querySelectorAll<HTMLElement>('[data-search-result-index]'),
    ];
    expect(initialMountedRows.length).toBeLessThan(20);
    expect(list.querySelectorAll('[data-virtual-spacer="search"]')).toHaveLength(1);
    expect(initialMountedRows[0]?.getAttribute('aria-setsize')).toBe('3000');
    expect(initialMountedRows[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(initialMountedRows.at(-1)?.getAttribute('aria-setsize')).toBe('3000');
    expect(initialMountedRows.at(-1)?.getAttribute('aria-posinset')).toBe(
      String(initialMountedRows.length),
    );

    // Scroll into the middle of the 3,000-match list (~item 1,500)
    searchBody.scrollTop = 140 + 1500 * 96;
    searchBody.dispatchEvent(new Event('scroll'));
    await settle();

    const midRows = [...list.querySelectorAll<HTMLElement>('[data-search-result-index]')];
    const midIndices = midRows.map((el) => Number(el.dataset.searchResultIndex));
    expect(midRows.length).toBeLessThan(20);
    expect(midIndices[0]).toBeGreaterThan(0);
    expect(midIndices.at(-1)).toBeLessThan(2999);
    for (let i = 1; i < midIndices.length; i += 1) {
      expect(midIndices[i]).toBe(midIndices[i - 1]! + 1);
    }
    expect(midIndices.some((idx) => idx >= 1498 && idx <= 1503)).toBe(true);
    expect(list.querySelectorAll('[data-virtual-spacer="search"]')).toHaveLength(2);

    // Reset to top and verify Tab bridging across the virtual spacer
    searchBody.scrollTop = 0;
    searchBody.dispatchEvent(new Event('scroll'));
    await settle();

    const topIndices = [...list.querySelectorAll<HTMLElement>('[data-search-result-index]')].map(
      (el) => Number(el.dataset.searchResultIndex),
    );
    const edgeIndex = topIndices.filter((idx) => idx < 2999).at(-1)!;
    expect(topIndices).not.toContain(edgeIndex + 1);

    const edgeBtn = list
      .querySelector<HTMLElement>(`[data-search-result-index="${edgeIndex}"]`)!
      .querySelector<HTMLButtonElement>('button')!;
    edgeBtn.focus();

    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    edgeBtn.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    await settle();

    const bridgedCard = list.querySelector<HTMLElement>(
      `[data-search-result-index="${edgeIndex + 1}"]`,
    );
    expect(bridgedCard).not.toBeNull();
    expect(document.activeElement).toBe(bridgedCard!.querySelector('button'));

    // Shift+Tab from Close mounts and focuses final result #3,000 on demand
    const closeSearchBtn = searchPanel.querySelector<HTMLButtonElement>(
      '[aria-label="Close book search"]',
    )!;
    closeSearchBtn.focus();
    const shiftTabFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeSearchBtn.dispatchEvent(shiftTabFromClose);
    expect(shiftTabFromClose.defaultPrevented).toBe(true);
    await settle();

    const finalSearchCard = list.querySelector<HTMLElement>('[data-search-result-index="2999"]');
    expect(finalSearchCard).not.toBeNull();
    expect(finalSearchCard?.getAttribute('aria-posinset')).toBe('3000');
    expect(document.activeElement).toBe(finalSearchCard!.querySelector('button'));
  });

  it('mounts #reader-search-match-bar outside .reader-viewport before displayCfi and rolls back when displayCfi fails', async () => {
    const callLog: string[] = [];
    syncViewportLayoutMock.mockImplementation(() => {
      const dock = target.querySelector('#reader-search-match-bar');
      const viewport = target.querySelector('.reader-viewport');
      callLog.push(
        `syncViewportLayout:dock=${Boolean(dock)}:outside=${Boolean(dock && viewport && !viewport.contains(dock))}`,
      );
    });
    displayCfiMock.mockImplementationOnce(async () => {
      const dock = target.querySelector('#reader-search-match-bar');
      const viewport = target.querySelector('.reader-viewport');
      callLog.push(
        `displayCfi:dock=${Boolean(dock)}:outside=${Boolean(dock && viewport && !viewport.contains(dock))}`,
      );
      return true;
    });
    stepSearchMock.mockResolvedValueOnce({
      match: {
        cfi: 'epubcfi(/6/2!/4/2/10:0)',
        href: 'ch1.xhtml',
        spineIndex: 0,
        excerpt: 'Bottom match excerpt',
        segments: [{ text: 'Bottom match excerpt', match: true }],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 2,
      scannedChapters: 1,
      totalChapters: 1,
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:search-dock',
        bookId: 'book-search-dock',
        title: 'Search Dock Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/2!/4/2/2:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        percentage: 0.1,
        href: 'ch1.xhtml',
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 3,
      },
      'restore',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const searchInput = target.querySelector<HTMLInputElement>(
      '#reader-search input[type="search"]',
    )!;
    searchInput.value = 'Bottom match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    await settle();

    expect(callLog).toEqual([
      'syncViewportLayout:dock=true:outside=true',
      'displayCfi:dock=true:outside=true',
    ]);
    const searchDock = target.querySelector<HTMLElement>('#reader-search-match-bar');
    const viewport = target.querySelector<HTMLElement>('.reader-viewport')!;
    expect(searchDock).not.toBeNull();
    expect(viewport.contains(searchDock)).toBe(false);

    // Close dock and verify rollback when displayCfi returns false
    [...searchDock!.querySelectorAll<HTMLButtonElement>('.reader-search-bar-actions > button')]
      .at(-1)!
      .click();
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
      ?.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    const retryInput = target.querySelector<HTMLInputElement>(
      '#reader-search input[type="search"]',
    )!;
    retryInput.value = 'Unavailable match';
    retryInput.dispatchEvent(new Event('input', { bubbles: true }));
    stepSearchMock.mockResolvedValueOnce({
      match: {
        cfi: 'epubcfi(/6/2!/4/2/99:0)',
        href: 'ch1.xhtml',
        spineIndex: 0,
        excerpt: 'Unavailable match',
        segments: [{ text: 'Unavailable match', match: true }],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 1,
      scannedChapters: 1,
      totalChapters: 1,
    });
    displayCfiMock.mockResolvedValueOnce(false);
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    await settle();

    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
    expect(target.querySelector('#reader-search')?.textContent).toContain(
      'This search result is no longer available in the current EPUB.',
    );
  });

  it('mirrors RTL chrome metadata, jump controls, link return, and search dock while isolating LTR UI strings and vertical swipes', async () => {
    readingDirectionMock.mockReturnValue('rtl');
    tocMock.mockReturnValue([{ label: '第一章 縦書き', href: 'ch1.xhtml', children: [] }]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:rtl-vertical',
        bookId: 'book-rtl-vertical',
        title: '縦書きテスト',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/2!/4/2/2:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        percentage: 0,
        href: 'ch1.xhtml',
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 5,
        direction: 'rtl',
        axis: 'vertical',
      },
      'restore',
    );
    await settle();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.dataset.direction).toBe('rtl');
    expect(shell.dataset.axis).toBe('vertical');

    const emitPointer = (
      el: Element,
      type: string,
      pointerId: number,
      clientX: number,
      clientY: number,
    ) => {
      el.dispatchEvent(
        Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY }), {
          pointerId,
          pointerType: 'touch',
          isPrimary: true,
        }),
      );
    };

    // Top reveal forwards vertical swipes in vertical axis mode (upward -> next, downward -> previous)
    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    emitPointer(topReveal, 'pointerdown', 11, 160, 36);
    emitPointer(topReveal, 'pointermove', 11, 156, -28);
    emitPointer(topReveal, 'pointerup', 11, 156, -28);
    await settle();
    expect(nextSessionMock).toHaveBeenCalledOnce();
    emitPointer(topReveal, 'pointerdown', 13, 160, 10);
    emitPointer(topReveal, 'pointermove', 13, 160, 74);
    emitPointer(topReveal, 'pointerup', 13, 160, 74);
    await settle();
    expect(previousSessionMock).toHaveBeenCalledOnce();

    // Bottom reveal preserves upward swipe footer reveal in vertical mode
    const bottomReveal = target.querySelector<HTMLButtonElement>('.reader-bottom-reveal')!;
    emitPointer(bottomReveal, 'pointerdown', 12, 160, 560);
    emitPointer(bottomReveal, 'pointermove', 12, 160, 510);
    emitPointer(bottomReveal, 'pointerup', 12, 160, 510);
    await settle();
    const revealedFooter = target.querySelector<HTMLElement>(
      'footer.reader-bottom:not(.reader-controls-bottom)',
    );
    expect(revealedFooter).not.toBeNull();
    expect(revealedFooter?.querySelector('span[dir="ltr"]')?.textContent?.trim()).toBe(
      'Page 1 of 5 · 0%',
    );

    // Show reading controls and verify .reader-scrubber-meta + #reader-jump RTL alignment
    getHandlers()?.onZoneTap('center');
    await settle();

    const scrubberMeta = target.querySelector<HTMLElement>('.reader-scrubber-meta')!;
    expect(scrubberMeta).not.toBeNull();
    const scrubberJumpSpan = scrubberMeta.querySelector<HTMLElement>(
      'button[aria-controls="reader-jump"] > span[dir="ltr"]',
    );
    expect(scrubberJumpSpan?.textContent?.trim()).toBe('Page 1 of 5 · 0%');
    expect(
      target.querySelector<HTMLInputElement>('.reader-scrubber-range')?.getAttribute('dir'),
    ).toBe('rtl');

    // Open #reader-jump via scrubber jump button and verify LTR-isolated labels + RTL range
    scrubberMeta.querySelector<HTMLButtonElement>('button[aria-controls="reader-jump"]')!.click();
    await settle();
    const jumpDialog = target.querySelector<HTMLElement>('#reader-jump')!;
    expect(jumpDialog).not.toBeNull();
    expect(
      jumpDialog.querySelector<HTMLElement>('.reader-jump-location span[dir="ltr"] > bdi')
        ?.textContent,
    ).toBe('第一章 縦書き');
    expect(
      jumpDialog.querySelector<HTMLElement>('.reader-jump-location span[dir="ltr"]')?.textContent,
    ).toContain('Page 1 of 5');
    expect(
      jumpDialog
        .querySelector<HTMLElement>('.reader-jump-progress-header > span[dir="ltr"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Book progress: 0%');
    expect(
      jumpDialog.querySelector<HTMLInputElement>('input[type="range"]')?.getAttribute('dir'),
    ).toBe('rtl');
    jumpDialog
      .querySelector<HTMLButtonElement>('button[aria-label="Close go to page or percentage"]')!
      .click();
    await settle();

    // Link excursion return banner isolates localized strings with dir="ltr"
    sessionHooks.onLocation?.(
      {
        cfi: 'epubcfi(/6/4!/4/2/2:0)',
        xpath: '//body/DocFragment[2]/body/p[1]',
        percentage: 0.5,
        href: 'ch2.xhtml',
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 2,
        direction: 'rtl',
        axis: 'vertical',
      },
      'link',
    );
    await settle();
    const linkReturnSpans = [
      ...target.querySelectorAll<HTMLElement>('.reader-link-return button > span[dir="ltr"]'),
    ].map((el) => el.textContent?.trim());
    expect(linkReturnSpans).toEqual(['Back to 0%', 'Stay']);

    // Search dock preserves accessible DOM order while isolating status and button text with dir="ltr"
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
      ?.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce({
      match: {
        cfi: 'epubcfi(/6/4!/4/2/4:0)',
        href: 'ch2.xhtml',
        spineIndex: 1,
        excerpt: '縦書きマッチ',
        segments: [{ text: '縦書きマッチ', match: true }],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 3,
      scannedChapters: 1,
      totalChapters: 2,
    });
    const input = target.querySelector<HTMLInputElement>('#reader-search input[type="search"]')!;
    input.value = '縦書き';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    await settle();

    const searchDock = target.querySelector<HTMLElement>('#reader-search-match-bar')!;
    expect(searchDock).not.toBeNull();
    expect(
      [
        ...searchDock.querySelectorAll<HTMLButtonElement>('.reader-search-bar-actions > button'),
      ].map((btn) => btn.textContent?.trim()),
    ).toEqual(['Previous', 'All results', 'Next', 'Return', 'Close']);
    expect(
      searchDock.querySelectorAll('.reader-search-bar-actions > button > span[dir="ltr"]').length,
    ).toBe(5);
    expect(searchDock.querySelector('.reader-search-bar-meta[dir="ltr"]')).not.toBeNull();
  });

  it('hides the corner bookmark button and floating progress pill when Show reading shortcuts is turned off', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:reading-shortcuts',
        bookId: 'book-reading-shortcuts',
        title: 'Reading Shortcuts Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    expect(target.querySelector('.reader-bookmark-corner')).not.toBeNull();
    expect(target.querySelector('.reader-progress-reveal')).not.toBeNull();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();

    const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
    const shortcutsCheckbox = [...appearancePanel.querySelectorAll<HTMLLabelElement>('label')]
      .find((label) => label.textContent?.includes('Show reading shortcuts'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(shortcutsCheckbox).not.toBeNull();
    expect(shortcutsCheckbox?.checked).toBe(true);

    shortcutsCheckbox!.checked = false;
    shortcutsCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(target.querySelector('.reader-bookmark-corner')).toBeNull();
    expect(target.querySelector('.reader-progress-reveal')).toBeNull();

    shortcutsCheckbox!.checked = true;
    shortcutsCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(target.querySelector('.reader-bookmark-corner')).not.toBeNull();
    expect(target.querySelector('.reader-progress-reveal')).not.toBeNull();
  });

  it('switches between Pages and Continuous scroll mode in-session while preserving search match bar, return state, and routing scrolled outer-margin clicks to chrome toggle', async () => {
    stepSearchMock.mockResolvedValueOnce({
      match: {
        cfi: 'epubcfi(/6/4!/4/6/1:10)',
        href: 'ch2.xhtml',
        spineIndex: 1,
        excerpt: 'Continuous scroll match excerpt',
        segments: [{ text: 'Continuous scroll match excerpt', match: true }],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 2,
      scannedChapters: 2,
      totalChapters: 2,
    });
    displayCfiMock.mockImplementationOnce(async (cfi: string) => {
      sessionHooks.onLocation?.(
        makeLocation({
          cfi,
          xpath: '//body/DocFragment[2]/body/p[3]',
          percentage: 0.42,
          href: 'ch2.xhtml',
          spineIndex: 1,
        }),
        'jump',
        { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'ch1.xhtml' },
      );
      return true;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:continuous-scroll',
        bookId: 'book-continuous-scroll',
        title: 'Webnovel Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
    await settle();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    const viewport = target.querySelector<HTMLElement>('.reader-viewport')!;
    expect(shell.dataset.flow).toBe('paginated');

    sessionHooks.onLocation?.(
      makeLocation({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        percentage: 0.1,
        href: 'ch1.xhtml',
        spineIndex: 0,
      }),
      'restore',
    );
    await settle();

    // Open search and jump to a match so #reader-search-match-bar, search highlight, and excursion return are active
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const searchInput = target.querySelector<HTMLInputElement>(
      '#reader-search input[type="search"]',
    )!;
    searchInput.value = 'Continuous';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();
    await settle();

    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
    expect(setSearchHighlightMock).toHaveBeenCalledWith('epubcfi(/6/4!/4/6/1:10)');

    // Open Appearance and toggle Reading mode without destroying ReaderSession
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
      ?.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();

    const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
    const modeSelect = [...appearancePanel.querySelectorAll<HTMLLabelElement>('label')]
      .find((label) => label.textContent?.includes('Reading mode'))
      ?.querySelector<HTMLSelectElement>('select');
    expect(modeSelect).not.toBeNull();
    expect(modeSelect?.value).toBe('paginated');

    applyAppearanceMock.mockClear();
    destroySessionMock.mockClear();

    modeSelect!.value = 'scrolled';
    modeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(shell.dataset.flow).toBe('scrolled');
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    expect(destroySessionMock).not.toHaveBeenCalled();
    expect(applyAppearanceMock).toHaveBeenCalledWith(expect.objectContaining({ flow: 'scrolled' }));
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();

    // Close Appearance panel and verify outer side-margin clicks toggle chrome instead of turning pages
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    if (!target.querySelector('.reader-top-reveal')) {
      const onTap = openSessionMock.mock.calls[0]?.[6] as
        ((zone: 'previous' | 'center' | 'next') => void) | undefined;
      onTap?.('center');
      await settle();
    }
    expect(target.querySelector('.reader-top-reveal')).not.toBeNull();

    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(346, 0, 588, 900));
    previousSessionMock.mockClear();
    nextSessionMock.mockClear();

    // Click left outer margin: should show controls, NOT call previous()
    shell.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 80, clientY: 300 }));
    await settle();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('.reader-top-reveal')).toBeNull();

    // Click right outer margin: should hide controls, NOT call next()
    shell.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 1200, clientY: 300 }));
    await settle();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('.reader-top-reveal')).not.toBeNull();

    // Toggle back to paginated and verify return state is still preserved
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    const modeSelectAgain = [
      ...target.querySelectorAll<HTMLLabelElement>('#reader-appearance label'),
    ]
      .find((label) => label.textContent?.includes('Reading mode'))
      ?.querySelector<HTMLSelectElement>('select');
    modeSelectAgain!.value = 'paginated';
    modeSelectAgain!.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(shell.dataset.flow).toBe('paginated');
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    expect(destroySessionMock).not.toHaveBeenCalled();
    expect(applyAppearanceMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ flow: 'paginated' }),
    );
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();
  });

  it('pins focused cards and active inline editors in virtualized Marks, Notes, and Search across End/PageDown jumps', async () => {
    const bookId = 'book-pinned-panels';
    const keys = readerPreferenceKeys(bookId);
    const manyBookmarks: StoredReaderLocation[] = Array.from({ length: 80 }, (_, index) => ({
      id: `bm-${index}`,
      cfi: `epubcfi(/6/2!/4/2/${index * 2 + 2}:0)`,
      href: 'ch1.xhtml',
      percentage: index / 80,
      label: `Bookmark ${index + 1}`,
      savedAt: `2026-01-01T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
    }));
    const manyAnnotations: StoredAnnotation[] = Array.from({ length: 80 }, (_, index) => ({
      id: `note-${index}`,
      cfi: `epubcfi(/6/2!/4/4/${index * 2 + 2}:0)`,
      href: 'ch1.xhtml',
      percentage: index / 80,
      excerpt: `Passage excerpt number ${index + 1}`,
      note: `Saved note ${index + 1}`,
      createdAt: `2026-01-01T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
      updatedAt: `2026-01-01T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
    }));
    const manySearchResults: ReaderSearchResult[] = Array.from({ length: 80 }, (_, index) => ({
      cfi: `epubcfi(/6/2!/4/6/${index * 2 + 2}:0)`,
      href: 'ch1.xhtml',
      spineIndex: 0,
      excerpt: `Search match passage ${index + 1}`,
      segments: [{ text: `Search match passage ${index + 1}`, match: false }],
    }));

    getPreferencesMock.mockResolvedValue(
      new Map<string, string>([
        [keys.bookmarks, serializeLocations(manyBookmarks)],
        [keys.annotations, serializeAnnotations(manyAnnotations)],
      ]),
    );
    streamSearchMock.mockImplementation(async (_query, options) => {
      const progress: ReaderSearchProgress = {
        results: manySearchResults,
        scannedChapters: 1,
        totalChapters: 1,
        truncated: false,
        limit: 200,
      };
      options?.onProgress?.(progress);
      return progress;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId,
        title: 'Pinned Panels Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    // 1. Marks: focus card 0, press End -> card 0 stays mounted and focused inside #reader-bookmarks
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();
    const marksDialog = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    const marksBody = marksDialog.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(marksBody, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(marksBody, 'scrollHeight', { value: 5200, configurable: true });
    marksBody.scrollTop = 0;

    const firstBookmarkBtn = marksDialog.querySelector<HTMLButtonElement>(
      '[data-bookmark-index="0"] button',
    )!;
    firstBookmarkBtn.focus();
    firstBookmarkBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(marksBody.scrollTop).toBeGreaterThan(4000);
    expect(marksDialog.contains(document.activeElement)).toBe(true);
    expect(marksDialog.querySelector('[data-bookmark-index="0"]')).not.toBeNull();
    // Unpinned middle items remain unmounted
    expect(marksDialog.querySelector('[data-bookmark-index="40"]')).toBeNull();

    // Open inline bookmark editor on card 0 and scroll to bottom -> editor remains mounted
    marksBody.scrollTop = 0;
    marksBody.dispatchEvent(new Event('scroll'));
    await settle();
    const editBmBtn = marksDialog.querySelector<HTMLButtonElement>(
      '[data-bookmark-index="0"] [data-reader-focus="bookmark-rename"]',
    )!;
    editBmBtn.click();
    await settle();
    const bmEditorInput = marksDialog.querySelector<HTMLInputElement>(
      '[data-bookmark-index="0"] input',
    )!;
    bmEditorInput.focus();
    bmEditorInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(marksBody.scrollTop).toBeGreaterThan(0);
    expect(marksDialog.contains(document.activeElement)).toBe(true);
    expect(marksDialog.querySelector('[data-bookmark-index="0"] input')).toBe(bmEditorInput);

    target.querySelector<HTMLButtonElement>('[aria-label="Close bookmarks and history"]')!.click();
    await settle();

    // 2. Notes: focus card 0 and press End -> focus stays inside #reader-annotations
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const notesDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const notesBody = notesDialog.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(notesBody, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(notesBody, 'scrollHeight', { value: 11000, configurable: true });
    notesBody.scrollTop = 0;

    const firstNoteBtn = notesDialog.querySelector<HTMLButtonElement>(
      '[data-annotation-index="0"] button',
    )!;
    firstNoteBtn.focus();
    firstNoteBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(notesBody.scrollTop).toBeGreaterThan(9000);
    expect(notesDialog.contains(document.activeElement)).toBe(true);
    expect(notesDialog.querySelector('[data-annotation-index="0"]')).not.toBeNull();
    expect(notesDialog.querySelector('[data-annotation-index="40"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!.click();
    await settle();

    // 3. Search: focus result 0 and press End -> focus stays inside #reader-search
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    const searchDialog = target.querySelector<HTMLElement>('#reader-search')!;
    const searchInput = searchDialog.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'passage';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchDialog.querySelector<HTMLButtonElement>('[data-search-find-all]')!.click();
    await settle();

    const searchBody = searchDialog.querySelector<HTMLElement>('.dialog-body')!;
    Object.defineProperty(searchBody, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(searchBody, 'scrollHeight', { value: 7600, configurable: true });
    searchBody.scrollTop = 0;

    const firstSearchBtn = searchDialog.querySelector<HTMLButtonElement>(
      '[data-search-result-index="0"] button',
    )!;
    firstSearchBtn.focus();
    firstSearchBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(searchBody.scrollTop).toBeGreaterThan(6000);
    expect(searchDialog.contains(document.activeElement)).toBe(true);
    expect(searchDialog.querySelector('[data-search-result-index="0"]')).not.toBeNull();
    expect(searchDialog.querySelector('[data-search-result-index="40"]')).toBeNull();
  });

  it('supports RTL TOC arrow inversion, logical styles, and PageDown/PageUp scrolling from focused treeitems', async () => {
    readingDirectionMock.mockReturnValue('rtl');
    const rtlToc: TocItem[] = [
      {
        label: 'الفصل الأول',
        href: 'ch1.xhtml',
        children: [{ label: 'القسم الفرعي', href: 'ch1.xhtml#s1', children: [] }],
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        label: `الفصل ${idx + 2}`,
        href: `ch${idx + 2}.xhtml`,
        children: [],
      })),
    ];
    tocMock.mockReturnValue(rtlToc);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'rtl-book.epub',
        bookId: 'book-rtl-toc',
        title: 'RTL Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionHooks.onLocation?.(makeLocation({ direction: 'rtl' }), 'restore');
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settle();

    const tocDialog = target.querySelector<HTMLElement>('#reader-contents')!;
    const tocBody = tocDialog.querySelector<HTMLElement>('.dialog-body')!;
    const tree = tocDialog.querySelector<HTMLElement>('[role="tree"]')!;
    expect(tree.getAttribute('dir')).toBe('rtl');

    const parentItem = tocDialog.querySelector<HTMLButtonElement>('[data-toc-index="0"]')!;
    const childItem = tocDialog.querySelector<HTMLButtonElement>('[data-toc-index="1"]')!;
    expect(parentItem.className).toContain('text-start');

    // In RTL treeview, ArrowLeft enters child and ArrowRight returns to parent
    parentItem.focus();
    parentItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(childItem);

    childItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(parentItem);

    // PageDown / PageUp from focused treeitem scrolls Contents body
    Object.defineProperty(tocBody, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(tocBody, 'scrollHeight', { value: 1200, configurable: true });
    tocBody.scrollTop = 0;

    const pageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    parentItem.dispatchEvent(pageDown);
    expect(pageDown.defaultPrevented).toBe(true);
    expect(tocBody.scrollTop).toBe(210);

    const pageUp = new KeyboardEvent('keydown', {
      key: 'PageUp',
      bubbles: true,
      cancelable: true,
    });
    parentItem.dispatchEvent(pageUp);
    expect(pageUp.defaultPrevented).toBe(true);
    expect(tocBody.scrollTop).toBe(0);
  });

  it('hides reading chrome on search jump, dismisses chrome before search dock on Escape, makes search dock keyboard-scrollable, and keeps the search match on flow switch', async () => {
    const matchCfi = 'epubcfi(/6/4!/4/2/1:5)';
    const stepOutcome: ReaderSearchStepOutcome = {
      match: {
        cfi: matchCfi,
        href: 'ch2.xhtml',
        spineIndex: 1,
        excerpt: 'Found match passage',
        segments: [{ text: 'Found match passage', match: true }],
      },
      wrapped: false,
      chapterMatchIndex: 0,
      chapterMatchCount: 2,
      scannedChapters: 2,
      totalChapters: 2,
    };
    stepSearchMock.mockResolvedValue(stepOutcome);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-search-dock-flow',
        title: 'Search Dock Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Reveal controls and run incremental search jump
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    expect(target.querySelector('header.reader-top')).not.toBeNull();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();

    const searchInput = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    target.querySelector<HTMLFormElement>('#reader-search form')!.requestSubmit();
    await settle();

    // Committing search jump hides header/footer and docks #reader-search-match-bar
    const matchBar = target.querySelector<HTMLElement>('#reader-search-match-bar')!;
    expect(matchBar).not.toBeNull();
    expect(target.querySelector('header.reader-top')).toBeNull();
    expect(target.querySelector('footer.reader-controls-bottom')).toBeNull();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(matchCfi);

    // Search dock exposes keyboard-scrollable overflow while preserving role="region"
    Object.defineProperty(matchBar, 'clientHeight', { value: 96, configurable: true });
    Object.defineProperty(matchBar, 'scrollHeight', { value: 180, configurable: true });
    matchBar.scrollTop = 0;
    window.dispatchEvent(new Event('resize'));
    expect(matchBar.getAttribute('role')).toBe('region');
    await vi.waitFor(() => expect(matchBar.getAttribute('tabindex')).toBe('0'));

    const nextBtn = matchBar.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')!;
    nextBtn.focus();
    const barPageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    nextBtn.dispatchEvent(barPageDown);
    expect(barPageDown.defaultPrevented).toBe(true);
    expect(matchBar.scrollTop).toBeGreaterThan(0);

    // Reveal reading controls over #reader-search-match-bar -> first Escape hides controls, keeping search dock
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    expect(target.querySelector('header.reader-top')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await settle();
    expect(target.querySelector('header.reader-top')).toBeNull();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();

    // Switch flow mode (paginated -> scrolled) while the search dock is active
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    applyAppearanceMock.mockClear();

    const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
    const modeSelect = [...appearancePanel.querySelectorAll<HTMLLabelElement>('label')]
      .find((label) => label.textContent?.includes('Reading mode'))
      ?.querySelector<HTMLSelectElement>('select');
    expect(modeSelect).not.toBeNull();
    modeSelect!.value = 'scrolled';
    modeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(applyAppearanceMock).toHaveBeenCalledWith(expect.objectContaining({ flow: 'scrolled' }));
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    await settle();

    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(matchCfi);
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();

    // Close appearance, dismiss controls, then second Escape dismisses search dock
    target.querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!.click();
    await settle();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await settle();
    expect(target.querySelector('header.reader-top')).toBeNull();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
  });

  it('coalesces continuous scroll progress and history writes on settle while flushing immediately on exit, visibilitychange, appStateChange, and jumps', async () => {
    vi.useFakeTimers();
    const previousIsNative = nativeState.isNative;
    const previousPlatform = nativeState.platform;
    nativeState.isNative = true;
    nativeState.platform = 'android';
    const relocatedCalls: ReaderLocation[] = [];
    const onBack = vi.fn();
    appAddListenerMock.mockClear();
    getPreferencesMock.mockResolvedValueOnce(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:scroll-coalesce',
          bookId: 'book-scroll-coalesce',
          title: 'Scroll Coalesce Book',
          onBack,
          onRelocated: (loc) => relocatedCalls.push(loc),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(50);

      // Rapid scroll ticks update UI chrome live without flooding onRelocated or SQLite history
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:0)', percentage: 0.12, pageIndex: 1 }),
        'page',
      );
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/6/1:0)', percentage: 0.18, pageIndex: 2 }),
        'page',
      );
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/8/1:0)', percentage: 0.25, pageIndex: 3 }),
        'page',
      );
      await tick();

      expect(relocatedCalls).toHaveLength(0);
      // Show controls and confirm live UI chrome reflects the 25% scrolled position before settle
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
        ?.click();
      await tick();
      expect(target.textContent).toContain('25%');

      // Once scrolling settles, progress commits once with the latest position
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(1);
      expect(relocatedCalls[0]?.cfi).toBe('epubcfi(/6/2!/4/8/1:0)');

      // Unsettled scroll flushes immediately on visibilitychange -> hidden
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/10/1:0)', percentage: 0.3, pageIndex: 4 }),
        'page',
      );
      await tick();
      expect(relocatedCalls).toHaveLength(1);
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(relocatedCalls).toHaveLength(2);
      expect(relocatedCalls[1]?.cfi).toBe('epubcfi(/6/2!/4/10/1:0)');
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });

      // Unsettled scroll flushes immediately on appStateChange -> background
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/12/1:0)', percentage: 0.35, pageIndex: 5 }),
        'page',
      );
      await tick();
      expect(relocatedCalls).toHaveLength(2);
      const appStateCall = (appAddListenerMock.mock.calls as unknown[][]).find(
        (call) => call[0] === 'appStateChange',
      );
      const appStateListener = appStateCall?.[1] as
        ((state: { isActive: boolean }) => void) | undefined;
      expect(appStateListener).toBeTypeOf('function');
      appStateListener?.({ isActive: false });
      expect(relocatedCalls).toHaveLength(3);
      expect(relocatedCalls[2]?.cfi).toBe('epubcfi(/6/2!/4/12/1:0)');

      // Unsettled scroll flushes immediately before an explicit jump/link
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/14/1:0)', percentage: 0.4, pageIndex: 6 }),
        'page',
      );
      await tick();
      expect(relocatedCalls).toHaveLength(3);
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          percentage: 0.6,
          spineIndex: 1,
          href: 'ch2.xhtml',
        }),
        'link',
        { cfi: 'epubcfi(/6/2!/4/14/1:0)', href: 'ch1.xhtml' },
      );
      await tick();
      expect(relocatedCalls).toHaveLength(4);
      expect(relocatedCalls[3]?.cfi).toBe('epubcfi(/6/2!/4/14/1:0)');

      // Unsettled scroll flushes immediately on exit (Back button)
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/6!/4/2/1:0)',
          percentage: 0.75,
          spineIndex: 2,
          href: 'ch3.xhtml',
        }),
        'page',
      );
      await tick();
      expect(relocatedCalls).toHaveLength(4);
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')
        ?.click();
      await tick();
      const backBtn = target.querySelector<HTMLButtonElement>(
        '.reader-toolbar-actions button[aria-label="Back to library"]',
      );
      expect(backBtn).not.toBeNull();
      backBtn!.click();
      expect(relocatedCalls).toHaveLength(5);
      expect(relocatedCalls[4]?.cfi).toBe('epubcfi(/6/6!/4/2/1:0)');
    } finally {
      nativeState.isNative = previousIsNative;
      nativeState.platform = previousPlatform;
      vi.useRealTimers();
    }
  });

  it('gates scrolled link excursions by two viewport heights of cumulative scroll or a spine change', async () => {
    vi.useFakeTimers();
    const relocatedCalls: ReaderLocation[] = [];
    getPreferencesMock.mockResolvedValueOnce(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:scroll-excursion',
          bookId: 'book-scroll-excursion',
          title: 'Scroll Excursion Book',
          onBack: vi.fn(),
          onRelocated: (loc) => relocatedCalls.push(loc),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(50);

      let currentScrollTop = 100;
      const activeInstance = sessionInstances[sessionInstances.length - 1]! as unknown as {
        getScrollMetrics?: () => { scrollTop: number; viewportHeight: number };
      };
      activeInstance.getScrollMetrics = () => ({
        scrollTop: currentScrollTop,
        viewportHeight: 500,
      });

      // Initial reading location
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)', percentage: 0.1, spineIndex: 0 }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(1);

      // Tap internal footnote link within same chapter
      currentScrollTop = 1000;
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/20/1:0)', percentage: 0.4, spineIndex: 0 }),
        'link',
        { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'ch1.xhtml' },
      );
      await tick();

      // Minor scroll ticks totaling 900px (<= 2 * 500 = 1000px) keep returnStack intact and withhold progress
      for (const delta of [300, 300, 300]) {
        currentScrollTop += delta;
        sessionHooks.onLocation?.(
          makeLocation({
            cfi: `epubcfi(/6/2!/4/${20 + currentScrollTop}/1:0)`,
            percentage: 0.42,
            spineIndex: 0,
          }),
          'page',
        );
        await vi.advanceTimersByTimeAsync(350);
      }
      expect(relocatedCalls).toHaveLength(1);
      expect(target.querySelector('.reader-link-return')).not.toBeNull();

      // Next scroll tick pushes cumulative displacement to 1100px (> 1000px), committing and clearing returnStack
      currentScrollTop += 200;
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/40/1:0)', percentage: 0.48, spineIndex: 0 }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(2);
      expect(relocatedCalls[1]?.cfi).toBe('epubcfi(/6/2!/4/40/1:0)');
      expect(target.querySelector('.reader-link-return')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes pending scrolled progress when changing flow before the progress debounce fires and restores the last rendered position on reopen', async () => {
    vi.useFakeTimers();
    const relocatedCalls: ReaderLocation[] = [];
    getPreferencesMock.mockResolvedValueOnce(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:scroll-flow-flush',
          bookId: 'book-scroll-flow-flush',
          title: 'Scroll Flow Flush Book',
          onBack: vi.fn(),
          onRelocated: (loc) => relocatedCalls.push(loc),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(50);

      // Emit a scrolled page relocation without letting the 300ms debounce fire
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/4!/4/8/1:0)',
          xpath: '//body/DocFragment[2]/body/p[4]',
          percentage: 0.44,
          href: 'ch2.xhtml',
          spineIndex: 1,
          pageIndex: 3,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(relocatedCalls).toHaveLength(0);

      // Open Appearance and change Reading mode before the 300ms progress debounce fires
      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
      await tick();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      await tick();

      const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
      const modeSelect = [...appearancePanel.querySelectorAll<HTMLLabelElement>('label')]
        .find((label) => label.textContent?.includes('Reading mode'))
        ?.querySelector<HTMLSelectElement>('select');
      expect(modeSelect).not.toBeNull();
      expect(modeSelect?.value).toBe('scrolled');

      modeSelect!.value = 'paginated';
      modeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();

      // Pending scrolled progress must be saved immediately on flow switch (before debounce)
      expect(relocatedCalls).toHaveLength(1);
      const savedBeforeReopen = relocatedCalls[0]!;
      expect(savedBeforeReopen.cfi).toBe('epubcfi(/6/4!/4/8/1:0)');
      expect(savedBeforeReopen.xpath).toBe('//body/DocFragment[2]/body/p[4]');
      expect(savedBeforeReopen.percentage).toBe(0.44);

      // Advancing past the 300ms debounce window must not emit a duplicate save
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(1);

      // Unmount and reopen the reader with the saved progress to verify it restores the last rendered position
      unmount(mounted);
      mounted = null;
      openSessionMock.mockClear();

      getPreferencesMock.mockResolvedValueOnce(
        new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'paginated' })]]),
      );
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:scroll-flow-flush',
          bookId: 'book-scroll-flow-flush',
          title: 'Scroll Flow Flush Book',
          initialCfi: savedBeforeReopen.cfi,
          initialXPath: savedBeforeReopen.xpath,
          initialPercentage: savedBeforeReopen.percentage,
          onBack: vi.fn(),
          onRelocated: (loc) => relocatedCalls.push(loc),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(50);

      const reopenCall = openSessionMock.mock.calls[0]!;
      expect(reopenCall[1]).toBe('epubcfi(/6/4!/4/8/1:0)');
      expect(reopenCall[2]).toBe('//body/DocFragment[2]/body/p[4]');
      expect(reopenCall[3]).toBe(0.44);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gates scrolled jump excursions by two viewport heights, spine change, or fallback turns without committing on unmount', async () => {
    vi.useFakeTimers();
    const relocatedCalls: ReaderLocation[] = [];
    getPreferencesMock.mockResolvedValueOnce(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:scroll-jump-excursion',
          bookId: 'book-scroll-jump-excursion',
          title: 'Scroll Jump Excursion Book',
          onBack: vi.fn(),
          onRelocated: (loc) => relocatedCalls.push(loc),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(50);

      let currentScrollTop = 100;
      let scrollMetricsEnabled = true;
      const activeInstance = sessionInstances[sessionInstances.length - 1]! as unknown as {
        getScrollMetrics?: () => { scrollTop: number; viewportHeight: number } | null;
      };
      activeInstance.getScrollMetrics = () =>
        scrollMetricsEnabled
          ? {
              scrollTop: currentScrollTop,
              viewportHeight: 500,
            }
          : null;

      // Initial reading location
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)', percentage: 0.1, spineIndex: 0 }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(1);

      // 1. Explicit jump keeps Return controls within <= 2 viewport heights (1000px), then commits past threshold
      currentScrollTop = 1000;
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/20/1:0)', percentage: 0.4, spineIndex: 0 }),
        'jump',
      );
      await tick();
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

      for (const delta of [300, 300, 300]) {
        currentScrollTop += delta;
        sessionHooks.onLocation?.(
          makeLocation({
            cfi: `epubcfi(/6/2!/4/${20 + currentScrollTop}/1:0)`,
            percentage: 0.42,
            spineIndex: 0,
          }),
          'page',
        );
        await vi.advanceTimersByTimeAsync(350);
      }
      expect(relocatedCalls).toHaveLength(1);
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

      currentScrollTop += 200;
      sessionHooks.onLocation?.(
        makeLocation({ cfi: 'epubcfi(/6/2!/4/40/1:0)', percentage: 0.48, spineIndex: 0 }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(2);
      expect(relocatedCalls[1]?.cfi).toBe('epubcfi(/6/2!/4/40/1:0)');
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

      // 2. Spine change during a scrolled jump excursion commits immediately
      currentScrollTop = 100;
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          percentage: 0.6,
          href: 'ch2.xhtml',
          spineIndex: 1,
        }),
        'jump',
      );
      await tick();
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

      currentScrollTop = 150;
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/6!/4/2/1:0)',
          percentage: 0.75,
          href: 'ch3.xhtml',
          spineIndex: 2,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(3);
      expect(relocatedCalls[2]?.cfi).toBe('epubcfi(/6/6!/4/2/1:0)');
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

      // 3. When scroll metrics are unavailable, jump excursions fall back to nextTurns > 2
      scrollMetricsEnabled = false;
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/8!/4/2/1:0)',
          percentage: 0.8,
          href: 'ch4.xhtml',
          spineIndex: 3,
          pageIndex: 0,
        }),
        'jump',
      );
      await tick();
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/8!/4/4/1:0)',
          percentage: 0.81,
          href: 'ch4.xhtml',
          spineIndex: 3,
          pageIndex: 1,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/8!/4/6/1:0)',
          percentage: 0.82,
          href: 'ch4.xhtml',
          spineIndex: 3,
          pageIndex: 2,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(3);
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/8!/4/8/1:0)',
          percentage: 0.83,
          href: 'ch4.xhtml',
          spineIndex: 3,
          pageIndex: 3,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(4);
      expect(relocatedCalls[3]?.cfi).toBe('epubcfi(/6/8!/4/8/1:0)');
      expect(target.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

      // 4. Short scroll after a jump stays a browsing excursion, so unmounting keeps the synced position
      scrollMetricsEnabled = true;
      currentScrollTop = 200;
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/10!/4/2/1:0)',
          percentage: 0.9,
          href: 'ch5.xhtml',
          spineIndex: 4,
        }),
        'jump',
      );
      await tick();
      currentScrollTop = 400;
      sessionHooks.onLocation?.(
        makeLocation({
          cfi: 'epubcfi(/6/10!/4/6/1:0)',
          percentage: 0.91,
          href: 'ch5.xhtml',
          spineIndex: 4,
        }),
        'page',
      );
      await vi.advanceTimersByTimeAsync(350);
      expect(relocatedCalls).toHaveLength(4);

      unmount(mounted);
      mounted = null;
      expect(relocatedCalls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores horizontal swipes on top and bottom reveal bars in scrolled mode while suppressing top drag clicks and preserving upward footer swipes', async () => {
    getPreferencesMock.mockResolvedValueOnce(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:scroll-reveal-swipes',
        bookId: 'book-scroll-reveal-swipes',
        title: 'Scroll Reveal Swipes Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const dispatchPointer = (
      element: Element,
      type: string,
      props: { pointerId: number; pointerType: string; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: props.clientX,
        clientY: props.clientY,
      });
      Object.assign(event, { pointerId: props.pointerId, pointerType: props.pointerType });
      element.dispatchEvent(event);
    };

    const dispatchTouch = (
      element: Element,
      type: string,
      touches: Array<{ identifier: number; clientX: number; clientY: number }>,
      changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = touches,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { touches, changedTouches });
      element.dispatchEvent(event);
    };

    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    const bottomReveal = target.querySelector<HTMLElement>('.reader-bottom-reveal')!;
    expect(topReveal).not.toBeNull();
    expect(bottomReveal).not.toBeNull();

    // Horizontal pointer swipe on top reveal does not turn pages and still suppresses trailing click
    dispatchPointer(topReveal, 'pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 240,
      clientY: 20,
    });
    dispatchPointer(topReveal, 'pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 160,
      clientY: 22,
    });
    dispatchPointer(topReveal, 'pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 160,
      clientY: 22,
    });
    topReveal.click();
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('[data-controls]')).toBeNull();

    // Horizontal touch swipe on top reveal does not turn pages and still suppresses trailing click
    dispatchTouch(topReveal, 'touchstart', [{ identifier: 2, clientX: 80, clientY: 20 }]);
    dispatchTouch(topReveal, 'touchmove', [{ identifier: 2, clientX: 160, clientY: 22 }]);
    dispatchTouch(topReveal, 'touchend', [], [{ identifier: 2, clientX: 160, clientY: 22 }]);
    topReveal.click();
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('[data-controls]')).toBeNull();

    // Horizontal pointer swipe on bottom reveal does not turn pages
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 240,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 160,
      clientY: 820,
    });
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();

    // Horizontal touch swipe on bottom reveal does not turn pages
    dispatchTouch(bottomReveal, 'touchstart', [{ identifier: 4, clientX: 80, clientY: 820 }]);
    dispatchTouch(bottomReveal, 'touchend', [], [{ identifier: 4, clientX: 160, clientY: 820 }]);
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();

    // Upward swipe on bottom reveal still shows the footer in scrolled mode
    expect(target.querySelector('footer.reader-bottom')).toBeNull();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 5,
      pointerType: 'touch',
      clientX: 180,
      clientY: 830,
    });
    dispatchPointer(bottomReveal, 'pointermove', {
      pointerId: 5,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 5,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    flushSync();
    expect(target.querySelector('footer.reader-bottom')).not.toBeNull();
  });

  it('controls the non-interactive CSS dimming overlay from the appearance sheet and resets cleanly', async () => {
    vi.useFakeTimers();
    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:dimming-test',
          bookId: 'book-dimming-test',
          title: 'Dimming Test Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));

      expect(target.querySelector('[data-reader-dimming-overlay]')).toBeNull();

      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
      await tick();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      await tick();

      const slider = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Screen dimming"]',
      );
      const resetButton = target.querySelector<HTMLButtonElement>(
        '#reader-appearance button[aria-label="Reset screen dimming"]',
      );
      expect(slider).not.toBeNull();
      expect(resetButton).not.toBeNull();
      expect(slider!.min).toBe('0');
      expect(slider!.max).toBe('75');
      expect(slider!.step).toBe('5');
      expect(slider!.value).toBe('0');
      expect(slider!.getAttribute('aria-valuetext')).toBe('0%');
      expect(resetButton!.disabled).toBe(true);

      // Drag to 40%
      slider!.value = '40';
      slider!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      const overlay = target.querySelector<HTMLElement>(
        '.reader-stage [data-reader-dimming-overlay]',
      );
      expect(overlay).not.toBeNull();
      expect(overlay!.classList.contains('pointer-events-none')).toBe(true);
      expect(overlay!.getAttribute('aria-hidden')).toBe('true');
      expect(overlay!.style.backgroundColor).toBe('rgba(0, 0, 0, 0.4)');
      expect(slider!.getAttribute('aria-valuetext')).toBe('40%');
      expect(resetButton!.disabled).toBe(false);

      // Persist via debounced preference save
      await vi.advanceTimersByTimeAsync(550);
      const savedCalls = setPreferencesMock.mock.calls.filter(([entries]) =>
        entries.has('appearance'),
      );
      expect(savedCalls.length).toBeGreaterThan(0);
      const latestSaved = savedCalls.at(-1)![0].get('appearance')!;
      expect(JSON.parse(latestSaved).dimming).toBe(0.4);

      // Increase to maximum 75%
      slider!.value = '75';
      slider!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(overlay!.style.backgroundColor).toBe('rgba(0, 0, 0, 0.75)');
      expect(slider!.getAttribute('aria-valuetext')).toBe('75%');

      // Reset dimming unmounts overlay completely
      resetButton!.click();
      flushSync();
      expect(target.querySelector('[data-reader-dimming-overlay]')).toBeNull();
      expect(slider!.value).toBe('0');
      expect(slider!.getAttribute('aria-valuetext')).toBe('0%');
      expect(resetButton!.disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dims the reading-details footer and corner chips that sit above the dimming overlay', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ readingShortcuts: true, dimming: 0.4 })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:dimmed-footer',
        bookId: 'book-dimmed-footer',
        title: 'Dimmed Footer',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
    flushSync();

    const footer = await vi.waitFor(() => {
      const element = target.querySelector<HTMLElement>(
        'footer.reader-bottom:not(.reader-controls-bottom)',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    const overlay = target.querySelector<HTMLElement>('[data-reader-dimming-overlay]')!;
    expect(overlay.classList.contains('pointer-events-none')).toBe(true);
    // The footer stacks above the overlay (z-index 30 vs 15), so the shell carries the
    // dimming level for the footer's own brightness filter.
    const shell = footer.closest<HTMLElement>('.reader-shell')!;
    expect(shell.dataset.dimmed).toBe('true');
    expect(shell.style.getPropertyValue('--reader-dimming-brightness')).toBe('0.6');
    // Every branch of the dimmed selector is real chrome in this state (the excursion
    // return pill only renders mid-excursion, so its branch is covered by source here);
    // the controls bottom bar must stay out of the selector (see :not below).
    expect(shell.querySelector('.reader-progress')).not.toBeNull();
    expect(shell.querySelector('.reader-bookmark-corner')).not.toBeNull();
    expect(shell.querySelector('.reader-progress-reveal')).not.toBeNull();
    expect(readerSource).toMatch(
      /\.reader-shell\[data-dimmed='true'\]\s*:is\(\s*footer\.reader-bottom:not\(\.reader-controls-bottom\),\s*\.reader-progress,\s*\.reader-bookmark-corner,\s*\.reader-progress-reveal,\s*\.reader-link-return\s*\)\s*\{\s*filter:\s*brightness\(var\(--reader-dimming-brightness, 1\)\);/,
    );
  });

  it('leaves reading chrome unfiltered when dimming is off', async () => {
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', JSON.stringify({ readingShortcuts: true })]]),
    );
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:undimmed-footer',
        bookId: 'book-undimmed-footer',
        title: 'Undimmed Footer',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.reader-progress-reveal')).not.toBeNull());
    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.dataset.dimmed).toBeUndefined();
    expect(shell.style.getPropertyValue('--reader-dimming-brightness')).toBe('');
    expect(target.querySelector('[data-reader-dimming-overlay]')).toBeNull();
  });

  it('configures tap-zone presets, updates assistive nav and margin taps, and hides the control in scroll mode', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tap-zones-ui',
        bookId: 'book-tap-zones-ui',
        title: 'Tap Zones Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 800));
    vi.spyOn(viewportEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 0, 280, 800));

    // Open Reading appearance dialog
    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();

    const getAppearancePanel = () => target.querySelector<HTMLElement>('#reader-appearance')!;
    const findSelectByLabel = (text: string) =>
      [...getAppearancePanel().querySelectorAll<HTMLLabelElement>('label')]
        .find((label) => label.textContent?.includes(text))
        ?.querySelector<HTMLSelectElement>('select') ?? null;

    const tapZonesSelect = findSelectByLabel('Tap zones');
    expect(tapZonesSelect).not.toBeNull();
    expect(tapZonesSelect?.value).toBe('right-handed');
    const rightHandedPreview = getAppearancePanel().querySelector(
      '[data-tap-zones-preview="right-handed"]',
    );
    expect(rightHandedPreview).not.toBeNull();
    expect(rightHandedPreview?.getAttribute('aria-label')).toBe(
      'Tap zones preview: left for Previous, upper center for Menu, right and bottom center for Next',
    );
    expect(rightHandedPreview?.textContent).toContain('Previous');
    expect(rightHandedPreview?.textContent).toContain('Menu');
    expect(rightHandedPreview?.textContent).toContain('Next');

    // Switch to Left-handed and verify preview, nav buttons, and margin taps
    tapZonesSelect!.value = 'left-handed';
    tapZonesSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const leftHandedPreview = getAppearancePanel().querySelector(
      '[data-tap-zones-preview="left-handed"]',
    );
    expect(leftHandedPreview).not.toBeNull();
    expect(leftHandedPreview?.getAttribute('aria-label')).toBe(
      'Tap zones preview: left and bottom center for Next, upper center for Menu, right for Previous',
    );
    const tapNav = target.querySelector<HTMLElement>('nav.tap-zones')!;
    expect(tapNav.dataset.tapZones).toBe('left-handed');
    let tapButtons = tapNav.querySelectorAll<HTMLButtonElement>('button');
    expect(tapButtons).toHaveLength(3);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Next page');
    expect(tapButtons[0]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowRight ArrowDown PageDown Space',
    );
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Previous page');
    expect(tapButtons[2]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowUp PageUp Shift+Space',
    );

    // Close dialog and test margin clicks in left-handed mode (left margin -> next, right margin -> previous)
    getAppearancePanel()
      .querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!
      .click();
    flushSync();

    shell.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 400, bubbles: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(1));
    shell.dispatchEvent(new MouseEvent('click', { clientX: 380, clientY: 400, bubbles: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(1));

    // Reopen dialog, switch to Top and bottom
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();
    const topBottomSelect = findSelectByLabel('Tap zones')!;
    topBottomSelect.value = 'top-bottom';
    topBottomSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(tapNav.dataset.tapZones).toBe('top-bottom');
    expect(
      getAppearancePanel().querySelector('[data-tap-zones-preview="top-bottom"]'),
    ).not.toBeNull();
    tapButtons = tapNav.querySelectorAll<HTMLButtonElement>('button');
    expect(tapButtons).toHaveLength(3);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Previous page');
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Next page');

    // Switch to Swipe only (disabled): only controls toggle button renders in nav
    topBottomSelect.value = 'disabled';
    topBottomSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(tapNav.dataset.tapZones).toBe('disabled');
    expect(
      getAppearancePanel().querySelector('[data-tap-zones-preview="disabled"]'),
    ).not.toBeNull();
    tapButtons = tapNav.querySelectorAll<HTMLButtonElement>('button');
    expect(tapButtons).toHaveLength(1);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Hide reading controls');

    // Close dialog and confirm margin tap toggles controls instead of turning pages
    getAppearancePanel()
      .querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!
      .click();
    flushSync();
    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    shell.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 400, bubbles: true }));
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(tapNav.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Show reading controls',
    );

    // Reopen controls & appearance, switch to Continuous scroll, and verify Tap zones control & preview are hidden
    tapNav.querySelector('button')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();
    const modeSelect = findSelectByLabel('Reading mode')!;
    modeSelect.value = 'scrolled';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(findSelectByLabel('Tap zones')).toBeNull();
    expect(getAppearancePanel().querySelector('[data-tap-zones-preview]')).toBeNull();
  });

  it('offers a left-right tap-zone layout with full-height columns that follow RTL page progression', async () => {
    type EmitLocation = (
      location: SessionModule.ReaderLocation,
      origin: SessionModule.ReaderLocationOrigin,
    ) => void;
    const listeners: { onLoc?: EmitLocation } = {};
    openSessionMock.mockImplementationOnce(async (_viewport, _cfi, _xpath, _pct, _app, onLoc) => {
      listeners.onLoc = onLoc as EmitLocation;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tap-zones-left-right',
        bookId: 'book-tap-zones-left-right',
        title: 'Left Right Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledTimes(1));
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 800));
    vi.spyOn(viewportEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 0, 280, 800));

    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();

    const getAppearancePanel = () => target.querySelector<HTMLElement>('#reader-appearance')!;
    const tapZonesSelect = [...getAppearancePanel().querySelectorAll<HTMLLabelElement>('label')]
      .find((label) => label.textContent?.includes('Tap zones'))
      ?.querySelector<HTMLSelectElement>('select');
    expect(tapZonesSelect).toBeTruthy();
    const leftRightOption = tapZonesSelect!.querySelector<HTMLOptionElement>(
      'option[value="left-right"]',
    );
    expect(leftRightOption?.textContent?.trim()).toBe('Left and right');
    expect([...tapZonesSelect!.options].map((option) => option.value)).toEqual([
      'right-handed',
      'left-handed',
      'top-bottom',
      'left-right',
      'disabled',
    ]);

    tapZonesSelect!.value = 'left-right';
    tapZonesSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const preview = getAppearancePanel().querySelector<HTMLElement>(
      '[data-tap-zones-preview="left-right"]',
    );
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute('aria-label')).toBe(
      'Tap zones preview: left for Previous, middle for Menu, right for Next',
    );
    expect(
      [...preview!.querySelectorAll('.tap-zones-preview-label')].map((label) =>
        label.textContent?.trim(),
      ),
    ).toEqual(['Previous', 'Menu', 'Next']);

    const tapNav = target.querySelector<HTMLElement>('nav.tap-zones')!;
    expect(tapNav.dataset.tapZones).toBe('left-right');
    let tapButtons = tapNav.querySelectorAll<HTMLButtonElement>('button');
    expect(tapButtons).toHaveLength(3);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Previous page');
    expect(tapButtons[1]?.getAttribute('aria-label')).toBe('Hide reading controls');
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Next page');

    // Margin taps resolve against the full shell width: left column -> previous, right -> next
    getAppearancePanel()
      .querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!
      .click();
    flushSync();
    shell.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 700, bubbles: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(1));
    shell.dispatchEvent(new MouseEvent('click', { clientX: 380, clientY: 700, bubbles: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(1));

    // RTL book: outer columns swap so the left column advances
    listeners.onLoc?.(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'chapter-1.xhtml',
        percentage: 0.4,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 5,
        direction: 'rtl',
        axis: 'horizontal',
      },
      'restore',
    );
    flushSync();
    expect(shell.dataset.direction).toBe('rtl');
    tapButtons = tapNav.querySelectorAll<HTMLButtonElement>('button');
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Next page');
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Previous page');

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')?.click();
    flushSync();
    const rtlPreview = getAppearancePanel()?.querySelector<HTMLElement>(
      '[data-tap-zones-preview="left-right"]',
    );
    expect(rtlPreview?.getAttribute('aria-label')).toBe(
      'Tap zones preview: left for Next, middle for Menu, right for Previous',
    );
    expect(
      [...rtlPreview!.querySelectorAll('.tap-zones-preview-label')].map((label) =>
        label.textContent?.trim(),
      ),
    ).toEqual(['Next', 'Menu', 'Previous']);
  });
});
