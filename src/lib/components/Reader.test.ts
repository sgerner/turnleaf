// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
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
