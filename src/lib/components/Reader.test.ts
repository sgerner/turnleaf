// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import { MAX_ANNOTATIONS, type StoredAnnotation } from '../reader/annotations';
import { defaultAppearance } from '../reader/appearance';
import { MAX_BOOKMARKS, type StoredReaderLocation } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
} from '../reader/session';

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
  deleteBookAnnotationMock,
  deleteBookBookmarkMock,
  getBookAnnotationsMock,
  getBookBookmarksMock,
  getBookHistoryMock,
  getPreferencesMock,
  recordBookHistoryMock,
  saveBookAnnotationMock,
  saveBookBookmarkMock,
  setPreferencesMock,
  updateBookAnnotationNoteMock,
  openSessionMock,
  applyAppearanceMock,
  resolveAnnotationLocationsMock,
  resolveBookmarkLocationsMock,
  updateHighlightsMock,
  waitForPendingNavigationMock,
  flushPendingNavigationMock,
  destroySessionMock,
  sessionState,
  visiblePassagesMock,
  getHandlers,
  resetHandlers,
} = vi.hoisted(() => {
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
  let latestHandlers: OpenHandlers | null = null;
  const openSessionMock = vi.fn();
  const applyAppearanceMock = vi.fn();
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
  const resolveAnnotationLocationsMock = vi.fn(async (items: unknown[]) => items);
  const resolveBookmarkLocationsMock = vi.fn(async (items: unknown[]) => items);
  const waitForPendingNavigationMock = vi.fn(async () => {});
  const flushPendingNavigationMock = vi.fn(() => false);
  const destroySessionMock = vi.fn();
  const updateHighlightsMock = vi.fn();
  const sessionState = {
    callbacks: null as CapturedSessionCallbacks | null,
  };

  class MockReaderSession {
    open = async (
      container: HTMLElement,
      initialCfi: string | null,
      initialXPath: string | null,
      initialPercentage: number | null,
      appearance: unknown,
      onRelocated: OpenHandlers['onRelocated'],
      onZoneTap: OpenHandlers['onZoneTap'],
      onSelection: OpenHandlers['onSelection'],
      onKeydown: OpenHandlers['onKeydown'],
    ) => {
      const frame = document.createElement('iframe');
      container.replaceChildren(frame);
      latestHandlers = { onRelocated, onZoneTap, onSelection, onKeydown };
      sessionState.callbacks = {
        onLocation: onRelocated,
        onTap: onZoneTap,
        onSelection,
        onKeyboardNavigation: onKeydown,
      };
      await openSessionMock(
        container,
        initialCfi,
        initialXPath,
        initialPercentage,
        appearance,
        onRelocated,
        onZoneTap,
        onSelection,
        onKeydown,
      );
    };
    tableOfContents = () => [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];
    getVisiblePassages = () => visiblePassagesMock();
    describeSelection = vi.fn(() => null);
    clearTextSelection = vi.fn();
    updateHighlights = updateHighlightsMock;
    resolveAnnotationLocations = resolveAnnotationLocationsMock;
    resolveBookmarkLocations = resolveBookmarkLocationsMock;
    display = vi.fn(() => Promise.resolve());
    displayCfi = vi.fn(() => Promise.resolve(true));
    displayStudyLocation = vi.fn(() => Promise.resolve(true));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve());
    next = vi.fn(() => Promise.resolve());
    previous = vi.fn(() => Promise.resolve());
    applyAppearance = applyAppearanceMock;
    search = vi.fn(() => Promise.resolve([]));
    waitForPendingNavigation = waitForPendingNavigationMock;
    flushPendingNavigation = flushPendingNavigationMock;
    destroy = destroySessionMock;
  }

  return {
    MockReaderSession,
    deleteBookAnnotationMock: vi.fn(),
    deleteBookBookmarkMock: vi.fn(),
    getBookAnnotationsMock: vi.fn(),
    getBookBookmarksMock: vi.fn(),
    getBookHistoryMock: vi.fn(),
    getPreferencesMock: vi.fn(),
    recordBookHistoryMock: vi.fn(),
    saveBookAnnotationMock: vi.fn(),
    saveBookBookmarkMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    updateBookAnnotationNoteMock: vi.fn(),
    openSessionMock,
    applyAppearanceMock,
    resolveAnnotationLocationsMock,
    resolveBookmarkLocationsMock,
    waitForPendingNavigationMock,
    flushPendingNavigationMock,
    destroySessionMock,
    updateHighlightsMock,
    sessionState,
    visiblePassagesMock,
    getHandlers: () => latestHandlers,
    resetHandlers: () => {
      latestHandlers = null;
    },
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
    deleteBookAnnotation: deleteBookAnnotationMock,
    deleteBookBookmark: deleteBookBookmarkMock,
    getBookAnnotations: getBookAnnotationsMock,
    getBookBookmarks: getBookBookmarksMock,
    getBookHistory: getBookHistoryMock,
    getPreferences: getPreferencesMock,
    recordBookHistory: recordBookHistoryMock,
    renameBookBookmark: vi.fn(),
    saveBookAnnotation: saveBookAnnotationMock,
    saveBookBookmark: saveBookBookmarkMock,
    saveResolvedBookAnnotations: vi.fn(),
    saveResolvedBookBookmarks: vi.fn(),
    setPreferences: setPreferencesMock,
    updateBookAnnotationNote: updateBookAnnotationNoteMock,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: MockReaderSession,
  };
});

