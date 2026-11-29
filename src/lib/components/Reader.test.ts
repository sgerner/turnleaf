// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  nextSessionMock,
  previousSessionMock,
  readingDirectionMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  nextSessionMock: vi.fn(),
  previousSessionMock: vi.fn(),
  readingDirectionMock: vi.fn<() => 'ltr' | 'rtl'>(() => 'ltr'),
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
      readingDirection = readingDirectionMock;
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
    readingDirectionMock.mockReturnValue('ltr');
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

  it('forwards horizontal swipes on top and bottom reveal strips without opening chrome, preserves upward footer swipes, and guards open panels', async () => {
    let capturedOnTap: ((zone: 'previous' | 'center' | 'next') => void) | undefined;
    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        _onLocation: unknown,
        onTap: (zone: 'previous' | 'center' | 'next') => void,
      ) => {
        capturedOnTap = onTap;
      },
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:swipe-book',
        bookId: 'book-4',
        title: 'Swipe Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const dispatchPointer = (
      element: Element,
      type: string,
      props: { pointerId: number; pointerType: string; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: props.clientX,
        clientY: props.clientY,
      });
      Object.assign(event, { pointerId: props.pointerId, pointerType: props.pointerType });
      element.dispatchEvent(event);
    };

    // Horizontal touch swipe on .reader-top-reveal turns page and suppresses trailing click
    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    expect(topReveal).not.toBeNull();
    dispatchPointer(topReveal, 'pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 240,
      clientY: 20,
    });
    dispatchPointer(topReveal, 'pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    dispatchPointer(topReveal, 'pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    topReveal.click();
    flushSync();

    expect(nextSessionMock).toHaveBeenCalledOnce();
    expect(target.querySelector('[data-controls]')).toBeNull();

    // Horizontal touch swipe on .reader-bottom-reveal turns page, and upward swipe reveals footer
    const bottomReveal = target.querySelector<HTMLElement>('.reader-bottom-reveal')!;
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 140,
      clientY: 818,
    });
    expect(previousSessionMock).toHaveBeenCalledOnce();

    expect(target.querySelector('footer.reader-bottom')).toBeNull();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 180,
      clientY: 830,
    });
    dispatchPointer(bottomReveal, 'pointermove', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    flushSync();
    expect(target.querySelector('footer.reader-bottom')).not.toBeNull();

    //RTL inversion on reveal strip and .tap-zones dir attribute
    readingDirectionMock.mockReturnValue('rtl');
    nextSessionMock.mockClear();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 140,
      clientY: 820,
    });
    expect(nextSessionMock).toHaveBeenCalledOnce();

    // Ordinary click on .reader-top-reveal opens controls; opening a modal panel blocks onTap
    topReveal.click();
    flushSync();
    expect(target.querySelector('[data-controls]')).not.toBeNull();

    const textSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-appearance"]',
    )!;
    textSettingsBtn.click();
    flushSync();
    expect(target.querySelector('#reader-appearance')).not.toBeNull();

    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    capturedOnTap?.('next');
    capturedOnTap?.('previous');
    capturedOnTap?.('center');
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('[data-controls]')).not.toBeNull();
  });
});
