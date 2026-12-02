// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  applyAppearanceMock,
  destroySessionMock,
  nextSessionMock,
  previousSessionMock,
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
  clearSelectionMock,
  stepSearchMock,
  streamSearchMock,
  setSearchHighlightMock,
  getHandlers,
  resetHandlers,
} = vi.hoisted(() => {
  const getPreferencesMock = vi.fn(async (_keys: readonly string[]) => new Map<string, string>());
  const setPreferencesMock = vi.fn(async (_entries: ReadonlyMap<string, string>) => {});
  const applyAppearanceMock = vi.fn();
  const nextSessionMock = vi.fn(async () => {});
  const previousSessionMock = vi.fn(async () => {});
  const readingDirectionMock = vi.fn<() => 'ltr' | 'rtl'>(() => 'ltr');
  const displayMock = vi.fn<
    (target?: string, origin?: 'jump' | 'navigation' | 'search') => Promise<void>
  >(() => Promise.resolve());
  const displayCfiMock = vi.fn<
    (cfi: string, origin?: 'jump' | 'navigation' | 'search') => Promise<boolean>
  >(() => Promise.resolve(true));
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
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
  const clearSelectionMock = vi.fn();
  const destroySessionMock = vi.fn();
  const updateHighlightsMock = vi.fn();

  let onLocation: OpenHandlers['onRelocated'] | null = null;
  let onTap: OpenHandlers['onZoneTap'] | null = null;
  let onSelection: OpenHandlers['onSelection'] | null = null;
  let onKeyboardNavigation: OpenHandlers['onKeydown'] | null = null;
  let latestHandlers: OpenHandlers | null = null;
  let toc: TocItem[] = [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];

  const tocMock = vi.fn<() => TocItem[]>(() => toc);
  const sessionConfig = {
    spineHrefs: [] as string[] | null,
    onRelocated: null as OpenHandlers['onRelocated'] | null,
  };
  const defaultOpenHook = async (
    _target: HTMLElement,
    _cfi: string | null,
    _xpath: string | null,
    _percentage: number | null,
    _appearance: unknown,
    locationCb: OpenHandlers['onRelocated'],
    _tapCb: OpenHandlers['onZoneTap'],
    _selectionCb?: OpenHandlers['onSelection'],
    _keyCb?: OpenHandlers['onKeydown'],
    _illustrationCb?: Parameters<SessionModule.ReaderSession['open']>[9],
  ) => {
    void _illustrationCb;
    locationCb(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.25,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 4,
      },
      'restore',
    );
  };

  const defaultDisplayHook = async (
    href?: string,
    origin: 'jump' | 'navigation' | 'search' = 'jump',
  ) => {
    const resolvedHref = href ?? 'ch1.xhtml';
    onLocation?.(
      {
        cfi: `epubcfi(${resolvedHref})`,
        xpath: '//body/DocFragment[1]/body/p[2]',
        href: resolvedHref,
        percentage: 0.5,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 4,
      },
      origin,
    );
  };

  const defaultDisplayCfiHook = async (
    cfi: string,
    origin: 'jump' | 'navigation' | 'search' = 'jump',
  ) => {
    onLocation?.(
      {
        cfi,
        xpath: '//body/DocFragment[1]/body/p[2]',
        href: 'ch1.xhtml',
        percentage: 0.5,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 4,
      },
      origin,
    );
    return true;
  };

  const openSessionMock = vi.fn<SessionModule.ReaderSession['open']>(defaultOpenHook);

  class MockReaderSession {
    constructor(bookUrl: string) {
      state.bookUrls.push(bookUrl);
    }

    open = async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
      const [container, , , , , onRelocated, onZoneTap, selectionCb, keyCb] = args;
      const frame = document.createElement('iframe');
      container.replaceChildren(frame);
      onLocation = onRelocated;
      onTap = onZoneTap;
      onSelection = selectionCb ?? null;
      onKeyboardNavigation = keyCb ?? null;
      latestHandlers = {
        onRelocated,
        onZoneTap,
        onSelection: selectionCb ?? (() => {}),
        onKeydown: keyCb ?? (() => {}),
      };
      state.callbacks = {
        onLocation: onRelocated,
        onTap: onZoneTap,
        onSelection: selectionCb,
        onKeyboardNavigation: keyCb,
      };
      sessionConfig.onRelocated = onRelocated;
      await openSessionMock(...args);
    };
    next = nextSessionMock;
    previous = previousSessionMock;
    readingDirection = readingDirectionMock;
    tableOfContents = () => tocMock();
    get spineHrefs(): (() => string[]) | undefined {
      return sessionConfig.spineHrefs === null ? undefined : () => sessionConfig.spineHrefs ?? [];
    }
    getVisiblePassages = () => visiblePassagesMock();
    clearSelection = clearSelectionMock;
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
    destroy = destroySessionMock;
  }

  const resetHandlersFn = () => {
    latestHandlers = null;
    state.callbacks = null;
    sessionConfig.onRelocated = null;
  };

  const state = {
    callbacks: null as CapturedSessionCallbacks | null,
    bookUrls: [] as string[],
    MockReaderSession,
    openSessionMock,
    getHandlers: () => latestHandlers,
    resetHandlers: resetHandlersFn,
    resetOpenImplementation: () => {
      state.bookUrls = [];
      toc = [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];
      tocMock.mockImplementation(() => toc);
      visiblePassagesMock.mockImplementation(() => []);
      readingDirectionMock.mockReturnValue('ltr');
      sessionConfig.spineHrefs = [];
      openSessionMock.mockImplementation(defaultOpenHook);
      displayMock.mockImplementation(defaultDisplayHook);
      displayCfiMock.mockImplementation(defaultDisplayCfiHook);
      displayServerLocationMock.mockResolvedValue(true);
      displayServerPercentageMock.mockResolvedValue(true);
      searchMock.mockResolvedValue([
        {
          cfi: 'epubcfi(/6/2!/4/2/8:0)',
          excerpt: 'Matching excerpt',
          segments: [{ text: 'Matching excerpt', match: true }],
          href: 'ch1.xhtml',
          spineIndex: 0,
        },
      ]);
      stepSearchMock.mockResolvedValue({
        match: {
          cfi: 'epubcfi(/6/2!/4/2/8:0)',
          excerpt: 'Matching excerpt',
          segments: [{ text: 'Matching excerpt', match: true }],
          href: 'ch1.xhtml',
          spineIndex: 0,
        },
        wrapped: false,
        chapterMatchIndex: 0,
        chapterMatchCount: 1,
        scannedChapters: 1,
        totalChapters: 1,
      });
      streamSearchMock.mockResolvedValue({
        results: [
          {
            cfi: 'epubcfi(/6/2!/4/2/8:0)',
            excerpt: 'Matching excerpt',
            segments: [{ text: 'Matching excerpt', match: true }],
            href: 'ch1.xhtml',
            spineIndex: 0,
          },
        ],
        scannedChapters: 1,
        totalChapters: 1,
        truncated: false,
        limit: 1000,
      });
    },
    emitLocation: (
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) => onLocation?.(location, origin, returnTarget),
    emitTap: (zone: 'previous' | 'center' | 'next') => onTap?.(zone),
    emitSelection: (selection: ReaderSelection | null) => onSelection?.(selection),
    emitIframeKeydown: (event: KeyboardEvent) => onKeyboardNavigation?.(event),
    setToc: (items: TocItem[]) => {
      toc = items;
      tocMock.mockImplementation(() => toc);
    },
  };

  return {
    getPreferencesMock,
    setPreferencesMock,
    openSessionMock,
    applyAppearanceMock,
    destroySessionMock,
    nextSessionMock,
    previousSessionMock,
    readingDirectionMock,
    displayMock,
    displayCfiMock,
    displayServerLocationMock,
    displayServerPercentageMock,
    searchMock,
    tocMock,
    sessionConfig,
    updateHighlightsMock,
    sessionState: state,
    visiblePassagesMock,
    clearSelectionMock,
    stepSearchMock,
    streamSearchMock,
    setSearchHighlightMock,
    getHandlers: () => latestHandlers,
    resetHandlers: resetHandlersFn,
  };
});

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
    ReaderSession: sessionState.MockReaderSession,
  };
});