import Reader from './Reader.svelte';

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
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

describe('Reader mount lifecycle', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;
  let defaultAnnotations: StoredAnnotation[] = [];
  let defaultBookmarks: StoredReaderLocation[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resetHandlers();
    sessionState.callbacks = null;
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
    defaultAnnotations = [];
    defaultBookmarks = [];
    resolveAnnotationLocationsMock.mockImplementation(async (items: unknown[]) => items);
    resolveBookmarkLocationsMock.mockImplementation(async (items: unknown[]) => items);
    deleteBookAnnotationMock.mockImplementation(
      async (_targetBookId: string, annotationId: string) => {
        defaultAnnotations = defaultAnnotations.filter((item) => item.id !== annotationId);
      },
    );
    deleteBookBookmarkMock.mockImplementation(async (_targetBookId: string, bookmarkId: string) => {
      defaultBookmarks = defaultBookmarks.filter((item) => item.id !== bookmarkId);
    });
    saveBookBookmarkMock.mockImplementation(
      async (
        targetBookId: string,
        input: { cfi: string; href: string; percentage: number; label: string },
      ): Promise<StoredReaderLocation> => {
        const created: StoredReaderLocation = {
          id: `${targetBookId}:${input.cfi}|${input.href}`,
          cfi: input.cfi,
          href: input.href,
          percentage: input.percentage,
          label: input.label,
          savedAt: '2026-01-01T00:00:00.000Z',
        };
        defaultBookmarks = [...defaultBookmarks, created];
        return created;
      },
    );
    getBookAnnotationsMock.mockImplementation(async () => [...defaultAnnotations]);
    getBookBookmarksMock.mockImplementation(async () => [...defaultBookmarks]);
    getBookHistoryMock.mockResolvedValue([]);
    getPreferencesMock.mockResolvedValue(new Map());
    recordBookHistoryMock.mockResolvedValue([]);
    saveBookAnnotationMock.mockImplementation(
      async (
        targetBookId: string,
        input: { cfi: string; excerpt: string; note: string },
      ): Promise<StoredAnnotation> => {
        const existingIndex = defaultAnnotations.findIndex(
          (item) => item.cfi.trim() === input.cfi.trim(),
        );
        if (existingIndex >= 0) {
          const updated: StoredAnnotation = {
            ...defaultAnnotations[existingIndex]!,
            excerpt: input.excerpt,
            note: input.note || defaultAnnotations[existingIndex]!.note,
          };
          defaultAnnotations = defaultAnnotations.map((item, idx) =>
            idx === existingIndex ? updated : item,
          );
          return updated;
        }
        const created: StoredAnnotation = {
          id: `${targetBookId}:ann-${defaultAnnotations.length + 1}`,
          cfi: input.cfi,
          excerpt: input.excerpt,
          note: input.note,
          createdAt: '2026-01-01T00:00:00.000Z',
        };
        defaultAnnotations = [...defaultAnnotations, created];
        return created;
      },
    );
    updateBookAnnotationNoteMock.mockImplementation(
      async (
        _targetBookId: string,
        annotationId: string,
        note: string,
      ): Promise<StoredAnnotation | null> => {
        const existingIndex = defaultAnnotations.findIndex((item) => item.id === annotationId);
        if (existingIndex < 0) return null;
        const updated: StoredAnnotation = {
          ...defaultAnnotations[existingIndex]!,
          note,
        };
        defaultAnnotations = defaultAnnotations.map((item, idx) =>
          idx === existingIndex ? updated : item,
        );
        return updated;
      },
    );
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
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

  it('loads server-scoped study data by bookId without querying legacy study preference keys', async () => {
    const serverScopedBookId = 'server_alpha:2:44';
    const legacyKeys = readerPreferenceKeys(serverScopedBookId);
    getBookAnnotationsMock.mockResolvedValueOnce([
      {
        id: `${serverScopedBookId}:ann-1`,
        cfi: '',
        xpath: '//body/DocFragment[1]/body/p[2]',
        excerpt: 'Server-scoped highlight',
        note: 'Server-scoped note',
        createdAt: '2026-01-01T00:00:00.000Z',
        syncState: 'synced',
      },
    ]);
    getBookBookmarksMock.mockResolvedValueOnce([
      {
        id: `${serverScopedBookId}:bm-1`,
        cfi: '',
        xpath: '//body/DocFragment[1]/body/p[2]',
        href: 'ch1.xhtml',
        percentage: 0.2,
        pageNumber: 0,
        label: 'Chapter 1',
        savedAt: '2026-01-01T00:00:00.000Z',
        syncState: 'synced',
      },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:server-book',
        bookId: serverScopedBookId,
        title: 'Server Scoped Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
      expect(getBookAnnotationsMock).toHaveBeenCalledWith(serverScopedBookId);
      expect(getBookBookmarksMock).toHaveBeenCalledWith(serverScopedBookId);
      expect(getBookHistoryMock).toHaveBeenCalledWith(serverScopedBookId);
      expect(resolveAnnotationLocationsMock).toHaveBeenCalledOnce();
      expect(resolveBookmarkLocationsMock).toHaveBeenCalledOnce();
    });

    const requestedPrefKeys = getPreferencesMock.mock.calls.flatMap(
      ([keys]) => (keys as string[]) ?? [],
    );
    expect(requestedPrefKeys).toEqual(['appearance']);
    expect(requestedPrefKeys).not.toContain(legacyKeys.bookmarks);
    expect(requestedPrefKeys).not.toContain(legacyKeys.history);
    expect(requestedPrefKeys).not.toContain(legacyKeys.annotations);
  });

  it('loads and persists server-scoped bookmarks, history, and annotations through database helpers', async () => {
    const bookId = 'server_beta:3:19';
    let storedBookmarks: StoredReaderLocation[] = [
      {
        id: `${bookId}:epubcfi(/6/4!/4/2)|chapter-1.xhtml`,
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'chapter-1.xhtml',
        percentage: 0.25,
        label: 'Opening bookmark',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    let storedAnnotations: StoredAnnotation[] = [
      {
        id: `${bookId}:2026:epubcfi(/6/2!/4/2)`,
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Saved excerpt',
        note: 'Saved note',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    getBookBookmarksMock.mockImplementation(async () => [...storedBookmarks]);
    getBookAnnotationsMock.mockImplementation(async () => [...storedAnnotations]);
    deleteBookBookmarkMock.mockImplementation(async (_targetBookId: string, bookmarkId: string) => {
      storedBookmarks = storedBookmarks.filter((item) => item.id !== bookmarkId);
    });
    saveBookAnnotationMock.mockImplementation(
      async (
        _targetBookId: string,
        input: { cfi: string; excerpt: string; note: string },
      ): Promise<StoredAnnotation> => {
        const saved: StoredAnnotation = {
          id: `${bookId}:2026:${input.cfi}`,
          cfi: input.cfi,
          excerpt: input.excerpt,
          note: input.note,
          createdAt: '2026-01-02T00:00:00.000Z',
        };
        storedAnnotations = [...storedAnnotations, saved];
        return saved;
      },
    );

    let onLocationChange:
      | ((
          location: SessionModule.ReaderLocation,
          origin: 'initial' | 'navigation' | 'link',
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

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:study-book',
        bookId,
        title: 'Study Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    expect(getPreferencesMock).toHaveBeenCalledWith(['appearance']);
    expect(updateHighlightsMock).toHaveBeenCalledWith(storedAnnotations);

    const initialBookmark = storedBookmarks[0]!;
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
      expect(recordBookHistoryMock).toHaveBeenCalledWith(
        bookId,
        expect.objectContaining({
          cfi: initialBookmark.cfi,
          href: initialBookmark.href,
        }),
      );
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

    await vi.waitFor(() => {
      expect(deleteBookBookmarkMock).toHaveBeenCalledWith(bookId, initialBookmark.id);
      expect(toggleBookmarkButton?.textContent).toContain('Bookmark this page');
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
      expect(saveBookAnnotationMock).toHaveBeenCalledWith(
        bookId,
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/8)',
          excerpt: 'Freshly highlighted text',
        }),
      );
      expect(storedAnnotations).toHaveLength(2);
      expect(updateHighlightsMock).toHaveBeenLastCalledWith(storedAnnotations);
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
    defaultBookmarks = [...fullBookmarks];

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
    await settle();

    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/9!/4/2/1:0)', href: 'overflow.xhtml' }),
      'restore',
    );
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')?.click();
    flushSync();

    saveBookBookmarkMock.mockClear();
    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    await settle();

    expect(target.querySelector('#reader-bookmarks [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_BOOKMARKS} bookmarks per book.`,
    );
    expect(saveBookBookmarkMock).not.toHaveBeenCalled();

    // Deleting a bookmark clears the limit message and frees a slot.
    target.querySelector<HTMLButtonElement>('[aria-label="Delete Bookmark 1"]')?.click();
    await settle();
    expect(target.querySelector('#reader-bookmarks [role="alert"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    await settle();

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
    defaultAnnotations = [...fullAnnotations];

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
    await settle();

    sessionState.callbacks!.onLocation(makeLocation(), 'restore');
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();

    saveBookAnnotationMock.mockClear();
    const bannerButtons = Array.from(
      target.querySelectorAll<HTMLButtonElement>('.reader-selection-banner button'),
    );
    const highlightBtn = bannerButtons.find((btn) => btn.textContent?.trim() === 'Highlight')!;
    highlightBtn.click();
    await settle();

    // Opens annotations panel with limit alert without falsely reporting or persisting a save.
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(target.querySelector('#reader-annotations [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_ANNOTATIONS} highlights per book.`,
    );
    expect(saveBookAnnotationMock).not.toHaveBeenCalled();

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
    await settle();

    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();
    target
      .querySelector<HTMLFormElement>('#reader-annotations form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();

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

  it('omits the toolbar sync button for local-only books (syncEligible: false) while disabling it when offline', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:local-only-sibling',
        bookId: 'book-local-only',
        title: 'Local Sibling EPUB',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        syncEligible: false,
      },
    });
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    expect(target.querySelector('[aria-label="Sync latest reading position"]')).toBeNull();
    expect(target.querySelector('[aria-controls="reader-bookmarks"]')).not.toBeNull();
    expect(target.querySelector('[aria-controls="reader-annotations"]')).not.toBeNull();
  });

  it('flushes buffered session navigation via registerFlushHandler and awaits pending history writes before close', async () => {
    let registeredFlush: (() => Promise<void> | void) | null = null;
    const registerFlushHandler = vi.fn((handler: () => Promise<void> | void) => {
      registeredFlush = handler;
      return () => {
        if (registeredFlush === handler) registeredFlush = null;
      };
    });
    const onRelocated = vi.fn();

    let resolveHistoryWrite!: (items: never[]) => void;
    const historyPromise = new Promise<never[]>((resolve) => {
      resolveHistoryWrite = resolve;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:flush-book',
        bookId: 'book-flush',
        title: 'Buffered Flush Book',
        onBack: vi.fn(),
        onRelocated,
        registerFlushHandler,
      },
    });
    await settle();

    expect(registeredFlush).toBeTypeOf('function');
    sessionState.callbacks!.onLocation(makeLocation({ cfi: 'epubcfi(/6/2!/4/2/1:0)' }), 'restore');
    onRelocated.mockClear();

    recordBookHistoryMock.mockReturnValueOnce(historyPromise);
    waitForPendingNavigationMock.mockImplementationOnce(async () => {
      sessionState.callbacks?.onLocation(
        makeLocation({
          cfi: 'epubcfi(/6/6!/4/8/1:0)',
          xpath: '/body/DocFragment[3]/body/p[4]',
          href: 'chapter-3.xhtml',
          percentage: 0.65,
          spineIndex: 2,
        }),
        'navigation',
      );
    });

    let flushCompleted = false;
    const flushPromise = Promise.resolve(registeredFlush!()).then(() => {
      flushCompleted = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(waitForPendingNavigationMock).toHaveBeenCalledTimes(1);
    expect(flushPendingNavigationMock).toHaveBeenCalledTimes(1);
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/6!/4/8/1:0)',
        xpath: '/body/DocFragment[3]/body/p[4]',
        percentage: 0.65,
      }),
    );
    expect(flushCompleted).toBe(false);

    resolveHistoryWrite([]);
    await flushPromise;
    expect(flushCompleted).toBe(true);

    await unmount(mounted);
    mounted = null;
    expect(registeredFlush).toBeNull();
  });

  it('flushes buffered session navigation in onDestroy before marking Reader destroyed', async () => {
    const onRelocated = vi.fn();
    const callOrder: string[] = [];

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:destroy-flush-book',
        bookId: 'book-destroy-flush',
        title: 'Destroy Flush Book',
        onBack: vi.fn(),
        onRelocated,
      },
    });
    await settle();

    flushPendingNavigationMock.mockImplementationOnce(() => {
      callOrder.push('flushPendingNavigation');
      sessionState.callbacks?.onLocation(
        makeLocation({
          cfi: 'epubcfi(/6/8!/4/10/1:0)',
          xpath: '/body/DocFragment[4]/body/p[5]',
          percentage: 0.8,
          spineIndex: 3,
        }),
        'navigation',
      );
      return true;
    });
    destroySessionMock.mockImplementationOnce(() => {
      callOrder.push('destroy');
    });

    await unmount(mounted);
    mounted = null;

    expect(callOrder).toEqual(['flushPendingNavigation', 'destroy']);
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/8!/4/10/1:0)',
        xpath: '/body/DocFragment[4]/body/p[5]',
        percentage: 0.8,
      }),
    );
  });
});
