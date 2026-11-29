// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';

const {
  nativeState,
  systemBarsSetStyleMock,
  systemBarsHideMock,
  systemBarsShowMock,
  readerChromeSetEnabledMock,
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  applyAppearanceMock,
  destroySessionMock,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  nativeState: { isNative: false },
  systemBarsSetStyleMock: vi.fn(async () => undefined),
  systemBarsHideMock: vi.fn(async () => undefined),
  systemBarsShowMock: vi.fn(async () => undefined),
  readerChromeSetEnabledMock: vi.fn(async () => undefined),
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  applyAppearanceMock: vi.fn(),
  destroySessionMock: vi.fn(),
  updateHighlightsMock: vi.fn(),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => nativeState.isNative,
      getPlatform: () => (nativeState.isNative ? 'android' : 'web'),
    },
    SystemBars: {
      setStyle: systemBarsSetStyleMock,
      hide: systemBarsHideMock,
      show: systemBarsShowMock,
      setAnimation: vi.fn(async () => undefined),
    },
  };
});

vi.mock('../native/reader-chrome', () => ({
  ReaderChrome: {
    setEnabled: readerChromeSetEnabledMock,
  },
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
      applyAppearance = applyAppearanceMock;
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
    nativeState.isNative = false;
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
    getPreferencesMock.mockResolvedValue(new Map());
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
});
