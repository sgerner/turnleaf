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
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  TocItem,
} from '../reader/session';
import { tocRowHeightFor } from '../reader/toc';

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
  tocMock,
  sessionConfig,
  updateHighlightsMock,
  sessionState,
  visiblePassagesMock,
  resetHandlers,
} = vi.hoisted(() => {
  const getPreferencesMock = vi.fn(async (_keys: readonly string[]) => new Map<string, string>());
  const setPreferencesMock = vi.fn(async (_entries: ReadonlyMap<string, string>) => {});
  const applyAppearanceMock = vi.fn();
  const nextSessionMock = vi.fn(async () => {});
  const previousSessionMock = vi.fn(async () => {});
  const readingDirectionMock = vi.fn<() => 'ltr' | 'rtl'>(() => 'ltr');
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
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
  ) => {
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

  const defaultDisplayHook = async (href: string) => {
    onLocation?.(
      {
        cfi: `epubcfi(${href})`,
        xpath: '//body/DocFragment[1]/body/p[2]',
        href,
        percentage: 0.5,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 4,
      },
      'jump',
    );
  };

  const defaultDisplayCfiHook = async (cfi: string) => {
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
      'jump',
    );
    return true;
  };

  const openSessionMock = vi.fn(defaultOpenHook);
  const displayMock = vi.fn(defaultDisplayHook);
  const displayCfiMock = vi.fn(defaultDisplayCfiHook);

  const resetHandlersFn = () => {
    latestHandlers = null;
    state.callbacks = null;
    sessionConfig.onRelocated = null;
  };

  const state = {
    callbacks: null as CapturedSessionCallbacks | null,
    mockSession: {
      open: vi.fn(
        async (
          target: HTMLElement,
          cfi: string | null,
          xpath: string | null,
          percentage: number | null,
          appearance: unknown,
          locationCb: OpenHandlers['onRelocated'],
          tapCb: OpenHandlers['onZoneTap'],
          selectionCb?: OpenHandlers['onSelection'],
          keyCb?: OpenHandlers['onKeydown'],
          illustrationCb?: Parameters<SessionModule.ReaderSession['open']>[9],
        ) => {
          const frame = document.createElement('iframe');
          target.replaceChildren(frame);
          onLocation = locationCb;
          onTap = tapCb;
          onSelection = selectionCb ?? null;
          onKeyboardNavigation = keyCb ?? null;
          latestHandlers = {
            onRelocated: locationCb,
            onZoneTap: tapCb,
            onSelection: selectionCb ?? (() => {}),
            onKeydown: keyCb ?? (() => {}),
          };
          state.callbacks = {
            onLocation: locationCb,
            onTap: tapCb,
            onSelection: selectionCb,
            onKeyboardNavigation: keyCb,
          };
          sessionConfig.onRelocated = locationCb;
          void illustrationCb;
          await openSessionMock(
            target,
            cfi,
            xpath,
            percentage,
            appearance,
            locationCb,
            tapCb,
            selectionCb,
            keyCb,
          );
        },
      ),
      next: nextSessionMock,
      previous: previousSessionMock,
      readingDirection: readingDirectionMock,
      display: displayMock,
      displayCfi: displayCfiMock,
      displayServerLocation: vi.fn(async () => true),
      displayServerPercentage: vi.fn(async () => true),
      tableOfContents: tocMock,
      get spineHrefs(): (() => string[]) | undefined {
        return sessionConfig.spineHrefs === null ? undefined : () => sessionConfig.spineHrefs ?? [];
      },
      updateHighlights: updateHighlightsMock,
      getVisiblePassages: visiblePassagesMock,
      clearSelection: vi.fn(),
      clearTextSelection: vi.fn(),
      search: vi.fn(async () => [
        {
          cfi: 'epubcfi(/6/2!/4/2/8:0)',
          excerpt: 'Matching excerpt',
          href: 'ch1.xhtml',
          spineIndex: 0,
        },
      ]),
      applyAppearance: applyAppearanceMock,
      destroy: destroySessionMock,
    },
    openSessionMock,
    getHandlers: () => latestHandlers,
    resetHandlers: resetHandlersFn,
    resetOpenImplementation: () => {
      toc = [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];
      tocMock.mockImplementation(() => toc);
      visiblePassagesMock.mockImplementation(() => []);
      readingDirectionMock.mockReturnValue('ltr');
      sessionConfig.spineHrefs = [];
      openSessionMock.mockImplementation(defaultOpenHook);
      displayMock.mockImplementation(defaultDisplayHook);
      displayCfiMock.mockImplementation(defaultDisplayCfiHook);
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
    tocMock,
    sessionConfig,
    updateHighlightsMock,
    sessionState: state,
    visiblePassagesMock,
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
    ReaderSession: vi.fn(function () {
      return sessionState.mockSession;
    }),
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
    expect(
      host.querySelector('[aria-label="Return to the location before this link"]'),
    ).not.toBeNull();

    // Turning pages inside a multi-page footnote preserves Return to link.
    sessionState.emitLocation(makeLocation('footnote-2', 3), 'navigation');
    await flushReader();
    expect(
      host.querySelector('[aria-label="Return to the location before this link"]'),
    ).not.toBeNull();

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
    expect(sessionState.mockSession.clearSelection).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-controls]')).not.toBeNull();

    // 3. Back dismisses reader chrome without falling through into showControls().
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(host.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('.reader-top-reveal'));
    expect(
      host.querySelector('[aria-label="Return to the location before this link"]'),
    ).not.toBeNull();

    // 4. Back returns to the saved link origin without reopening chrome or exiting the reader.
    expect(backHandler?.()).toBe(true);
    await flushReader();
    expect(sessionState.mockSession.displayCfi).toHaveBeenCalledWith('source-cfi');
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();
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
      expect(
        host.querySelector('[aria-label="Return to the location before this link"]'),
      ).not.toBeNull();
    };

    // Jump via Contents
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('#reader-contents ul button')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();

    // Jump via Bookmark
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')!.click();
    await flushReader();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();

    // Jump via Search result
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await flushReader();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'Matching';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    host
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await flushReader();
    host.querySelector<HTMLButtonElement>('[aria-label="Search results"] button')!.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();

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
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();

    // Jump via Synced position
    await setLinkOrigin();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await flushReader();
    const goLatest = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.includes('Go to latest position'))!;
    goLatest.click();
    await flushReader();
    expect(host.querySelector('[aria-label="Return to the location before this link"]')).toBeNull();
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
      '[aria-label="Return to the location before this link"]',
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
    expect(sessionState.mockSession.next).toHaveBeenCalledTimes(1);

    nextButton.focus();
    nextButton.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }),
    );
    expect(sessionState.mockSession.previous).toHaveBeenCalledTimes(1);

    // Space on Next page turns to next page and prevents duplicate default click
    const spaceOnNext = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    nextButton.dispatchEvent(spaceOnNext);
    expect(spaceOnNext.defaultPrevented).toBe(true);
    expect(sessionState.mockSession.next).toHaveBeenCalledTimes(2);

    // Space on Previous page or other reader buttons is NOT intercepted for next-page turns
    const spaceOnPrev = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    prevButton.dispatchEvent(spaceOnPrev);
    expect(spaceOnPrev.defaultPrevented).toBe(false);
    expect(sessionState.mockSession.next).toHaveBeenCalledTimes(2);

    const spaceOnReveal = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    revealButton.dispatchEvent(spaceOnReveal);
    expect(spaceOnReveal.defaultPrevented).toBe(false);
    expect(sessionState.mockSession.next).toHaveBeenCalledTimes(2);

    // Shift+Arrow selection keys do not turn pages
    const shiftRight = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    sessionState.emitIframeKeydown(shiftRight);
    expect(shiftRight.defaultPrevented).toBe(false);
    expect(sessionState.mockSession.next).toHaveBeenCalledTimes(2);
  });

  it('retains modal focus when saving a visible page passage without an active text selection', async () => {
    sessionState.mockSession.getVisiblePassages.mockReturnValueOnce([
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
    expect(
      container!.querySelector('[aria-label="Return to the location before this link"]'),
    ).not.toBeNull();

    // Revealing the footer lifts the bottom overlay container above .reader-bottom
    host.querySelector<HTMLButtonElement>('.reader-progress-reveal')!.click();
    await flushReader();
    expect(host.querySelector('.reader-bottom')).not.toBeNull();
    expect(container!.classList.contains('reader-bottom-overlays-lifted')).toBe(true);
  });
});

function currentHandlers() {
  return sessionState.getHandlers();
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
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    nextSessionMock.mockResolvedValue(undefined);
    previousSessionMock.mockResolvedValue(undefined);
    readingDirectionMock.mockReturnValue('ltr');
    displayMock.mockResolvedValue(undefined);
    sessionState.mockSession.displayCfi.mockResolvedValue(true);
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

    expect(document.activeElement).toBe(closeBtn);
    expect(panel.querySelector('[data-toc-index="0"]')).toBeNull();
    expect(panel.querySelector('[data-toc-index="149"]')).toBeNull();

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(3_000);

    // Forward Tab from Close moves to active row 79 without resetting scrollTop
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
    expect(document.activeElement).toBe(reopenedPanel.querySelector('button'));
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
});
