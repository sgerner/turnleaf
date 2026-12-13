// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAGE_ENTER_MS,
  PAGE_ENTER_OFFSET_RATIO,
  PAGE_EXIT_MAX_MS,
  PageTurnAnimator,
  PAGE_SLIDE_MS,
  pageExitDuration,
  pageExitSign,
  pageSlideDuration,
} from './page-turn-animation';

type AnimateCall = { keyframes: Keyframe[]; options: KeyframeAnimationOptions };

function stubAnimate(element: HTMLElement): AnimateCall[] {
  const calls: AnimateCall[] = [];
  element.animate = vi.fn((keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
    calls.push({ keyframes, options });
    return {
      finished: Promise.resolve(),
      cancel: vi.fn(),
      commitStyles: vi.fn(),
    } as unknown as Animation;
  }) as unknown as HTMLElement['animate'];
  return calls;
}

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
}

describe('page turn animation', () => {
  let frames: FrameRequestCallback[];

  beforeEach(() => {
    frames = [];
    stubReducedMotion(false);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    delete document.documentElement.dataset.theme;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  it('maps turns to exit directions for left-to-right and right-to-left books', () => {
    expect(pageExitSign('next', 'ltr')).toBe(-1);
    expect(pageExitSign('previous', 'ltr')).toBe(1);
    expect(pageExitSign('next', 'rtl')).toBe(1);
    expect(pageExitSign('previous', 'rtl')).toBe(-1);
  });

  it('scales the exit duration by the distance the dragged page still has to travel', () => {
    expect(pageExitDuration(0, -1, 400)).toBe(PAGE_EXIT_MAX_MS);
    expect(pageExitDuration(-200, -1, 400)).toBe(PAGE_EXIT_MAX_MS / 2);
    expect(pageExitDuration(-500, -1, 400)).toBe(0);
    expect(pageExitDuration(100, 1, 0)).toBe(0);
  });

  it('coalesces drag updates into one transform write per animation frame', () => {
    const element = document.createElement('div');
    stubAnimate(element);
    const animator = new PageTurnAnimator(element);

    animator.drag(-10);
    animator.drag(-25);
    animator.drag(-40);
    expect(frames).toHaveLength(1);
    expect(element.style.transform).toBe('');

    frames[0]!(0);
    expect(element.style.transform).toBe('translate3d(-40px, 0px, 0px)');
    expect(element.style.willChange).toBe('transform');
    expect(animator.isDisplaced).toBe(true);
  });

  it('slides the dragged page out, then slides the new page in from the opposite side', async () => {
    const element = document.createElement('div');
    const calls = stubAnimate(element);
    const animator = new PageTurnAnimator(element);
    animator.drag(-100);
    frames[0]!(0);

    await animator.exit(-1, 400);
    expect(calls[0]?.keyframes).toEqual([
      { transform: 'translate3d(-100px, 0, 0)' },
      { transform: 'translate3d(-400px, 0, 0)' },
    ]);
    expect(element.style.transform).toBe('translate3d(-400px, 0px, 0px)');

    await animator.enter(-1, 400);
    expect(calls[1]?.keyframes).toEqual([
      { transform: `translate3d(${400 * PAGE_ENTER_OFFSET_RATIO}px, 0, 0)` },
      { transform: 'translate3d(0px, 0, 0)' },
    ]);
    expect(calls[1]?.options.duration).toBe(PAGE_ENTER_MS);
    expect(element.style.transform).toBe('');
    expect(element.style.willChange).toBe('');
    expect(animator.isDisplaced).toBe(false);
  });

  it('places a scrolled page at its old position in the same frame and slides it to rest', async () => {
    const element = document.createElement('div');
    const calls = stubAnimate(element);
    const animator = new PageTurnAnimator(element);
    const settled = animator.slideFrom(280, 400);
    expect(element.style.transform).toBe('translate3d(280px, 0px, 0px)');
    expect(calls[0]?.keyframes).toEqual([
      { transform: 'translate3d(280px, 0, 0)' },
      { transform: 'translate3d(0px, 0, 0)' },
    ]);
    expect(calls[0]?.options.duration).toBe(pageSlideDuration(280, 400));
    await settled;
    expect(element.style.transform).toBe('');
    expect(pageSlideDuration(400, 400)).toBe(PAGE_SLIDE_MS);
    expect(pageSlideDuration(40, 400)).toBeLessThan(PAGE_SLIDE_MS);
  });

  it('snaps an abandoned drag back to rest', async () => {
    const element = document.createElement('div');
    const calls = stubAnimate(element);
    const animator = new PageTurnAnimator(element);
    animator.drag(60);
    await animator.settle();
    expect(calls[0]?.keyframes.at(-1)).toEqual({ transform: 'translate3d(0px, 0, 0)' });
    expect(element.style.transform).toBe('');
  });

  it('cancels a page-turn animation whose timeline stalls', async () => {
    vi.useFakeTimers();
    try {
      const element = document.createElement('div');
      const cancel = vi.fn();
      element.animate = vi.fn(
        () =>
          ({
            finished: new Promise(() => undefined),
            cancel,
            commitStyles: vi.fn(),
          }) as unknown as Animation,
      ) as unknown as HTMLElement['animate'];
      const animator = new PageTurnAnimator(element);

      // `finished` never settles (stalled timeline): the animator must cancel
      // the animation after its duration plus grace instead of leaving it
      // running on the page forever.
      void animator.slideFrom(280, 400);
      const duration = pageSlideDuration(280, 400);
      expect(element.style.transform).toBe('translate3d(280px, 0px, 0px)');

      await vi.advanceTimersByTimeAsync(duration + 249);
      expect(cancel).not.toHaveBeenCalled();
      expect(animator.isDisplaced).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      expect(cancel).toHaveBeenCalledOnce();
      expect(element.style.transform).toBe('');
      expect(element.style.willChange).toBe('');
      expect(animator.isDisplaced).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never animates under reduced motion, on the e-ink theme, or without Web Animations', async () => {
    const element = document.createElement('div');
    const calls = stubAnimate(element);

    stubReducedMotion(true);
    const reduced = new PageTurnAnimator(element);
    reduced.drag(-50);
    await reduced.enter(-1, 400);
    expect(frames).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect(PageTurnAnimator.isAvailable(element)).toBe(false);

    stubReducedMotion(false);
    document.documentElement.dataset.theme = 'eink';
    expect(PageTurnAnimator.isAvailable(element)).toBe(false);
    delete document.documentElement.dataset.theme;

    const plain = document.createElement('div');
    expect(PageTurnAnimator.isAvailable(plain)).toBe(typeof plain.animate === 'function');
    expect(element.style.transform).toBe('');
  });
});