import Reader from './Reader.svelte';

function makeLocation(overrides?: Partial<ReaderLocation>): ReaderLocation;
function makeLocation(cfi: string, pageIndex?: number): ReaderLocation;
function makeLocation(
  cfiOrOverrides: string | Partial<ReaderLocation> = {},
  pageIndex = 1,
): ReaderLocation {
  if (typeof cfiOrOverrides === 'string') {
    return {
      cfi: cfiOrOverrides,
      xpath: '//body/DocFragment[1]/body/p[2]',
      href: 'ch1.xhtml',
      percentage: 0.4,
      spineIndex: 0,
      pageIndex,
      pageCount: 4,
    };
  }
  return {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '/1/body/p[1]',
    href: 'chapter-1.xhtml',
    percentage: 0.25,
    spineIndex: 0,
    pageIndex: 0,
    pageCount: 2,
    ...cfiOrOverrides,
  };
}

async function flushReader(): Promise<void> {
  await Promise.resolve();
  await tick();
  await Promise.resolve();
  await tick();
}

describe('Reader overlays, focus, keyboard shortcuts, and Back navigation', () => {
  let host: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;
  let backHandler: (() => boolean) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionState.resetOpenImplementation();
    backHandler = null;
    host = document.createElement('div');
    document.body.append(host);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    host.remove();
  });

  async function renderReader(overrides: Record<string, unknown> = {}) {
    const onBack = vi.fn();
    const onRelocated = vi.fn();
    instance = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'blob:book',
        bookId: 'book-1',
        title: 'Test Book',
        onBack,
        onRelocated,
        registerBackHandler: (handler: () => boolean) => {
          backHandler = handler;
          return () => {
            if (backHandler === handler) backHandler = null;
          };
        },
        ...overrides,
      },
    });
    await flushReader();
    return { onBack, onRelocated };
  }

  it('keeps Return to link across page turns without opening chrome and dismisses overlays in Back order', async () => {
    const { onBack } = await renderReader();

    sessionState.emitLocation(makeLocation('footnote-1', 2), 'link', {
      cfi: 'source-cfi',
      href: 'ch1.xhtml',
    });
    await flushReader();

    expect(host.querySelector('[data-controls]')).toBeNull();
    expect(host.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();

    // Turning pages inside a multi-page footnote preserves Return to link.
    sessionState.emitLocation(makeLocation('footnote-2', 3), 'navigation');
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();

    // Activate chrome, a dialog, and a text selection to verify full Back dismissal order.
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await flushReader();
    sessionState.emitSelection({ cfi: 'sel-cfi', text: 'Selected passage' });
    await flushReader();

    expect(host.querySelector('#reader-appearance')).not.toBeNull();

    // 1. Back dismisses the open dialog first without clearing selectedText or linkReturnTarget.
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(host.querySelector('#reader-appearance')).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Selected text"]')).not.toBeNull();
    expect(host.querySelector('[data-controls]')).not.toBeNull();

    // 2. Back dismisses selectedText and collapses active iframe ranges.
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(host.querySelector('[role="group"][aria-label="Selected text"]')).toBeNull();
    expect(clearSelectionMock).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-controls]')).not.toBeNull();

    // 3. Back dismisses reader chrome without falling through into showControls().
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(host.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('.reader-top-reveal'));
    expect(host.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();

    // 4. Back returns to the saved link origin without reopening chrome or exiting the reader.
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(displayCfiMock).toHaveBeenCalledWith('source-cfi');
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();
    expect(host.querySelector('[data-controls]')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();

    // 5. Final Back exits the reader.
    expect(backHandler?.()).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('clears Return to link when jumping to contents, bookmarks, search results, highlights, or synced positions', async () => {
    const onSyncLatest = vi.fn(async () => ({
      xpath: '//body/DocFragment[1]/body/p[4]',
      percentage: 0.85,
      accept: vi.fn(async () => {}),
    }));
    await renderReader({ onSyncLatest });

    const setLinkOrigin = async () => {
      sessionState.emitLocation(makeLocation('footnote-cfi'), 'link', {
        cfi: 'origin-cfi',
        href: 'ch1.xhtml',
      });
      await flushReader();
      expect(host.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();
    };

    // Jump via Contents
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('#reader-contents ul button')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();

    // Jump via Bookmark
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();

    // Jump via Search result
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await flushReader();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'Matching';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    host.querySelector<HTMLButtonElement>('#reader-search [data-search-find-all]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-label="Search results"] button')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();
    // Dismiss search match bar and re-show controls for subsequent checks
    host
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Close search match bar"]',
      )!
      .click();
    await flushReader();
    if (!host.querySelector('[data-controls]')) {
      host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      await flushReader();
    }

    // Jump via Saved highlight
    sessionState.emitSelection({ cfi: 'hl-cfi', text: 'Saved highlight text' });
    await flushReader();
    const highlightBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Selected text"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Highlight')!;
    highlightBtn.click();
    await flushReader();
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('#reader-annotations article > button')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();

    // Jump via Synced position
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await flushReader();
    const goLatest = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.includes('Go to latest position'))!;
    goLatest.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to link origin"]')).toBeNull();
  });

  it('closes only the active panel on Escape without wiping selectedText, then dismisses selectedText and chrome', async () => {
    await renderReader();

    sessionState.emitSelection({ cfi: 'sel-cfi', text: 'Keep selection' });
    await flushReader();

    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    const textButton = host.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-appearance"]',
    )!;
    textButton.focus();
    textButton.click();
    await flushReader();

    // Dispatch Escape from the EPUB iframe listener (non-modal-trapped path)
    const escapePanel = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    sessionState.emitIframeKeydown(escapePanel);
    await flushReader();

    expect(escapePanel.defaultPrevented).toBe(true);
    expect(host.querySelector('#reader-appearance')).toBeNull();
    // closeAnnotations() was NOT called unconditionally, so selectedText stays intact and focus returns to Text
    expect(host.querySelector('[role="group"][aria-label="Selected text"]')).not.toBeNull();
    expect(document.activeElement).toBe(textButton);

    // Pressing Escape on a focused button dismisses selectedText first
    const escapeSelection = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    textButton.dispatchEvent(escapeSelection);
    await flushReader();

    expect(escapeSelection.defaultPrevented).toBe(true);
    expect(host.querySelector('[role="group"][aria-label="Selected text"]')).toBeNull();
    expect(host.querySelector('[data-controls]')).not.toBeNull();

    // Pressing Escape again while focused on a toolbar button dismisses chrome and focuses topRevealButton
    const escapeChrome = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    textButton.dispatchEvent(escapeChrome);
    await flushReader();

    expect(escapeChrome.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('.reader-top-reveal'));
  });

  it('retains focus when unmounting Highlight, Copy text, Return to link, and inline annotation controls', async () => {
    await renderReader();

    // 1. Highlight while controls hidden -> focuses topRevealButton
    sessionState.emitSelection({ cfi: 'cfi-1', text: 'First quote' });
    await flushReader();
    const highlightButton = host.querySelector<HTMLButtonElement>(
      '[role="group"][aria-label="Selected text"] button',
    )!;
    highlightButton.focus();
    highlightButton.click();
    await flushReader();
    expect(document.activeElement).toBe(host.querySelector('.reader-top-reveal'));

    // 2. Copy text while controls visible -> focuses first toolbar control
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    sessionState.emitSelection({ cfi: 'cfi-2', text: 'Copied quote' });
    await flushReader();
    const copyButton = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Selected text"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Copy text')!;
    copyButton.focus();
    copyButton.click();
    await flushReader();
    expect(document.activeElement).toBe(host.querySelector('[aria-label="Back to library"]'));

    // 3. Return to link while controls hidden -> focuses topRevealButton
    backHandler?.(); // hide chrome
    await flushReader();
    sessionState.emitLocation(makeLocation('fn-1'), 'link', {
      cfi: 'back-cfi',
      href: 'ch1.xhtml',
    });
    await flushReader();
    const returnButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="Return to link origin"]',
    )!;
    returnButton.focus();
    returnButton.click();
    await flushReader();
    expect(document.activeElement).toBe(host.querySelector('.reader-top-reveal'));

    // 4. Inside #reader-annotations: Cancel and Save highlight preserve focus inside the dialog
    sessionState.emitSelection({ cfi: 'cfi-3', text: 'Annotated quote' });
    await flushReader();
    const addNoteButton = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Selected text"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Add note')!;
    addNoteButton.click();
    await flushReader();

    const annotationsDialog = host.querySelector<HTMLElement>('#reader-annotations')!;
    const cancelButton = Array.from(
      annotationsDialog.querySelectorAll<HTMLButtonElement>('form button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelButton.focus();
    cancelButton.click();
    await flushReader();

    expect(annotationsDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // Re-trigger selection while dialog is open and submit Save highlight
    sessionState.emitSelection({ cfi: 'cfi-4', text: 'Second saved quote' });
    await flushReader();
    annotationsDialog
      .querySelector<HTMLFormElement>('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await flushReader();

    expect(annotationsDialog.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement)?.getAttribute('aria-label')).toBe(
      'Edit note for Second saved quote',
    );

    // Modal Escape trap still works because focus remained inside #reader-annotations
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await flushReader();
    expect(host.querySelector('#reader-annotations')).toBeNull();
  });

  it('allows arrow and page keys on reader buttons and scopes Space page turns to Next page and prose', async () => {
    await renderReader();

    const prevButton = host.querySelector<HTMLButtonElement>('[aria-label="Previous page"]')!;
    const nextButton = host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
    const revealButton = host.querySelector<HTMLButtonElement>('.reader-top-reveal')!;

    prevButton.focus();
    prevButton.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    expect(nextSessionMock).toHaveBeenCalledTimes(1);

    nextButton.focus();
    nextButton.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }),
    );
    expect(previousSessionMock).toHaveBeenCalledTimes(1);

    // Space on Next page turns to next page and prevents duplicate default click
    const spaceOnNext = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    nextButton.dispatchEvent(spaceOnNext);
    expect(spaceOnNext.defaultPrevented).toBe(true);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);

    // Space on Previous page or other reader buttons is NOT intercepted for next-page turns
    const spaceOnPrev = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    prevButton.dispatchEvent(spaceOnPrev);
    expect(spaceOnPrev.defaultPrevented).toBe(false);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);

    const spaceOnReveal = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    revealButton.dispatchEvent(spaceOnReveal);
    expect(spaceOnReveal.defaultPrevented).toBe(false);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);

    // Shift+Arrow selection keys do not turn pages
    const shiftRight = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    sessionState.emitIframeKeydown(shiftRight);
    expect(shiftRight.defaultPrevented).toBe(false);
    expect(nextSessionMock).toHaveBeenCalledTimes(2);
  });

  it('retains modal focus when saving a visible page passage without an active text selection', async () => {
    visiblePassagesMock.mockReturnValueOnce([
      { cfi: 'epubcfi(/6/2!/4/2/2:0)', text: 'Keyboard-selected visible passage' },
    ]);
    await renderReader();

    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await flushReader();

    const annotationsDialog = host.querySelector<HTMLElement>('#reader-annotations')!;
    expect(
      annotationsDialog.querySelector('select[aria-label="Passage on this page"]'),
    ).not.toBeNull();

    annotationsDialog
      .querySelector<HTMLFormElement>('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await flushReader();

    expect(annotationsDialog.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement)?.getAttribute('aria-label')).toBe(
      'Edit note for Keyboard-selected visible passage',
    );
  });

  it('stacks bottom overlays in one container above reading progress and lifts above footer details', async () => {
    const onSyncLatest = vi.fn(async () => null);
    await renderReader({ onSyncLatest });

    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await flushReader();

    sessionState.emitLocation(makeLocation('fn-stack'), 'link', {
      cfi: 'origin-stack',
      href: 'ch1.xhtml',
    });
    sessionState.emitSelection({ cfi: 'sel-stack', text: 'Stacked selection' });
    await flushReader();

    const container = host.querySelector<HTMLElement>('.reader-bottom-overlays');
    expect(container).not.toBeNull();
    expect(container!.classList.contains('reader-bottom-overlays-lifted')).toBe(false);
    expect(container!.querySelector('[role="status"]')?.textContent).toContain(
      'Reading progress synced.',
    );
    expect(container!.querySelector('[role="group"][aria-label="Selected text"]')).not.toBeNull();
    expect(container!.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();

    // Revealing the footer lifts the bottom overlay container above .reader-bottom
    host.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
    await flushReader();
    expect(host.querySelector('.reader-bottom')).not.toBeNull();
    expect(container!.classList.contains('reader-bottom-overlays-lifted')).toBe(true);

    // Search match bar also mounts inside .reader-bottom-overlays and restores toolbar focus when dismissed with controls visible
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await flushReader();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'Matching';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    host
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await flushReader();

    sessionState.emitLocation(makeLocation('fn-stack-2'), 'link', {
      cfi: 'origin-stack-2',
      href: 'ch1.xhtml',
    });
    sessionState.emitSelection({ cfi: 'sel-stack-2', text: 'Stacked with search' });
    await flushReader();

    const stackedContainer = host.querySelector<HTMLElement>('.reader-bottom-overlays')!;
    expect(stackedContainer.querySelector('#reader-search-match-bar')).not.toBeNull();
    expect(
      stackedContainer.querySelector('[role="group"][aria-label="Selected text"]'),
    ).not.toBeNull();
    expect(stackedContainer.querySelector('[aria-label="Return to link origin"]')).not.toBeNull();

    // Back dismisses selectedText first, then searchMatchBar (keeping controls open and restoring toolbar focus)
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(stackedContainer.querySelector('[role="group"][aria-label="Selected text"]')).toBeNull();
    expect(stackedContainer.querySelector('#reader-search-match-bar')).not.toBeNull();

    host
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Next search match"]',
      )!
      .focus();
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(host.querySelector('#reader-search-match-bar')).toBeNull();
    expect(host.querySelector('[data-controls]')).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector('[aria-label="Back to library"]'));
  });
});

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
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

