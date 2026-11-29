// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type { StoredAnnotation } from '../reader/annotations';
import type { StoredReaderLocation } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';

const {
  deleteBookBookmarkMock,
  getBookAnnotationsMock,
  getBookBookmarksMock,
  getBookHistoryMock,
  getPreferencesMock,
  recordBookHistoryMock,
  saveBookAnnotationMock,
  setPreferencesMock,
  openSessionMock,
  resolveAnnotationLocationsMock,
  resolveBookmarkLocationsMock,
  updateHighlightsMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  deleteBookBookmarkMock: vi.fn(),
  getBookAnnotationsMock: vi.fn(),
  getBookBookmarksMock: vi.fn(),
  getBookHistoryMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  recordBookHistoryMock: vi.fn(),
  saveBookAnnotationMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  resolveAnnotationLocationsMock: vi.fn(async (items: unknown[]) => items),
  resolveBookmarkLocationsMock: vi.fn(async (items: unknown[]) => items),
  updateHighlightsMock: vi.fn(),
  destroySessionMock: vi.fn(),
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    deleteBookAnnotation: vi.fn(),
    deleteBookBookmark: deleteBookBookmarkMock,
    getBookAnnotations: getBookAnnotationsMock,
    getBookBookmarks: getBookBookmarksMock,
    getBookHistory: getBookHistoryMock,
    getPreferences: getPreferencesMock,
    recordBookHistory: recordBookHistoryMock,
    renameBookBookmark: vi.fn(),
    saveBookAnnotation: saveBookAnnotationMock,
    saveBookBookmark: vi.fn(),
    saveResolvedBookAnnotations: vi.fn(),
    saveResolvedBookBookmarks: vi.fn(),
    setPreferences: setPreferencesMock,
    updateBookAnnotationNote: vi.fn(),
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
      describeSelection = vi.fn(() => null);
      clearTextSelection = vi.fn();
      updateHighlights = updateHighlightsMock;
      resolveAnnotationLocations = resolveAnnotationLocationsMock;
      resolveBookmarkLocations = resolveBookmarkLocationsMock;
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
    deleteBookBookmarkMock.mockResolvedValue(undefined);
    getBookAnnotationsMock.mockResolvedValue([]);
    getBookBookmarksMock.mockResolvedValue([]);
    getBookHistoryMock.mockResolvedValue([]);
    getPreferencesMock.mockResolvedValue(new Map());
    recordBookHistoryMock.mockResolvedValue([]);
    saveBookAnnotationMock.mockResolvedValue(null);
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
});
