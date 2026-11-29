// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  flushPendingLocationMock,
  destroySessionMock,
  appStateListeners,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  flushPendingLocationMock: vi.fn(),
  destroySessionMock: vi.fn(),
  appStateListeners: new Set<(state: { isActive: boolean }) => void>(),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') appStateListeners.add(listener);
      return {
        remove: async () => {
          appStateListeners.delete(listener);
        },
      };
    }),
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
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      flushPendingLocation = flushPendingLocationMock;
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
    appStateListeners.clear();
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

  it('saves and flushes the latest page when inactive appStateChange fires while requestAnimationFrame is paused', async () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    let capturedOnLocation:
      | ((
          location: SessionModule.ReaderLocation,
          origin: SessionModule.ReaderLocationOrigin,
          returnTarget?: SessionModule.ReaderLinkReturnTarget,
        ) => void)
      | null = null;
    let pendingLocation: SessionModule.ReaderLocation | null = {
      cfi: 'epubcfi(/6/4!/4/8/1:0)',
      xpath: '//body/DocFragment[2]/body/p[4]',
      href: 'chapter-2.xhtml',
      percentage: 0.42,
      spineIndex: 1,
      pageIndex: 3,
      pageCount: 10,
    };

    openSessionMock.mockImplementationOnce(async (...args: unknown[]) => {
      capturedOnLocation = args[5] as typeof capturedOnLocation;
    });
    flushPendingLocationMock.mockImplementation(() => {
      if (pendingLocation && capturedOnLocation) {
        const next = pendingLocation;
        pendingLocation = null;
        capturedOnLocation(next, 'link', {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'chapter-1.xhtml',
        });
      }
    });

    const onRelocated = vi.fn<(location: SessionModule.ReaderLocation) => void>();
    let registeredFlush: (() => void) | null = null;

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:paused-raf-book',
          bookId: 'book-pause',
          title: 'Paused Frame Book',
          onBack: vi.fn(),
          onRelocated,
          registerFlushHandler: (handler) => {
            registeredFlush = handler;
            return () => {
              registeredFlush = null;
            };
          },
        },
      });
      flushSync();

      await vi.waitFor(() => {
        expect(appStateListeners.size).toBe(1);
      });
      expect(registeredFlush).toBeTypeOf('function');
      expect(onRelocated).not.toHaveBeenCalled();

      // Triggering inactive appStateChange while RAF is paused harvests and saves the latest page
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }

      expect(flushPendingLocationMock).toHaveBeenCalledOnce();
      expect(onRelocated).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/8/1:0)',
          spineIndex: 1,
          percentage: 0.42,
        }),
      );
      await vi.waitFor(() => {
        expect(setPreferencesMock).toHaveBeenCalledWith(expect.any(Map));
      });

      // Unmounting also flushes any new pending location before setting destroyed=true
      onRelocated.mockClear();
      pendingLocation = {
        cfi: 'epubcfi(/6/4!/4/12/1:0)',
        xpath: '//body/DocFragment[2]/body/p[6]',
        href: 'chapter-2.xhtml',
        percentage: 0.5,
        spineIndex: 1,
        pageIndex: 4,
        pageCount: 10,
      };

      await unmount(mounted);
      mounted = null;

      expect(onRelocated).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/12/1:0)',
          percentage: 0.5,
        }),
      );
      expect(registeredFlush).toBeNull();
    } finally {
      rafSpy.mockRestore();
    }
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
});
