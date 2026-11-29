// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  nativeState,
  setReaderChromeMock,
  setVolumeButtonsMock,
  setKeepAwakeMock,
  statusBarHideMock,
  statusBarShowMock,
  addAppListenerMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  nativeState: { isNative: false, platform: 'web' },
  setReaderChromeMock: vi.fn<(_options: { enabled: boolean }) => Promise<void>>(
    async () => undefined,
  ),
  setVolumeButtonsMock: vi.fn<(_options: { enabled: boolean }) => Promise<void>>(
    async () => undefined,
  ),
  setKeepAwakeMock: vi.fn<(_options: { enabled: boolean }) => Promise<void>>(async () => undefined),
  statusBarHideMock: vi.fn(async () => undefined),
  statusBarShowMock: vi.fn(async () => undefined),
  addAppListenerMock: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => nativeState.isNative,
      getPlatform: () => nativeState.platform,
    },
  };
});

vi.mock('@capacitor/status-bar', () => ({
  Animation: { None: 'NONE', Slide: 'SLIDE', Fade: 'FADE' },
  Style: { Dark: 'DARK', Light: 'LIGHT', Default: 'DEFAULT' },
  StatusBar: {
    hide: statusBarHideMock,
    show: statusBarShowMock,
    setStyle: vi.fn(async () => undefined),
    setBackgroundColor: vi.fn(async () => undefined),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: addAppListenerMock,
  },
}));

vi.mock('../native/reader-chrome', () => ({
  ReaderChrome: {
    setEnabled: setReaderChromeMock,
  },
}));

vi.mock('../native/volume-buttons', () => ({
  VolumeButtons: {
    setEnabled: setVolumeButtonsMock,
  },
}));

vi.mock('../native/keep-awake', () => ({
  KeepAwake: {
    setEnabled: setKeepAwakeMock,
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
    nativeState.isNative = false;
    nativeState.platform = 'web';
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

  it('starts openReaderSession concurrently with ReaderChrome.setEnabled and sends zero StatusBar or disabled toggle IPCs on open', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';

    let resolveChromeEnable!: () => void;
    setReaderChromeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveChromeEnable = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:native-book',
        bookId: 'book-native-1',
        title: 'Native Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    // openReaderSession starts while ReaderChrome.setEnabled({ enabled: true }) is still in flight.
    await vi.waitFor(() => {
      expect(setReaderChromeMock).toHaveBeenCalledWith({ enabled: true });
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    expect(statusBarHideMock).not.toHaveBeenCalled();
    expect(statusBarShowMock).not.toHaveBeenCalled();
    expect(setVolumeButtonsMock).not.toHaveBeenCalled();
    expect(setKeepAwakeMock).not.toHaveBeenCalled();

    resolveChromeEnable();
    await unmount(mounted);
    mounted = null;

    await vi.waitFor(() => {
      expect(setReaderChromeMock).toHaveBeenLastCalledWith({ enabled: false });
    });
    expect(statusBarHideMock).not.toHaveBeenCalled();
    expect(statusBarShowMock).not.toHaveBeenCalled();
  });
});
