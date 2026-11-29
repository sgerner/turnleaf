// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as FilesystemModule from '@capacitor/filesystem';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  writeFileMock,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  writeFileMock: vi.fn(),
  updateHighlightsMock: vi.fn(),
}));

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

import { Capacitor } from '@capacitor/core';
import { Directory, Encoding } from '@capacitor/filesystem';
import { AppPrivateTransfer } from '../native/private-transfer';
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

    it('preserves Directory.Documents Markdown export on iOS', async () => {
      const exportSpy = trackSpy(vi.spyOn(AppPrivateTransfer, 'exportMarkdown'));
      writeFileMock.mockReset().mockResolvedValueOnce({
        uri: 'file:///Documents/notes.md',
      });

      const exportButton = await openNotesPanel('ios');
      exportButton.click();

      await vi.waitFor(() => {
        expect(writeFileMock).toHaveBeenCalledOnce();
      });
      expect(exportSpy).not.toHaveBeenCalled();
      expect(writeFileMock).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: Directory.Documents,
          encoding: Encoding.UTF8,
          data: expect.stringContaining('Highlighted Android passage'),
        }),
      );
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