describe('Reader mount lifecycle and TOC accessibility', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.removeAttribute('style');
    resetHandlers();
    visiblePassagesMock.mockReturnValue([]);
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
    readingDirectionMock.mockReturnValue('ltr');
    displayMock.mockResolvedValue(undefined);
    displayCfiMock.mockResolvedValue(true);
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
    document.documentElement.removeAttribute('style');
    target.remove();
    sessionState.resetOpenImplementation();
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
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
    expect(tree.style.height).toBe(`${chapterCount * expectedStride}px`);

    const activeButton = panel.querySelector<HTMLButtonElement>('[data-toc-index="39"]')!;
    const activeRowWrapper = activeButton.closest('li') as HTMLElement;
    expect(activeRowWrapper.style.height).toBe(`${expectedStride}px`);
    expect(activeRowWrapper.style.top).toBe(`${39 * expectedStride}px`);

    // Live root font change updates stride and scales scrollTop proportionally
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1');
    await settle();

    expect(tree.style.height).toBe(`${chapterCount * 48}px`);
    const updatedActiveWrapper = panel
      .querySelector<HTMLButtonElement>('[data-toc-index="39"]')!
      .closest('li') as HTMLElement;
    expect(updatedActiveWrapper.style.height).toBe('48px');
    expect(updatedActiveWrapper.style.top).toBe(`${39 * 48}px`);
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
    const scrollContainer = panel.querySelector<HTMLElement>('.overflow-auto')!;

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

    // continueTocTabbing advances past the last rendered row of the current window without wrapping
    const renderedButtons = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('[data-toc-index]'),
    );
    const windowTailBtn = renderedButtons.at(-1)!;
    const windowTailIndex = Number(windowTailBtn.dataset.tocIndex);
    expect(windowTailIndex).toBeLessThan(149);
    windowTailBtn.focus();
    const tabAcrossWindow = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    windowTailBtn.dispatchEvent(tabAcrossWindow);
    expect(tabAcrossWindow.defaultPrevented).toBe(true);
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

    // Shift+Tab from Close scrolls to and focuses the final row (149)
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

    const lastBtn = panel.querySelector<HTMLButtonElement>('[data-toc-index="149"]')!;
    expect(document.activeElement).toBe(lastBtn);

    // Forward Tab from the final row wraps back to Close
    const tabFromLast = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastBtn.dispatchEvent(tabFromLast);
    expect(tabFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // External Shift+Tab when blurred to document.body routes to the final virtualized row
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
      panel.querySelector<HTMLButtonElement>('[data-toc-index="149"]'),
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
    expect(rootItem.getAttribute('aria-selected')).toBe('true');
    expect(rootItem.hasAttribute('aria-expanded')).toBe(false);
    expect(rootItem.parentElement?.getAttribute('role')).toBe('none');
    expect(rootItem.closest('li')?.getAttribute('role')).toBe('none');
    expect((rootItem.parentElement as HTMLElement).style.marginLeft).toBe('');

    const deepItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="6"]')!;
    expect(deepItem.getAttribute('aria-level')).toBe('7');
    expect(deepItem.getAttribute('aria-posinset')).toBe('1');
    expect(deepItem.getAttribute('aria-setsize')).toBe('1');
    expect(deepItem.getAttribute('aria-selected')).toBe('false');
    expect((deepItem.parentElement as HTMLElement).style.marginLeft).toBe('min(4rem, 30%)');

    const siblingItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="7"]')!;
    expect(siblingItem.getAttribute('aria-level')).toBe('2');
    expect(siblingItem.getAttribute('aria-posinset')).toBe('2');
    expect(siblingItem.getAttribute('aria-setsize')).toBe('2');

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
    const nestedButtons = Array.from(panel.querySelectorAll('.overflow-auto button')).map((btn) =>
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
      expect(fontSizeInput).not.toBeNull();
      expect(lineHeightInput).not.toBeNull();
      expect(marginInput).not.toBeNull();
      expect(bottomMarginInput).not.toBeNull();
      expect(paragraphSpacingInput).not.toBeNull();

      // 1. 30-step slider burst across all 5 range sliders coalesces into a single rAF applyAppearance call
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
        }
      }
      flushSync();

      // Labels and aria-valuetext update immediately while session.applyAppearance is deferred to one rAF
      expect(fontSizeInput!.getAttribute('aria-valuetext')).toBe('19 pixels');
      expect(lineHeightInput!.getAttribute('aria-valuetext')).toBe('2.0');
      expect(marginInput!.getAttribute('aria-valuetext')).toBe('46 pixels');
      expect(bottomMarginInput!.getAttribute('aria-valuetext')).toBe('24 pixels');
      expect(paragraphSpacingInput!.getAttribute('aria-valuetext')).toBe('0.8 em');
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
      });

      // 2. Subsequent slider input followed immediately by toggling "Respect publisher formatting"
      // cancels the pending slider rAF and flushes both updates synchronously.
      applyAppearanceMock.mockClear();
      fontSizeInput!.value = '24';
      fontSizeInput!.dispatchEvent(new Event('input', { bubbles: true }));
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
        publisherStyles: false,
      });
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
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
      ((location: SessionModule.ReaderLocation, origin: ReaderLocationOrigin) => void) | undefined;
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
      'navigation',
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

    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Without a draft, navigation clears selectedText.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:0)', pageIndex: 1 }),
      'navigation',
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
      'navigation',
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

    // Start editing an existing highlight's note and verify annotationDrafts survives close, margin slider change, and navigation.
    target.querySelector<HTMLButtonElement>('[aria-label="Edit note for Saved quote 1"]')?.click();
    flushSync();
    const noteEditor = target.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    )!;
    noteEditor.value = 'Edited note surviving reflow';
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

    // Simulate viewport resize reflow + page navigation while note edit is in progress.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/8/1:0)', pageIndex: 1 }),
      'restore',
    );
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/4!/4/2/1:0)', href: 'chapter-2.xhtml' }),
      'navigation',
    );
    flushSync();

    // Reopen Notes: in-progress note edit in annotationDrafts is still intact!
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();
    expect(
      target.querySelector<HTMLTextAreaElement>('[data-reader-focus="annotation-editor"]')?.value,
    ).toBe('Edited note surviving reflow');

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

      const backdrop = target.querySelector<HTMLElement>('.reader-panel-backdrop');
      expect(backdrop).not.toBeNull();
      expect(backdrop!.tagName).toBe('DIV');
      expect(backdrop!.getAttribute('role')).toBe('presentation');
      expect(backdrop!.getAttribute('aria-hidden')).toBe('true');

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

    // 1. Highlight while annotationsVisible is false preserves reader fallback focus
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
    expect(document.activeElement).toBe(target.querySelector('.reader-top-reveal'));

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
      'navigation',
    );
    await settle();
    await openContents();

    const activeButtons = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0]!.textContent?.trim()).toBe('Chapter 1');
    expect(document.activeElement).toBe(activeButtons[0]);

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .overflow-auto')!;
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
        'navigation',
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
      'navigation',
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
      'navigation',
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
      'navigation',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settle();

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .overflow-auto')!;
    const activeRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="120"]',
    );
    expect(activeRowBtn).not.toBeNull();
    expect(activeRowBtn!.getAttribute('aria-current')).toBe('location');
    expect(document.activeElement).toBe(activeRowBtn);

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(100 * TOC_ROW_HEIGHT_PX);

    // Pressing Tab from focused row 120 advances to row 121 without snapping scrollTop back to row 0
    const tabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    activeRowBtn!.dispatchEvent(tabEvent);
    const nextRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="121"]',
    );
    expect(nextRowBtn).not.toBeNull();
    nextRowBtn!.focus();
    nextRowBtn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settle();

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
    currentHandlers()?.onRelocated(samePageLocation, 'navigation');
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
        currentHandlers()?.onRelocated(samePageLocation, 'navigation');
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
        currentHandlers()?.onRelocated(samePageLocation, 'navigation');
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

    // 1. Tab at window boundary raced by Escape before tick settles must not move focus away from opener
    const tailRow = getTailRenderedRow();
    tailRow.focus();
    tailRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    target
      .querySelector<HTMLElement>('#reader-contents')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    await settle();

    expect(target.querySelector('#reader-contents')).toBeNull();
    expect(document.activeElement).toBe(contentsBtn);

    // 2. Tab at window boundary raced by panel close + reopen must keep focus on the newly opened active row
    contentsBtn.click();
    await settle();
    const tailRowBeforeReopen = getTailRenderedRow();
    tailRowBeforeReopen.focus();
    tailRowBeforeReopen.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    contentsBtn.click();
    await settle();

    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('#reader-contents [data-toc-index="0"]'),
    );

    // 3. Tab at window boundary raced by a top-level alert must not steal focus from the alertdialog
    const tailRowBeforeAlert = getTailRenderedRow();
    tailRowBeforeAlert.focus();
    tailRowBeforeAlert.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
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

      currentHandlers()?.onRelocated(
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
    nextBtn.click();
    await settle();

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
      'navigation',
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
    displayCfiMock.mockResolvedValueOnce(false);
    const returnBtn = target.querySelector<HTMLButtonElement>(
      '#reader-search-match-bar [aria-label="Return to page before search"]',
    )!;
    returnBtn.click();
    await settle();

    expect(displayCfiMock).toHaveBeenLastCalledWith('epubcfi(/6/2!/4/2/1:0)', 'search');
    expect(displayMock).toHaveBeenLastCalledWith('chapter-1.xhtml', 'search');
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(null);
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();

    // Trigger another search hit to verify Escape and Android Back dismissal
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce(firstStep);
    target
      .querySelector<HTMLInputElement>('#reader-search-query')!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).not.toBeNull();

    // Dismiss via Escape from reading view keyboard handler (first hide controls if visible)
    const hideControlsTap = target.querySelector<HTMLButtonElement>(
      '.tap-zones button[aria-label="Hide reading controls"]',
    );
    hideControlsTap?.click();
    await settle();

    // Clicking All results on the match bar while controls are hidden reveals #reader-search
    target
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Show all search results"]',
      )!
      .click();
    await settle();
    const reopenedDialog = target.querySelector<HTMLElement>('#reader-search');
    expect(reopenedDialog).not.toBeNull();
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

    // Re-open search hit and dismiss via Android Back handler
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    stepSearchMock.mockResolvedValueOnce(firstStep);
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
    expect(backHandler).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-search-match-bar')).toBeNull();
    expect(setSearchHighlightMock).toHaveBeenLastCalledWith(null);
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

    // Valid search result closes #reader-search.
    displayCfiMock.mockResolvedValueOnce(true);
    resultButtons[1]!.click();
    await settle();
    expect(target.querySelector('#reader-search')).toBeNull();

    // 2. Superseded bookmark jump (displayCfi resolving false after TOC jump started) skips saved.href page-1 fallback.
    displayMock.mockClear();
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

    target.querySelector<HTMLButtonElement>('[aria-label="Return to link origin"]')!.click();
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
