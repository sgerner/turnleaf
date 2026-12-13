import { isReducedMotionActive } from '../a11y/motion';

export type PageTurn = 'next' | 'previous';
type InlineDirection = 'ltr' | 'rtl';

/** Share of the page width a new page slides in from after a chapter-crossing turn. */
export const PAGE_ENTER_OFFSET_RATIO = 0.35;
export const PAGE_ENTER_MS = 200;
/** Duration of a full-width live column slide; partial slides scale down from it. */
export const PAGE_SLIDE_MS = 240;
const MIN_SLIDE_MS = 90;
export const PAGE_EXIT_MAX_MS = 160;
export const PAGE_SETTLE_MS = 180;
/**
 * Grace period after an animation's duration before it is cancelled anyway.
 * Normally `finished` fires at the duration and clears the timer; the timer
 * only wins when the animation timeline stalls and `finished` never settles,
 * which would otherwise leave a page-turn animation running forever.
 */
const ANIMATION_SETTLE_GRACE_MS = 250;
const EASE_OUT = 'cubic-bezier(0.22, 0.8, 0.3, 1)';

/**
 * Horizontal sign a page travels when it leaves for `turn`: -1 moves it left (forward in
 * left-to-right books), +1 moves it right.
 */
export function pageExitSign(turn: PageTurn, direction: InlineDirection = 'ltr'): -1 | 1 {
  const forward = turn === 'next';
  return forward === (direction === 'rtl') ? 1 : -1;
}

/** Duration for the dragged page to travel the remaining distance off-screen. */
export function pageExitDuration(offset: number, sign: -1 | 1, width: number): number {
  if (!(width > 0)) return 0;
  const remaining = Math.min(1, Math.max(0, (sign * width - offset) / (sign * width)));
  return Math.round(PAGE_EXIT_MAX_MS * remaining);
}

/** Slide duration for a page that still has to travel `distance` of a `width`-wide page. */
export function pageSlideDuration(distance: number, width: number): number {
  if (!(width > 0)) return PAGE_SLIDE_MS;
  const ratio = Math.min(1, Math.abs(distance) / width);
  return Math.round(MIN_SLIDE_MS + (PAGE_SLIDE_MS - MIN_SLIDE_MS) * ratio);
}

