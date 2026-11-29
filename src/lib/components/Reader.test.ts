// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  sessionHooks,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  sessionHooks: {
    onLocation: null as ((...args: unknown[]) => void) | null,
    onSelection: null as ((selection: { cfi: string; text: string } | null) => void) | null,
  },
  updateHighlightsMock: vi.fn(),
}));

vi.mock('../database/database', () => ({
  getPreferences: getPreferencesMock,
  setPreferences: setPreferencesMock,
}));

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
      destroy = destroySessionMock;
    },
  };
});

import Reader from './Reader.svelte';

describe('Reader mount lifecycle', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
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
    getPreferencesMock.mockResolvedValue(new Map());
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
});

async function settle(): Promise<void> {
  flushSync();
  await tick();
  await Promise.resolve();
  flushSync();
  await tick();
}

describe('Reader virtualized Marks and Notes dialogs', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionHooks.onLocation = null;
    sessionHooks.onSelection = null;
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
    Object.defineProperty(notesPanel, 'clientHeight', { configurable: true, value: 400 });
    const notesList = notesPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(notesList, 'offsetTop', { configurable: true, value: 220 });

    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const initialCards = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')];
    expect(initialCards.length).toBeLessThan(12);
    expect(initialCards[0]?.getAttribute('aria-setsize')).toBe('200');
    expect(initialCards[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(initialCards.at(-1)?.getAttribute('aria-posinset')).toBe('200');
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

    // Scrolling past listOffsetTop (220px) into the middle of the list mounts mid-list cards with two spacers
    notesPanel.scrollTop = 220 + 70 * 140;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const midIndices = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')].map(
      (el) => Number(el.dataset.annotationIndex),
    );
    expect(midIndices[0]).toBe(0);
    expect(midIndices.at(-1)).toBe(199);
    expect(midIndices.some((idx) => idx >= 68 && idx <= 73)).toBe(true);
    expect(notesList.querySelectorAll('[data-virtual-spacer="annotations"]').length).toBe(2);

    // Open Marks dialog and verify virtualized bookmark windowing as well
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const marksPanel = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    Object.defineProperty(marksPanel, 'clientHeight', { configurable: true, value: 360 });
    const marksList = marksPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(marksList, 'offsetTop', { configurable: true, value: 180 });

    marksPanel.scrollTop = 180 + 45 * 68;
    marksPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const markCards = [...marksList.querySelectorAll<HTMLElement>('[data-bookmark-index]')];
    expect(markCards.length).toBeLessThan(15);
    expect(markCards[0]?.getAttribute('aria-setsize')).toBe('100');
    expect(markCards[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(markCards.at(-1)?.getAttribute('aria-posinset')).toBe('100');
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
    Object.defineProperty(notesPanel, 'clientHeight', { configurable: true, value: 300 });
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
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
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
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

    // Also test Shift+Tab bridging backward from boundary card 49 when card 48 is unmounted
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();
    // Move focus out first so card 48 is unmounted
    closeBtn.focus();
    notesPanel.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settle();
    expect(notesPanel.querySelector('[data-annotation-index="48"]')).toBeNull();

    const boundary49FirstBtn = notesPanel
      .querySelector<HTMLElement>('[data-annotation-index="49"]')!
      .querySelector<HTMLButtonElement>('button')!;
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => boundary49FirstBtn,
    });
    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    boundary49FirstBtn.dispatchEvent(backwardTab);
    expect(backwardTab.defaultPrevented).toBe(true);
    delete (document as unknown as Record<string, unknown>).activeElement;
    await settle();

    const newlyMountedPrev = notesPanel.querySelector<HTMLElement>('[data-annotation-index="48"]');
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
    expect(notesPanel.scrollTop).toBeGreaterThan(0);

    // Offscreen card #95 with special selector characters is mounted and its textarea has focus
    const editor = notesPanel.querySelector<HTMLTextAreaElement>(
      `[data-reader-focus="annotation-editor"]`,
    );
    expect(editor).not.toBeNull();
    expect(editor?.dataset.readerFocusId).toBe('id-"quote"|95:[test]');
    expect(document.activeElement).toBe(editor);

    // Verify focusReaderTarget never scanned '[data-reader-focus]' via querySelectorAll
    expect(qsaSpy.mock.calls.some(([selector]) => selector === '[data-reader-focus]')).toBe(false);

    // Verify card 0 keeps visible button prefixes first and clips excerpt previews to <= 60 chars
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
});
