/**
 * Shows the native status bar while the reader controls are open without
 * moving the page. Revealing the bar grows the top safe-area inset, so the
 * reader viewport's top edge is pinned to its immersive position before the
 * bar appears and released only after the bar is hidden again (plus a couple
 * of frames for the inset CSS to settle). The page never resizes, so the
 * chapter does not reflow and the reading position stays put.
 */
export interface StatusBarRevealDeps {
  /** Applies native status-bar visibility; resolves once the window settled. */
  apply: (visible: boolean) => Promise<void>;
  /** Pins the reader viewport to its current top offset. */
  lock: () => void;
  /** Releases the pinned top offset. */
  unlock: () => void;
  /** Resolves after the next animation frame. */
  nextFrame?: () => Promise<void>;
}

export interface StatusBarReveal {
  set: (visible: boolean) => void;
  dispose: () => void;
}

const SETTLE_FRAMES = 2;

function defaultNextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 16);
  });
}

export function createStatusBarReveal(deps: StatusBarRevealDeps): StatusBarReveal {
  const nextFrame = deps.nextFrame ?? defaultNextFrame;
  let visible = false;
  let locked = false;
  let generation = 0;
  let disposed = false;

  function set(next: boolean): void {
    if (disposed || next === visible) return;
    visible = next;
    const current = ++generation;
    if (next) {
      if (!locked) {
        deps.lock();
        locked = true;
      }
      void deps.apply(true).catch(() => undefined);
      return;
    }
    void deps
      .apply(false)
      .catch(() => undefined)
      .then(async () => {
        for (let frame = 0; frame < SETTLE_FRAMES; frame += 1) {
          if (current !== generation) return;
          await nextFrame();
        }
        if (current !== generation || !locked) return;
        locked = false;
        deps.unlock();
      });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    generation += 1;
    if (locked) {
      locked = false;
      deps.unlock();
    }
  }

  return { set, dispose };
}
