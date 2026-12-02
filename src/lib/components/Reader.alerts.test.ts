// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type * as SessionModule from '../reader/session';
import type {
  ReaderIllustration,
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  TocItem,
} from '../reader/session';

const mocks = vi.hoisted(() => {
  type OpenHandlers = {
    onRelocated: (
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) => void;
    onZoneTap: (zone: 'previous' | 'center' | 'next') => void;
    onSelection: (selection: ReaderSelection | null) => void;
    onKeydown: (event: KeyboardEvent) => void;
    onIllustration?: (illustration: ReaderIllustration, opener: HTMLElement | null) => void;
    onOpenAnnotation?: (annotationId: string) => void;
  };

  let latestHandlers: OpenHandlers | null = null;
  const openImpl = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const nextImpl = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const previousImpl = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const displayImpl = vi.fn<(target?: string) => Promise<void>>(() => Promise.resolve());
  const displayCfiImpl = vi.fn<(cfi: string) => Promise<boolean>>(() => Promise.resolve(true));
  const focusJumpTargetImpl = vi.fn<() => boolean>(() => true);
  const updateHighlightsImpl = vi.fn<(annotations: unknown) => void>();
  const searchImpl = vi.fn(() =>
    Promise.resolve(
      [] as Array<{ cfi: string; excerpt: string; href: string; spineIndex: number }>,
    ),
  );
  const displayServerLocationImpl = vi.fn<(xpath: string) => Promise<boolean>>(() =>
    Promise.resolve(true),
  );
  const displayServerPercentageImpl = vi.fn<(pct: number) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: ReadonlyMap<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );

  class MockReaderSession {
    open = vi.fn(
      async (
        _container: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        onRelocated: OpenHandlers['onRelocated'],
        onZoneTap: OpenHandlers['onZoneTap'],
        onSelection: OpenHandlers['onSelection'],
        onKeydown: OpenHandlers['onKeydown'],
        onIllustration?: OpenHandlers['onIllustration'],
        onOpenAnnotation?: OpenHandlers['onOpenAnnotation'],
      ) => {
        latestHandlers = {
          onRelocated,
          onZoneTap,
          onSelection,
          onKeydown,
          ...(onIllustration ? { onIllustration } : {}),
          ...(onOpenAnnotation ? { onOpenAnnotation } : {}),
        };
        await openImpl();
      },
    );
    destroy = vi.fn();
    next = () => nextImpl();
    previous = () => previousImpl();
    display = (target?: string) => displayImpl(target);
    displayCfi = (cfi: string) => displayCfiImpl(cfi);
    focusJumpTarget = () => focusJumpTargetImpl();
    displayServerLocation = (xpath: string) => displayServerLocationImpl(xpath);
    displayServerPercentage = (pct: number) => displayServerPercentageImpl(pct);
    applyAppearance = vi.fn();
    updateHighlights = (annotations: unknown) => updateHighlightsImpl(annotations);
    clearTextSelection = vi.fn();
    getVisiblePassages = vi.fn<() => ReaderSelection[]>(() => []);
    tableOfContents = vi.fn<() => TocItem[]>(() => [
      { label: 'Chapter 1', href: 'ch1.xhtml', children: [] },
    ]);
    search = () => searchImpl();
  }

  return {
    MockReaderSession,
    openImpl,
    nextImpl,
    previousImpl,
    displayImpl,
    displayCfiImpl,
    focusJumpTargetImpl,
    updateHighlightsImpl,
    searchImpl,
    displayServerLocationImpl,
    displayServerPercentageImpl,
    getPreferencesMock,
    setPreferencesMock,
    getHandlers: () => latestHandlers,
    resetHandlers: () => {
      latestHandlers = null;
    },
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: mocks.MockReaderSession,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: mocks.getPreferencesMock,
    setPreferences: mocks.setPreferencesMock,
  };
});

import Reader from './Reader.svelte';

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