function parseTranslateX(transform: string): number | null {
  const match = /translate3d\(\s*(-?[\d.]+)px/.exec(transform);
  return match ? Number(match[1]) : null;
}

function translate(offset: number): string {
  return `translate3d(${Math.round(offset * 100) / 100}px, 0, 0)`;
}

/**
 * Moves the reader viewport with compositor-only `transform` animations. Drag updates are
 * coalesced to one style write per animation frame and nothing reads layout per frame, so the
 * paginated EPUB iframe is never re-laid out during a turn. Without Web Animations support,
 * under reduced motion, or on the e-ink theme every method becomes an immediate no-op reset.
 */
export class PageTurnAnimator {
  private animation: Animation | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private frame: number | null = null;
  private pendingOffset: number | null = null;
  private offset = 0;
  private generation = 0;

  constructor(private readonly element: HTMLElement) {}

  static isAvailable(element: HTMLElement | null | undefined): element is HTMLElement {
    return Boolean(element) && typeof element?.animate === 'function' && !isReducedMotionActive();
  }

  get isDisplaced(): boolean {
    return this.offset !== 0 || this.animation !== null || this.pendingOffset !== null;
  }

  /** Follows the finger. */
  drag(offset: number): void {
    if (!PageTurnAnimator.isAvailable(this.element)) return;
    this.stopAnimation();
    this.pendingOffset = offset;
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (this.pendingOffset === null) return;
      this.offset = this.pendingOffset;
      this.pendingOffset = null;
      this.element.style.willChange = 'transform';
      this.element.style.transform = translate(this.offset);
    });
  }

  /** Slides the dragged page the rest of the way out. */
  exit(sign: -1 | 1, width: number): Promise<void> {
    const target = sign * width;
    return this.animateTo(target, pageExitDuration(this.currentOffset(), sign, width), 'ease-in');
  }

  /** Slides the new page in from the side opposite to `exitSign`. */
  enter(exitSign: -1 | 1, width: number): Promise<void> {
    if (!PageTurnAnimator.isAvailable(this.element) || !(width > 0)) {
      this.reset();
      return Promise.resolve();
    }
    this.cancelFrame();
    this.stopAnimation();
    this.offset = -exitSign * width * PAGE_ENTER_OFFSET_RATIO;
    return this.animateTo(0, PAGE_ENTER_MS, EASE_OUT);
  }

  /** Returns the page to rest from wherever it is (snap back or un-exit). */
  settle(): Promise<void> {
    return this.animateTo(0, PAGE_SETTLE_MS, EASE_OUT);
  }

  /**
   * Places the page at `offset` immediately (same frame) and slides it to rest. Used right
   * after the paginated container scrolls so the old page keeps its on-screen position and the
   * real neighbouring column slides into place.
   */
  slideFrom(offset: number, width: number): Promise<void> {
    if (!PageTurnAnimator.isAvailable(this.element)) {
      this.reset();
      return Promise.resolve();
    }
    this.cancelFrame();
    this.stopAnimation();
    this.offset = offset;
    this.element.style.willChange = 'transform';
    this.element.style.transform = translate(offset);
    return this.animateTo(0, pageSlideDuration(offset, width), EASE_OUT);
  }

  /** The page's current horizontal offset, including a running animation's progress. */
  visualOffset(): number {
    const running = this.animation;
    if (running && typeof running.commitStyles === 'function') {
      running.commitStyles();
      const parsed = parseTranslateX(this.element.style.transform);
      if (parsed !== null) return parsed;
    }
    return this.currentOffset();
  }

  /** Drops any transform immediately. */
  reset(): void {
    this.generation += 1;
    this.cancelFrame();
    this.stopAnimation();
    this.offset = 0;
    this.element.style.removeProperty('transform');
    this.element.style.removeProperty('will-change');
  }

  private currentOffset(): number {
    if (this.pendingOffset !== null) {
      this.offset = this.pendingOffset;
      this.pendingOffset = null;
    }
    return this.offset;
  }

  private cancelFrame(): void {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.pendingOffset = null;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private stopAnimation(): void {
    this.clearSettleTimer();
    const running = this.animation;
    if (!running) return;
    this.animation = null;
    running.commitStyles?.();
    running.cancel();
  }

  private animateTo(target: number, duration: number, easing: string): Promise<void> {
    if (!PageTurnAnimator.isAvailable(this.element)) {
      this.reset();
      return Promise.resolve();
    }
    const from = this.currentOffset();
    this.cancelFrame();
    this.stopAnimation();
    const generation = ++this.generation;
    if (duration <= 0 || from === target) {
      this.applyRest(target);
      return Promise.resolve();
    }
    this.element.style.willChange = 'transform';
    const animation = this.element.animate(
      [{ transform: translate(from) }, { transform: translate(target) }],
      { duration, easing, fill: 'forwards' },
    );
    this.animation = animation;
    this.offset = target;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (generation !== this.generation || this.animation !== animation) return;
      this.animation = null;
      this.applyRest(target);
      animation.cancel();
    }, duration + ANIMATION_SETTLE_GRACE_MS);
    return animation.finished.then(
      () => {
        if (generation !== this.generation) return;
        this.clearSettleTimer();
        this.animation = null;
        this.applyRest(target);
        animation.cancel();
      },
      () => {
        if (generation === this.generation) this.clearSettleTimer();
      },
    );
  }

  private applyRest(offset: number): void {
    this.offset = offset;
    if (offset === 0) {
      this.element.style.removeProperty('transform');
      this.element.style.removeProperty('will-change');
    } else {
      this.element.style.transform = translate(offset);
    }
  }
}
