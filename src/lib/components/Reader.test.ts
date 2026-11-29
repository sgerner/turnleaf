// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  nextSessionMock,
  previousSessionMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  nextSessionMock: vi.fn(),
  previousSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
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
      next = nextSessionMock;
      previous = previousSessionMock;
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
    nextSessionMock.mockResolvedValue(undefined);
    previousSessionMock.mockResolvedValue(undefined);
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

  it('swaps tap zones, updates keyboard help and shortcuts, maps RTL and vertical arrow keys, fills progress RTL, and adds no new appearance toggles', async () => {
    type EmitLocation = (
      location: SessionModule.ReaderLocation,
      origin: SessionModule.ReaderLocationOrigin,
    ) => void;
    const listeners: { onLoc?: EmitLocation } = {};

    openSessionMock.mockImplementationOnce(async (_viewport, _cfi, _xpath, _pct, _app, onLoc) => {
      listeners.onLoc = onLoc as EmitLocation;
      (onLoc as EmitLocation)(
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          xpath: '//body/DocFragment[1]/body/p[1]',
          href: 'chapter-1.xhtml',
          percentage: 0.4,
          spineIndex: 0,
          pageIndex: 1,
          pageCount: 5,
          direction: 'rtl',
          axis: 'horizontal',
        },
        'restore',
      );
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:rtl-book',
        bookId: 'book-rtl',
        title: 'Arabic Novel',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.dataset.direction).toBe('rtl');
    expect(shell.dataset.axis).toBe('horizontal');

    const tapButtons = target.querySelectorAll<HTMLButtonElement>('.tap-zones button');
    expect(tapButtons).toHaveLength(3);
    expect(tapButtons[0]?.getAttribute('aria-label')).toBe('Next page');
    expect(tapButtons[0]?.getAttribute('aria-keyshortcuts')).toBe('ArrowLeft PageDown Space');
    expect(tapButtons[2]?.getAttribute('aria-label')).toBe('Previous page');
    expect(tapButtons[2]?.getAttribute('aria-keyshortcuts')).toBe('ArrowRight PageUp');

    const keyboardHelp = target.querySelector('#reader-keyboard-help');
    expect(keyboardHelp?.textContent).toContain('Use Right or Page Up for the previous page.');
    expect(keyboardHelp?.textContent).toContain('Use Left, Page Down, or Space for the next page.');

    const progress = target.querySelector<HTMLElement>('.reader-progress');
    expect(progress?.getAttribute('dir')).toBe('rtl');

    tapButtons[0]?.click();
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(1));
    tapButtons[2]?.click();
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(1));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(2));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(2));

    listeners.onLoc?.(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '//body/DocFragment[2]/body/p[1]',
        href: 'chapter-2.xhtml',
        percentage: 0.6,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 8,
        direction: 'rtl',
        axis: 'vertical',
      },
      'navigation',
    );
    flushSync();

    expect(shell.dataset.axis).toBe('vertical');
    expect(tapButtons[0]?.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowDown PageDown Space',
    );
    expect(tapButtons[2]?.getAttribute('aria-keyshortcuts')).toBe('ArrowRight ArrowUp PageUp');
    expect(keyboardHelp?.textContent).toContain('Use Right, Up, or Page Up for the previous page.');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await vi.waitFor(() => expect(nextSessionMock).toHaveBeenCalledTimes(3));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }));
    await vi.waitFor(() => expect(previousSessionMock).toHaveBeenCalledTimes(3));

    tapButtons[1]?.click();
    flushSync();
    const appearanceButton = target.querySelector<HTMLButtonElement>(
      'button[aria-controls="reader-appearance"]',
    );
    appearanceButton?.click();
    flushSync();

    const appearancePanel = target.querySelector<HTMLElement>('#reader-appearance')!;
    expect(appearancePanel).not.toBeNull();
    expect(appearancePanel.textContent).not.toMatch(/writing[- ]mode|right-to-left|\brtl\b/i);
  });
});
