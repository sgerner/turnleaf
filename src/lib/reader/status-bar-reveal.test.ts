import { describe, expect, it, vi } from 'vitest';
import { createStatusBarReveal } from './status-bar-reveal';

function setup() {
  const calls: string[] = [];
  const frames: Array<() => void> = [];
  const pendingApplies: Array<() => void> = [];
  const reveal = createStatusBarReveal({
    apply: (visible) => {
      calls.push(`apply:${visible}`);
      return new Promise<void>((resolve) => pendingApplies.push(resolve));
    },
    lock: () => calls.push('lock'),
    unlock: () => calls.push('unlock'),
    nextFrame: () => new Promise<void>((resolve) => frames.push(resolve)),
  });
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      pendingApplies.splice(0).forEach((resolve) => resolve());
      frames.splice(0).forEach((resolve) => resolve());
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  return { reveal, calls, settle };
}

describe('status bar reveal', () => {
  it('pins the viewport before showing the bar and releases it only after hiding settles', async () => {
    const { reveal, calls, settle } = setup();

    reveal.set(true);
    expect(calls).toEqual(['lock', 'apply:true']);

    reveal.set(false);
    expect(calls).toEqual(['lock', 'apply:true', 'apply:false']);
    await settle();
    expect(calls).toEqual(['lock', 'apply:true', 'apply:false', 'unlock']);
  });

  it('keeps the pin when the controls reopen before the hide settles', async () => {
    const { reveal, calls, settle } = setup();

    reveal.set(true);
    reveal.set(false);
    reveal.set(true);
    await settle();

    expect(calls).toEqual(['lock', 'apply:true', 'apply:false', 'apply:true']);
  });

  it('ignores repeated states and releases the pin on dispose', async () => {
    const { reveal, calls, settle } = setup();

    reveal.set(false);
    reveal.set(true);
    reveal.set(true);
    reveal.dispose();
    reveal.set(false);
    await settle();

    expect(calls).toEqual(['lock', 'apply:true', 'unlock']);
  });

  it('releases the pin when animation frames stall', async () => {
    vi.useFakeTimers();
    // Frames never fire: the release must still happen via the timer fallback
    // instead of wedging with the viewport pinned forever.
    vi.stubGlobal('requestAnimationFrame', () => 0);
    try {
      const unlock = vi.fn();
      const reveal = createStatusBarReveal({
        apply: async () => undefined,
        lock: vi.fn(),
        unlock,
      });

      reveal.set(true);
      reveal.set(false);
      for (let flush = 0; flush < 5; flush += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(199);
      expect(unlock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(unlock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('still releases the pin when the native call fails', async () => {
    const unlock = vi.fn();
    const reveal = createStatusBarReveal({
      apply: async () => {
        throw new Error('unavailable');
      },
      lock: vi.fn(),
      unlock,
      nextFrame: async () => undefined,
    });

    reveal.set(true);
    reveal.set(false);
    await vi.waitFor(() => expect(unlock).toHaveBeenCalledOnce());
  });
});
