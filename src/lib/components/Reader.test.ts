// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
} from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  getVisiblePassagesMock,
  sessionCallbacks,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  getVisiblePassagesMock: vi.fn((): ReaderSelection[] => []),
  sessionCallbacks: {
    onLocation: null as
      | ((
          location: ReaderLocation,
          origin: ReaderLocationOrigin,
          returnTarget?: ReaderLinkReturnTarget,
        ) => void)
      | null,
    onSelection: null as ((selection: ReaderSelection | null) => void) | null,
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
      open = vi.fn(
        async (
          target: HTMLElement,
          cfi: string | null,
          serverXPath: string | null,
          serverPercentage: number | null,
          appearance: unknown,
          onLocation: NonNullable<typeof sessionCallbacks.onLocation>,
          onTap: (zone: 'previous' | 'center' | 'next') => void,
          onSelection?: (selection: ReaderSelection | null) => void,
          onKeyboardNavigation?: (event: KeyboardEvent) => void,
        ) => {
          sessionCallbacks.onLocation = onLocation;
          sessionCallbacks.onSelection = onSelection ?? null;
          return openSessionMock(
            target,
            cfi,
            serverXPath,
            serverPercentage,
            appearance,
            onLocation,
            onTap,
            onSelection,
            onKeyboardNavigation,
          );
        },
      );
      tableOfContents = () => [];
      getVisiblePassages = getVisiblePassagesMock;
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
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
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    getVisiblePassagesMock.mockReset().mockReturnValue([]);
    sessionCallbacks.onLocation = null;
    sessionCallbacks.onSelection = null;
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

  it('skips getVisiblePassages while selectedText hides the passage picker and refreshes on cancel or save', async () => {
    getVisiblePassagesMock.mockReturnValue([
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

    sessionCallbacks.onLocation?.(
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
    sessionCallbacks.onSelection?.({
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
    expect(getVisiblePassagesMock).not.toHaveBeenCalled();

    // Relocating while a selection draft keeps selectedText active also skips getVisiblePassages.
    const noteTextarea = annotationsDialog?.querySelector<HTMLTextAreaElement>('textarea');
    expect(noteTextarea).not.toBeNull();
    noteTextarea!.value = 'Draft note';
    noteTextarea!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    sessionCallbacks.onLocation?.(
      {
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        xpath: '//body/DocFragment[1]/body/p[3]',
        href: 'chapter-1.xhtml',
        percentage: 0.3,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 5,
      },
      'navigation',
    );
    await tick();
    flushSync();
    expect(getVisiblePassagesMock).not.toHaveBeenCalled();

    // Canceling selectedText while Notes remains open refreshes visiblePassages and reveals the passage select.
    const cancelButton = [...(annotationsDialog?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    expect(cancelButton).not.toBeUndefined();
    cancelButton!.click();
    await tick();
    flushSync();

    expect(getVisiblePassagesMock).toHaveBeenCalledTimes(1);
    expect(annotationsDialog?.querySelector('select')?.textContent).toContain(
      'Current page passage',
    );

    // Selecting again, reopening Notes, and saving selectedText while Notes stays open also refreshes passages.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await vi.waitFor(() => {
      expect(target.querySelector('#reader-annotations')).toBeNull();
    });

    sessionCallbacks.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/8/1:0,/1:0,/1:14)',
      text: 'Second excerpt',
    });
    await tick();
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    await tick();
    flushSync();
    expect(getVisiblePassagesMock).toHaveBeenCalledTimes(1);

    const reopenedDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(reopenedDialog?.textContent).toContain('Second excerpt');
    reopenedDialog?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    await tick();
    flushSync();

    expect(getVisiblePassagesMock).toHaveBeenCalledTimes(2);
    expect(reopenedDialog?.querySelector('select')?.textContent).toContain('Current page passage');
  });
});