function isMarkedInert(element: Element | null): boolean {
  if (!element) return false;
  return element.hasAttribute('inert') || Boolean((element as HTMLElement).inert);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

describe('Reader alert modals and focus containment', () => {
  let target: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.resetHandlers();
    mocks.openImpl.mockReset().mockResolvedValue(undefined);
    mocks.nextImpl.mockReset().mockResolvedValue(undefined);
    mocks.previousImpl.mockReset().mockResolvedValue(undefined);
    mocks.displayImpl.mockReset().mockResolvedValue(undefined);
    mocks.displayCfiImpl.mockReset().mockResolvedValue(true);
    mocks.focusJumpTargetImpl.mockReset().mockReturnValue(true);
    mocks.updateHighlightsImpl.mockReset();
    mocks.searchImpl.mockReset().mockResolvedValue([]);
    mocks.displayServerLocationImpl.mockReset().mockResolvedValue(true);
    mocks.displayServerPercentageImpl.mockReset().mockResolvedValue(undefined);
    mocks.getPreferencesMock.mockReset().mockResolvedValue(new Map());
    mocks.setPreferencesMock.mockReset().mockResolvedValue(undefined);

    document.body.innerHTML = '';
    target = document.createElement('div');
    document.body.append(target);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    });
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    vi.useRealTimers();
  });

  it('mounts a z-40 sync conflict alertdialog after delayed sync, pauses auto-hide, closes subpanels, and restores focus', async () => {
    let resolveSync!: (value: {
      xpath: string | null;
      percentage: number | null;
      accept: () => Promise<void>;
    }) => void;
    const onSyncLatest = vi.fn(
      () =>
        new Promise<{
          xpath: string | null;
          percentage: number | null;
          accept: () => Promise<void>;
        }>((resolve) => {
          resolveSync = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-1',
        title: 'Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.15,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 4,
      },
      'restore',
    );
    await settle();

    const revealBtn = target.querySelector<HTMLButtonElement>(
      '.reader-top-reveal[aria-label="Show reading controls"]',
    );
    expect(revealBtn).not.toBeNull();
    revealBtn!.focus();
    revealBtn!.click();
    await settle();

    // Open Contents subpanel first, then trigger Sync to verify openSyncConfirmation closes subpanels
    const contentsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    );
    contentsBtn!.click();
    await settle();
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    const closeContentsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    );
    closeContentsBtn!.click();
    await settle();

    const syncBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    );
    expect(syncBtn).not.toBeNull();
    syncBtn!.focus();
    syncBtn!.click();
    await settle();

    expect(syncBtn!.disabled).toBe(true);

    // Advance past the 5s chrome auto-hide window while sync is still in flight
    vi.advanceTimersByTime(6_000);
    await settle();
    expect(target.querySelector('.reader-overlay')).not.toBeNull();

    // Also verify that even if controls were hidden before conflict resolution, the z-40 alertdialog still mounts
    resolveSync({
      xpath: '/body/DocFragment[2]/body/p[4]',
      percentage: 0.65,
      accept: vi.fn(() => Promise.resolve()),
    });
    await settle();

    const dialog = target.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.closest('.z-40')).not.toBeNull();
    expect(dialog!.closest('.reader-overlay')).toBeNull();

    expect(isMarkedInert(target.querySelector('.reader-viewport'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.tap-zones'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.reader-progress-reveal'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.reader-overlay'))).toBe(true);

    const stayButton = Array.from(dialog!.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Stay here'),
    );
    expect(document.activeElement).toBe(stayButton);

    stayButton!.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(syncBtn!.disabled).toBe(false);
    expect(document.activeElement).toBe(syncBtn);

    // Auto-hide timer resumes once confirmation closes
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(target.querySelector('.reader-overlay')).toBeNull();
  });

  it('renders sync conflict alertdialog when controls are hidden and falls back to topRevealButton', async () => {
    let resolveSync!: (value: {
      xpath: string | null;
      percentage: number | null;
      accept: () => Promise<void>;
    }) => void;
    const onSyncLatest = vi.fn(
      () =>
        new Promise<{
          xpath: string | null;
          percentage: number | null;
          accept: () => Promise<void>;
        }>((resolve) => {
          resolveSync = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-1',
        title: 'Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    const syncBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    )!;
    syncBtn.focus();
    syncBtn.click();
    await settle();

    // User taps center zone to hide controls before sync resolves
    mocks.getHandlers()?.onZoneTap('center');
    await settle();
    expect(target.querySelector('.reader-overlay')).toBeNull();

    resolveSync({
      xpath: '/body/DocFragment[2]/body/p[2]',
      percentage: 0.5,
      accept: vi.fn(() => Promise.resolve()),
    });
    await settle();

    const dialog = target.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-top-reveal'))).toBe(true);

    dialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal');
    expect(document.activeElement).toBe(topReveal);
  });

  it('focuses Retry download immediately on startupOpenFailed, traps Tab order, preserves diagnostics on turn, and re-focuses on retry failure', async () => {
    mocks.openImpl.mockRejectedValueOnce(new Error('Invalid zip'));
    let rejectRetry!: (reason?: unknown) => void;
    const onRetryDownload = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );
    const onBack = vi.fn();
    let backHandler = null as (() => boolean) | null;

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:corrupt-book',
        bookId: 'book-corrupt',
        title: 'Corrupt Book',
        onBack,
        onRelocated: vi.fn(),
        onRetryDownload,
        registerBackHandler: (handler) => {
          backHandler = handler;
          return () => {
            backHandler = null;
          };
        },
      },
    });
    await settle();

    const dialog = target.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.closest('.z-40')).not.toBeNull();
    expect(dialog!.textContent).toContain(
      'This EPUB could not be opened. The download may be incomplete or corrupted.',
    );

    const buttons = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['Retry download', 'Back']);
    expect(document.activeElement).toBe(buttons[0]);

    expect(isMarkedInert(target.querySelector('.reader-viewport'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.tap-zones'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.reader-top-reveal'))).toBe(true);
    expect(isMarkedInert(target.querySelector('.reader-progress-reveal'))).toBe(true);

    // Tab wraps strictly between Retry download and Back
    buttons[1]!.focus();
    const tabForward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    dialog!.dispatchEvent(tabForward);
    expect(document.activeElement).toBe(buttons[0]);

    const tabBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    dialog!.dispatchEvent(tabBackward);
    expect(document.activeElement).toBe(buttons[1]);

    // Page navigation keys and tap-zone clicks do not overwrite startupOpenFailed diagnostic text
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    target.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click();
    await settle();
    expect(dialog!.textContent).toContain(
      'This EPUB could not be opened. The download may be incomplete or corrupted.',
    );

    // Trigger Retry download; Escape/Back do not exit while retryingReader is true
    buttons[0]!.click();
    await settle();
    expect(buttons[0]!.disabled).toBe(true);

    dialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    backHandler?.();
    expect(onBack).not.toHaveBeenCalled();

    // Retry fails again -> updates error text and restores focus to Retry download
    rejectRetry(new Error('Kavita offline during retry.'));
    await settle();

    expect(dialog!.textContent).toContain('Kavita offline during retry.');
    expect(buttons[0]!.disabled).toBe(false);
    expect(document.activeElement).toBe(buttons[0]);

    // Escape on fatal startup error routes to onBack when not retrying
    dialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('Recovers from runtime errors at 320x256 via Dismiss, Escape, and Back while preserving open bookmarks and restoring opener focus', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 320 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 256,
    });

    const savedBookmarks = JSON.stringify([
      {
        id: 'epubcfi(/6/8!/4/2)|missing.xhtml',
        cfi: 'epubcfi(/6/8!/4/2)',
        href: 'missing.xhtml',
        percentage: 0.8,
        label: 'Missing chapter bookmark',
        savedAt: '2026-11-20T00:00:00.000Z',
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([['readerBookmarks:book-runtime', savedBookmarks]]),
    );

    const onBack = vi.fn();
    let backHandler = null as (() => boolean) | null;
    const onSyncLatest = vi.fn(() =>
      Promise.resolve({
        xpath: '/body/DocFragment[3]/body/p[1]',
        percentage: 0.75,
        accept: () => Promise.reject(new Error('Sync position could not load.')),
      }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-runtime',
        title: 'Reflow Book',
        onBack,
        onRelocated: vi.fn(),
        onSyncLatest,
        registerBackHandler: (handler) => {
          backHandler = handler;
          return () => {
            backHandler = null;
          };
        },
      },
    });
    await settle();

    // Open Marks (#reader-bookmarks) inside .reader-overlay
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const bookmarkBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="bookmark-location"]',
    );
    expect(bookmarkBtn).not.toBeNull();

    mocks.displayCfiImpl.mockRejectedValueOnce(new Error('Missing CFI'));
    bookmarkBtn!.focus();
    bookmarkBtn!.click();
    await settle();

    const errorDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(errorDialog).not.toBeNull();
    expect(errorDialog!.closest('.z-40')).not.toBeNull();
    expect(errorDialog!.className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(errorDialog!.className).toContain('overflow-auto');
    expect(errorDialog!.textContent).toContain(
      'This saved location is no longer available in the current EPUB.',
    );

    // .reader-overlay and #reader-bookmarks stay mounted behind the z-40 alertdialog and become inert
    const overlay = target.querySelector('.reader-overlay');
    expect(overlay).not.toBeNull();
    expect(isMarkedInert(overlay)).toBe(true);
    expect(target.querySelector('#reader-bookmarks')).not.toBeNull();

    const dismissBtn = Array.from(errorDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    );
    expect(dismissBtn).not.toBeUndefined();
    expect(document.activeElement).toBe(dismissBtn);

    // Dismiss clears runtime error, keeps #reader-bookmarks open, and restores focus to the bookmark button
    dismissBtn!.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    expect(target.querySelector('#reader-bookmarks')).not.toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-overlay'))).toBe(false);
    expect(document.activeElement).toBe(bookmarkBtn);

    // Close bookmarks, trigger link jump, and verify Return to link runtime error restores focus on Back
    target.querySelector<HTMLButtonElement>('[aria-label="Close bookmarks and history"]')!.click();
    await settle();

    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '/body/DocFragment[2]/body/p[1]',
        href: 'ch2.xhtml',
        percentage: 0.4,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 2,
      },
      'link',
      { cfi: 'epubcfi(/6/2!/4/2)', href: 'ch1.xhtml' },
    );
    await settle();

    const returnLinkBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Return to the location before this link"]',
    );
    expect(returnLinkBtn).not.toBeNull();
    mocks.displayCfiImpl.mockRejectedValueOnce(new Error('Link target gone'));
    returnLinkBtn!.focus();
    returnLinkBtn!.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'The location before this link is no longer available in the current EPUB.',
    );
    expect(
      target.querySelector('[aria-label="Return to the location before this link"]'),
    ).toBeNull();

    backHandler?.();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    const remountedReturnLinkBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Return to the location before this link"]',
    );
    expect(remountedReturnLinkBtn).not.toBeNull();
    expect(document.activeElement).toBe(remountedReturnLinkBtn);

    // Verify failed confirmSyncLocation skips showControls() when controls were hidden
    const syncBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    )!;
    syncBtn.focus();
    syncBtn.click();

    // Hide controls while sync is in flight before the confirmation dialog opens
    mocks.getHandlers()?.onZoneTap('center');
    await settle();
    expect(target.querySelector('.reader-overlay')).toBeNull();

    // Taps while the confirmation alertdialog is open are ignored
    mocks.getHandlers()?.onZoneTap('center');
    await settle();
    expect(target.querySelector('.reader-overlay')).toBeNull();

    const confirmBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.includes('Go to latest position'))!;
    confirmBtn.click();
    await settle();

    expect(target.querySelector('.reader-overlay')).toBeNull();
    const syncErrorDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(syncErrorDialog?.textContent).toContain('Sync position could not load.');

    syncErrorDialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('.reader-overlay')).toBeNull();
    expect(document.activeElement).toBe(target.querySelector('.reader-top-reveal'));
  });

  it('syncs edited notes to session.updateHighlights, opens annotations on inline note activation, focuses jump targets without restoring toolbar focus, and alerts on stale CFIs', async () => {
    const savedAnnotations = JSON.stringify([
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:14)',
        excerpt: 'Silver compass',
        note: 'Original note',
        createdAt: '2026-11-28T00:00:00.000Z',
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-jumps', savedAnnotations]]),
    );
    mocks.searchImpl.mockResolvedValue([
      {
        cfi: 'epubcfi(/6/2!/4/12,/1:0,/1:14)',
        excerpt: 'Trailing silver compass match',
        href: 'ch1.xhtml',
        spineIndex: 0,
      },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-jumps',
        title: 'Jump Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Activate inline note trigger from ReaderSession -> opens #reader-annotations and focuses annotation-edit button
    mocks.getHandlers()?.onOpenAnnotation?.('ann-1');
    await settle();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(annotationsDialog).not.toBeNull();
    const editNoteBtn = annotationsDialog!.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-edit"][data-reader-focus-id="ann-1"]',
    );
    expect(editNoteBtn).not.toBeNull();
    expect(document.activeElement).toBe(editNoteBtn);

    // Editing the note calls session.updateHighlights with the updated StoredAnnotation array
    editNoteBtn!.click();
    await settle();
    const editor = annotationsDialog!.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"][data-reader-focus-id="ann-1"]',
    );
    expect(editor).not.toBeNull();
    editor!.value = 'Edited note text';
    editor!.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    mocks.updateHighlightsImpl.mockClear();
    editor!
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();

    expect(mocks.updateHighlightsImpl).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'ann-1',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:14)',
        note: 'Edited note text',
      }),
    ]);

    // Stale highlight CFI (displayCfi -> false) keeps #reader-annotations mounted behind z-40 alertdialog
    const highlightJumpBtn = annotationsDialog!.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-1"]',
    )!;
    mocks.displayCfiImpl.mockResolvedValueOnce(false);
    highlightJumpBtn.focus();
    highlightJumpBtn.click();
    await settle();

    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    const annotationAlert = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(annotationAlert?.textContent).toContain(
      'This saved location is no longer available in the current EPUB.',
    );
    expect(mocks.focusJumpTargetImpl).not.toHaveBeenCalled();

    const dismissAlertBtn = Array.from(
      annotationAlert!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Dismiss')!;
    dismissAlertBtn.click();
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();

    // Close via Close button restores opener; reopen from toolbar button so annotationsOpener is the toolbar button
    target.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!.click();
    await settle();
    const notesToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    )!;
    notesToolbarBtn.focus();
    notesToolbarBtn.click();
    await settle();

    // Valid highlight jump closes #reader-annotations, skips toolbar restoreFocus, unmarks inert, and focuses jump target
    const validHighlightJumpBtn = target.querySelector<HTMLButtonElement>(
      '#reader-annotations [data-reader-focus="annotation-jump"][data-reader-focus-id="ann-1"]',
    )!;
    mocks.displayCfiImpl.mockResolvedValueOnce(true);
    validHighlightJumpBtn.click();
    await settle();

    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-viewport'))).toBe(false);
    expect(document.activeElement).not.toBe(notesToolbarBtn);
    expect(mocks.focusJumpTargetImpl).toHaveBeenCalledOnce();

    // Open Search from toolbar button, run search, test stale search CFI alert then valid jump focus
    const searchToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-search"]',
    )!;
    searchToolbarBtn.focus();
    searchToolbarBtn.click();
    await settle();

    const searchInput = target.querySelector<HTMLInputElement>(
      '#reader-search input[type="search"]',
    )!;
    searchInput.value = 'silver compass';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    searchInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();

    const resultBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('#reader-search button'),
    ).find((btn) => btn.textContent?.includes('Trailing silver compass match'))!;
    expect(resultBtn).toBeDefined();

    // Stale search CFI keeps #reader-search open and shows role="alert"
    mocks.focusJumpTargetImpl.mockClear();
    mocks.displayCfiImpl.mockResolvedValueOnce(false);
    resultBtn.click();
    await settle();

    expect(target.querySelector('#reader-search')).not.toBeNull();
    const searchAlert = target.querySelector<HTMLElement>('#reader-search [role="alert"]');
    expect(searchAlert?.textContent).toContain(
      'This search result is no longer available in the current EPUB.',
    );
    expect(mocks.focusJumpTargetImpl).not.toHaveBeenCalled();

    // Valid search jump closes #reader-search, skips toolbar restoreFocus, and calls focusJumpTarget
    mocks.displayCfiImpl.mockResolvedValueOnce(true);
    resultBtn.click();
    await settle();

    expect(target.querySelector('#reader-search')).toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-viewport'))).toBe(false);
    expect(document.activeElement).not.toBe(searchToolbarBtn);
    expect(mocks.focusJumpTargetImpl).toHaveBeenCalledOnce();
  });

  it('closes the full-screen illustration viewer on Escape and Android Back, revokes blob URLs, restores focus, and keeps CFI unchanged', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const onBack = vi.fn();
    const onRelocated = vi.fn();
    let backHandler = null as (() => boolean) | null;

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-illustrations',
        title: 'Illustrated Atlas',
        onBack,
        onRelocated,
        registerBackHandler: (handler) => {
          backHandler = handler;
          return () => {
            backHandler = null;
          };
        },
      },
    });
    await settle();

    const viewport = target.querySelector<HTMLElement>('.reader-viewport')!;
    const epubFrame = document.createElement('iframe');
    epubFrame.tabIndex = 0;
    viewport.appendChild(epubFrame);
    epubFrame.focus();

    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/8)',
        xpath: '/body/DocFragment[1]/body/figure[1]',
        href: 'ch1.xhtml',
        percentage: 0.32,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 5,
      },
      'restore',
    );
    await settle();

    mocks.getHandlers()?.onIllustration?.(
      {
        src: 'blob:svg-diagram-1',
        alt: 'Cross-section diagram',
        caption: 'Figure 1.1: Valve assembly.',
        naturalWidth: 1600,
        naturalHeight: 1200,
        revokeOnClose: true,
      },
      epubFrame,
    );
    await settle();

    const viewer = target.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]');
    expect(viewer).not.toBeNull();
    expect(isMarkedInert(viewport)).toBe(true);
    expect(isMarkedInert(target.querySelector('.tap-zones'))).toBe(true);
    expect(viewer!.contains(document.activeElement)).toBe(true);

    // External Tab from document.body traps focus back into the illustration viewer
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(viewer!.contains(document.activeElement)).toBe(true);

    // Arrow keys inside viewer do not turn book pages
    viewer!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(mocks.nextImpl).not.toHaveBeenCalled();

    // Escape closes viewer, revokes blob URL, restores focus to iframe, and leaves CFI intact
    viewer!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();

    expect(target.querySelector('#reader-image-viewer')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:svg-diagram-1');
    expect(isMarkedInert(viewport)).toBe(false);
    expect(document.activeElement).toBe(epubFrame);
    expect(target.querySelector('.reader-overlay')).toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();
    expect(mocks.displayCfiImpl).not.toHaveBeenCalled();
    expect(target.querySelector('.reader-progress-reveal')?.textContent?.trim()).toBe('32%');

    // Reopen and dismiss via Android Back button
    mocks.getHandlers()?.onIllustration?.(
      {
        src: 'blob:svg-diagram-2',
        alt: 'Electrical schematic',
        caption: '',
        naturalWidth: 1600,
        naturalHeight: 1200,
        revokeOnClose: true,
      },
      epubFrame,
    );
    await settle();
    expect(target.querySelector('#reader-image-viewer')).not.toBeNull();

    expect(backHandler?.()).toBe(true);
    await settle();

    expect(target.querySelector('#reader-image-viewer')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:svg-diagram-2');
    expect(onBack).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(epubFrame);
    expect(target.querySelector('.reader-progress-reveal')?.textContent?.trim()).toBe('32%');

    // If an error alert opens, any late illustration callback keeps the viewer closed and revokes its blob URL
    mocks.nextImpl.mockRejectedValueOnce(new Error('Navigation failed'));
    mocks.getHandlers()?.onZoneTap('next');
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    mocks.getHandlers()?.onIllustration?.(
      {
        src: 'blob:svg-diagram-late',
        alt: 'Late diagram',
        caption: '',
        naturalWidth: 800,
        naturalHeight: 600,
        revokeOnClose: true,
      },
      epubFrame,
    );
    await settle();
    expect(target.querySelector('#reader-image-viewer')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:svg-diagram-late');
    revokeSpy.mockRestore();
  });
});
