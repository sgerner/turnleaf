import * as epubjs from 'epubjs';

export interface ContinuousViewBounds {
  width: number;
  height: number;
  widthDelta?: number;
  heightDelta?: number;
}

export interface ContinuousViewOffset {
  left: number;
  top: number;
}

export interface ContinuousSectionLike {
  index: number;
  href: string;
  cfiBase: string;
  prev: () => ContinuousSectionLike | undefined;
  next: () => ContinuousSectionLike | undefined;
}

export interface ContinuousViewLike {
  section: ContinuousSectionLike;
  element: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: unknown;
  displayed?: boolean;
  expanded?: boolean;
  settings?: {
    axis?: string;
    direction?: string;
  };
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  onDisplayed?: (view: ContinuousViewLike) => void;
  onResize?: (view: ContinuousViewLike) => void;
  display: (request: unknown) => Promise<ContinuousViewLike>;
  show: () => void;
  hide: () => void;
  destroy: () => void;
  offset: () => ContinuousViewOffset;
  position: () => DOMRect;
  bounds: (force?: boolean) => ContinuousViewBounds;
  width: () => number;
  height: () => number;
  locationOf: (target: string) => ContinuousViewOffset;
}

export interface ContinuousViewsCollectionLike {
  length: number;
  all: () => ContinuousViewLike[];
  first: () => ContinuousViewLike | undefined;
  last: () => ContinuousViewLike | undefined;
  indexOf: (view: ContinuousViewLike) => number;
  slice: (start?: number, end?: number) => ContinuousViewLike[];
  append: (view: ContinuousViewLike) => ContinuousViewLike;
  prepend: (view: ContinuousViewLike) => ContinuousViewLike;
  remove: (view: ContinuousViewLike) => void;
  displayed: () => ContinuousViewLike[];
  find: (section: ContinuousSectionLike) => ContinuousViewLike | undefined;
  show: () => void;
  hide: () => void;
  clear: () => void;
  forEach: (callback: (view: ContinuousViewLike) => void) => void;
}

interface ContinuousLayoutLike {
  name?: string;
  width: number;
  height: number;
  delta: number;
  divisor: number;
  props?: Record<string, unknown>;
  settings?: { spread?: string };
  spread: (spread: string, min?: number) => boolean;
  count: (totalLength: number, pageLength?: number) => { spreads: number; pages: number };
}

interface ContinuousMappingLike {
  page: (contents: unknown, cfiBase: string, start: number, end: number) => unknown;
}

interface ContinuousQueueLike {
  enqueue: <T>(task: () => T | Promise<T>) => Promise<T>;
}

interface ContinuousManagerSettings {
  infinite?: boolean;
  overflow?: string;
  axis?: string;
  writingMode?: string;
  flow?: string;
  offset?: number;
  offsetDelta?: number;
  width?: number | string;
  height?: number | string;
  snap?: boolean | Record<string, unknown>;
  afterScrolledTimeout?: number;
  allowScriptedContent?: boolean;
  allowPopups?: boolean;
  direction?: string;
  defaultDirection?: string;
  fullsize?: boolean;
  rtlScrollType?: string;
  gap?: number;
  spread?: string;
  [key: string]: unknown;
}

export interface ContinuousManagerOptions {
  view: unknown;
  queue: ContinuousQueueLike;
  request: unknown;
  settings?: ContinuousManagerSettings;
}

interface ContinuousViewManagerBaseInstance {
  name: string;
  settings: ContinuousManagerSettings;
  viewSettings: Record<string, unknown>;
  container: HTMLElement;
  stage?: {
    axis?: (axis: string) => void;
    overflow?: (overflow: string) => void;
    bounds: () => DOMRect;
  };
  views: ContinuousViewsCollectionLike;
  layout: ContinuousLayoutLike;
  mapping: ContinuousMappingLike;
  q: ContinuousQueueLike;
  request: unknown;
  isPaginated: boolean;
  writingMode?: string;
  scrollTop: number;
  scrollLeft: number;
  prevScrollTop: number;
  prevScrollLeft: number;
  ignore: boolean;
  scrolled: boolean;
  _bounds: DOMRect;
  trimTimeout?: ReturnType<typeof setTimeout>;
  scrollTimeout?: ReturnType<typeof setTimeout>;
  afterScrolled?: ReturnType<typeof setTimeout>;
  render(element: HTMLElement, size: { width: number | string; height: number | string }): void;
  bounds(): DOMRect;
  clear(): void;
  createView(section: ContinuousSectionLike, forceRight?: boolean): ContinuousViewLike;
  afterDisplayed(view: ContinuousViewLike): void;
  afterResized(view: ContinuousViewLike): void;
  updateAxis(axis: string, forceUpdate?: boolean): void;
  updateWritingMode(mode: string): void;
  isVisible(
    view: ContinuousViewLike,
    offsetPrev: number,
    offsetNext: number,
    container?: DOMRect,
  ): boolean;
  visible(): ContinuousViewLike[];
  add(section: ContinuousSectionLike): Promise<ContinuousViewLike>;
  append(section: ContinuousSectionLike): ContinuousViewLike;
  prepend(section: ContinuousSectionLike): ContinuousViewLike;
  fill(): Promise<void>;
  check(_offsetLeft?: number, _offsetTop?: number): Promise<boolean>;
  update(_offset?: number): Promise<void>;
  trim(): Promise<void>;
  erase(view: ContinuousViewLike, above?: boolean | ContinuousViewLike[]): void;
  display(section: ContinuousSectionLike, target?: string): Promise<void>;
  moveTo(offset: ContinuousViewOffset, width?: number): void;
  scrollTo(x: number, y: number, silent?: boolean): void;
  scrollBy(x: number, y: number, silent?: boolean): void;
  scrolledLocation(): Array<{
    index: number;
    href: string;
    pages: number[];
    totalPages: number;
    mapping: unknown;
  }>;
  destroy(): void;
}

type ContinuousViewManagerConstructor = new (
  options: ContinuousManagerOptions,
) => ContinuousViewManagerBaseInstance;

const VIEW_RESIZED_EVENT = 'resized';
const VIEW_AXIS_EVENT = 'axis';
const VIEW_WRITING_MODE_EVENT = 'writingMode';
const SCROLL_BOTTOM_EPSILON_PX = 4;
const VISIBILITY_EDGE_EPSILON_PX = 0.5;

function resolveEpubContinuousViewManagerBase(): ContinuousViewManagerConstructor {
  try {
    const renditionCtor = (
      epubjs as unknown as {
        Rendition?: {
          prototype?: {
            requireManager?: (manager: string) => ContinuousViewManagerConstructor;
          };
        };
      }
    ).Rendition;
    const base = renditionCtor?.prototype?.requireManager?.('continuous');
    if (typeof base === 'function') {
      return base;
    }
  } catch {
    // Partial vi.mock('epubjs') in unit tests may omit Rendition and throw via Proxy.
  }
  return class FallbackContinuousViewManager {
    name = 'continuous';
    settings: ContinuousManagerSettings;
    viewSettings: Record<string, unknown> = {};
    constructor(options: ContinuousManagerOptions) {
      this.settings = { ...(options?.settings ?? {}) };
    }
  } as unknown as ContinuousViewManagerConstructor;
}

const BaseContinuousViewManager = resolveEpubContinuousViewManagerBase();

export interface ViewContentInsets {
  top: number;
  left: number;
}

export function readViewContentInsets(element: HTMLElement | undefined): ViewContentInsets {
  if (!element) return { top: 0, left: 0 };
  const computed =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(element)
      : null;
  const borderTop =
    element.clientTop || (computed ? Number.parseFloat(computed.borderTopWidth) || 0 : 0);
  const paddingTop = computed ? Number.parseFloat(computed.paddingTop) || 0 : 0;
  const borderLeft =
    element.clientLeft || (computed ? Number.parseFloat(computed.borderLeftWidth) || 0 : 0);
  const paddingLeft = computed ? Number.parseFloat(computed.paddingLeft) || 0 : 0;
  return {
    top: borderTop + paddingTop,
    left: borderLeft + paddingLeft,
  };
}

export function readViewContentOrigin(view: Pick<ContinuousViewLike, 'element'>): {
  top: number;
  left: number;
} {
  const insets = readViewContentInsets(view.element);
  return {
    top: (view.element?.offsetTop ?? 0) + insets.top,
    left: (view.element?.offsetLeft ?? 0) + insets.left,
  };
}

export class TurnleafContinuousViewManager extends BaseContinuousViewManager {
  private readonly displayingViews = new WeakSet<ContinuousViewLike>();
  private readonly evictedViews = new WeakSet<ContinuousViewLike>();

  constructor(options: ContinuousManagerOptions) {
    super(options);
    this.name = 'turnleaf-continuous';
    const normalizedDirection =
      this.settings.direction === 'rtl'
        ? 'rtl'
        : this.settings.defaultDirection === 'rtl'
          ? 'rtl'
          : 'ltr';
    this.settings.direction = normalizedDirection;
    this.viewSettings.direction = normalizedDirection;
    if (!this.settings.axis) {
      this.settings.axis = 'vertical';
      this.viewSettings.axis = 'vertical';
    }
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.prevScrollTop = 0;
    this.prevScrollLeft = 0;
  }

  private isHorizontalAxis(): boolean {
    return this.settings.axis === 'horizontal';
  }

  private isRtlDirection(): boolean {
    return this.settings.direction === 'rtl';
  }

  private syncScrollCoordinates(): { left: number; top: number } {
    let top = 0;
    let left = 0;
    if (!this.settings.fullsize) {
      top = this.container?.scrollTop ?? 0;
      left = this.container?.scrollLeft ?? 0;
    } else if (typeof window !== 'undefined') {
      const dir = this.isRtlDirection() && this.settings.rtlScrollType === 'default' ? -1 : 1;
      top = window.scrollY * dir;
      left = window.scrollX * dir;
    }
    this.scrollTop = top;
    this.scrollLeft = left;
    this.prevScrollTop = top;
    this.prevScrollLeft = left;
    return { left, top };
  }

  private viewAnchorCoordinate(view: ContinuousViewLike): number {
    const origin = readViewContentOrigin(view);
    return this.isHorizontalAxis() ? origin.left : origin.top;
  }

  private applyAnchorDelta(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    if (this.isHorizontalAxis()) {
      this.scrollBy(delta, 0, true);
    } else {
      this.scrollBy(0, delta, true);
    }
  }

  private displayViewOnce(view: ContinuousViewLike): Promise<ContinuousViewLike> {
    if (this.evictedViews.has(view)) {
      return Promise.resolve(view);
    }
    if (view.displayed) {
      return Promise.resolve(view);
    }
    this.displayingViews.add(view);
    return view.display(this.request).finally(() => {
      this.displayingViews.delete(view);
    });
  }

  override scrollTo(x: number, y: number, silent?: boolean): void {
    const targetX = Number.isFinite(x) ? x : 0;
    const targetY = Number.isFinite(y) ? y : 0;
    const before = this.syncScrollCoordinates();

    if (!this.settings.fullsize) {
      if (this.container) {
        this.container.scrollLeft = targetX;
        this.container.scrollTop = targetY;
      }
    } else if (typeof window !== 'undefined') {
      window.scrollTo(targetX, targetY);
    }

    const after = this.syncScrollCoordinates();
    if (silent && (after.left !== before.left || after.top !== before.top)) {
      this.ignore = true;
    }
    this.scrolled = true;
  }

  override scrollBy(x: number, y: number, silent?: boolean): void {
    const deltaX = Number.isFinite(x) ? x : 0;
    const deltaY = Number.isFinite(y) ? y : 0;
    const dir = this.isRtlDirection() ? -1 : 1;
    const before = this.syncScrollCoordinates();

    if (!this.settings.fullsize) {
      if (this.container) {
        if (deltaX) this.container.scrollLeft += deltaX * dir;
        if (deltaY) this.container.scrollTop += deltaY;
      }
    } else if (typeof window !== 'undefined') {
      window.scrollBy(deltaX * dir, deltaY * dir);
    }

    const after = this.syncScrollCoordinates();
    if (silent && (after.left !== before.left || after.top !== before.top)) {
      this.ignore = true;
    }
    this.scrolled = true;
  }

  override updateAxis(axis: string, forceUpdate?: boolean): void {
    super.updateAxis(axis, forceUpdate);
    if (!this.isPaginated && this.layout) {
      this.layout.spread('none');
    }
    if (this.container && !this.isPaginated) {
      if (axis === 'horizontal') {
        this.container.style.overflowX = 'auto';
        this.container.style.overflowY = 'hidden';
      } else {
        this.container.style.overflowX = 'auto';
        this.container.style.overflowY = 'auto';
      }
    }
  }

  override add(section: ContinuousSectionLike): Promise<ContinuousViewLike> {
    const view = this.createView(section);
    this.views.append(view);

    view.on(VIEW_RESIZED_EVENT, () => {
      view.expanded = true;
    });
    view.on(VIEW_AXIS_EVENT, (axis) => {
      if (typeof axis === 'string') {
        this.updateAxis(axis);
      }
    });
    view.on(VIEW_WRITING_MODE_EVENT, (mode) => {
      if (typeof mode === 'string') {
        this.updateWritingMode(mode);
      }
    });

    view.onDisplayed = this.afterDisplayed.bind(this);
    view.onResize = this.afterResized.bind(this);

    return this.displayViewOnce(view);
  }

  override append(section: ContinuousSectionLike): ContinuousViewLike {
    const view = this.createView(section);

    view.on(VIEW_RESIZED_EVENT, () => {
      view.expanded = true;
    });
    view.on(VIEW_AXIS_EVENT, (axis) => {
      if (typeof axis === 'string') {
        this.updateAxis(axis);
      }
    });
    view.on(VIEW_WRITING_MODE_EVENT, (mode) => {
      if (typeof mode === 'string') {
        this.updateWritingMode(mode);
      }
    });

    this.views.append(view);
    view.onDisplayed = this.afterDisplayed.bind(this);
    return view;
  }

  override prepend(section: ContinuousSectionLike): ContinuousViewLike {
    const anchor = this.views.first();
    const anchorBefore = anchor ? this.viewAnchorCoordinate(anchor) : null;
    const view = this.createView(section);

    this.views.prepend(view);

    let lastSpan: number | null = null;
    if (anchor && anchorBefore !== null) {
      const anchorAfter = this.viewAnchorCoordinate(anchor);
      const initialDelta = anchorAfter - anchorBefore;
      this.applyAnchorDelta(initialDelta);
      lastSpan = anchorAfter - this.viewAnchorCoordinate(view);
    }

    view.on(VIEW_RESIZED_EVENT, (bounds) => {
      view.expanded = true;
      if (this.evictedViews.has(view)) return;
      if (anchor && !this.evictedViews.has(anchor) && this.views.indexOf(anchor) !== -1) {
        const nextSpan = this.viewAnchorCoordinate(anchor) - this.viewAnchorCoordinate(view);
        if (lastSpan !== null) {
          const delta = nextSpan - lastSpan;
          lastSpan = nextSpan;
          this.applyAnchorDelta(delta);
          return;
        }
        lastSpan = nextSpan;
      }
      const typedBounds = bounds as ContinuousViewBounds | undefined;
      if (typedBounds) {
        const fallbackDelta = this.isHorizontalAxis()
          ? (typedBounds.widthDelta ?? 0)
          : (typedBounds.heightDelta ?? 0);
        this.applyAnchorDelta(fallbackDelta);
      }
    });

    view.on(VIEW_AXIS_EVENT, (axis) => {
      if (typeof axis === 'string') {
        this.updateAxis(axis);
      }
    });
    view.on(VIEW_WRITING_MODE_EVENT, (mode) => {
      if (typeof mode === 'string') {
        this.updateWritingMode(mode);
      }
    });

    view.onDisplayed = this.afterDisplayed.bind(this);
    return view;
  }

  private scrollToViewTarget(view: ContinuousViewLike, target?: string): void {
    const contentOrigin = readViewContentOrigin(view);
    const targetOffset = target ? view.locationOf(target) : { left: 0, top: 0 };

    if (this.isHorizontalAxis()) {
      const viewWidth = view.width() || view.element?.offsetWidth || 0;
      const targetLeft = contentOrigin.left + (targetOffset.left || 0);
      if (this.isRtlDirection()) {
        const scrollWidth = this.container?.scrollWidth || viewWidth;
        const clientWidth = this.container?.clientWidth || this._bounds?.width || 0;
        const distFromRight = Math.max(0, scrollWidth - (targetLeft + clientWidth));
        if (this.settings.rtlScrollType === 'default') {
          this.scrollTo(Math.max(0, targetLeft), 0, true);
        } else if (this.settings.rtlScrollType === 'reverse') {
          this.scrollTo(distFromRight, 0, true);
        } else {
          this.scrollTo(distFromRight === 0 ? 0 : -distFromRight, 0, true);
        }
      } else {
        this.scrollTo(Math.max(0, targetLeft), 0, true);
      }
      return;
    }

    const targetTop = Math.max(0, contentOrigin.top + (targetOffset.top || 0));
    this.scrollTo(0, targetTop, true);
  }

  override display(section: ContinuousSectionLike, target?: string): Promise<void> {
    const normalizedTarget =
      target === section.href || typeof target === 'number' ? undefined : target;

    const visible = this.views.find(section);
    if (visible && section && this.layout?.name !== 'pre-paginated') {
      this.scrollToViewTarget(visible, normalizedTarget);
      return this.fill();
    }

    this.clear();

    return this.add(section)
      .then((view) => {
        if (normalizedTarget) {
          this.scrollToViewTarget(view, normalizedTarget);
        } else if (this.isHorizontalAxis() && this.isRtlDirection()) {
          if (this.settings.rtlScrollType === 'default' && this.container) {
            this.scrollTo(this.container.scrollWidth, 0, true);
          } else {
            this.scrollTo(0, 0, true);
          }
        } else {
          this.scrollTo(0, 0, true);
        }
      })
      .then(() => {
        this.views.show();
        return this.fill();
      });
  }

  override moveTo(offset: ContinuousViewOffset, width?: number): void {
    if (this.isHorizontalAxis()) {
      const targetLeft = Number.isFinite(offset.left) ? offset.left : 0;
      if (this.isRtlDirection()) {
        const totalWidth = this.container?.scrollWidth || width || 0;
        const clientWidth = this.container?.clientWidth || this._bounds?.width || 0;
        const distFromRight = Math.max(0, totalWidth - targetLeft - clientWidth);
        if (this.settings.rtlScrollType === 'default') {
          this.scrollTo(Math.max(0, targetLeft), 0, true);
        } else if (this.settings.rtlScrollType === 'reverse') {
          this.scrollTo(distFromRight, 0, true);
        } else {
          this.scrollTo(distFromRight === 0 ? 0 : -distFromRight, 0, true);
        }
      } else {
        this.scrollTo(Math.max(0, targetLeft), 0, true);
      }
      return;
    }

    const targetTop = Number.isFinite(offset.top) ? Math.max(0, offset.top) : 0;
    this.scrollTo(0, targetTop, true);
  }

  override check(_offsetLeft?: number, _offsetTop?: number): Promise<boolean> {
    this.syncScrollCoordinates();

    const newViews: ContinuousViewLike[] = [];
    const horizontal = this.isHorizontalAxis();
    let delta = this.settings.offset ?? 500;

    if (typeof _offsetLeft === 'number' && horizontal) {
      delta = _offsetLeft;
    }
    if (typeof _offsetTop === 'number' && !horizontal) {
      delta = _offsetTop;
    }

    const bounds = this._bounds ?? this.bounds();
    let offset = horizontal ? this.scrollLeft : this.scrollTop;
    const visibleLength = horizontal
      ? Math.floor(bounds.width || this.container?.clientWidth || 0)
      : bounds.height || this.container?.clientHeight || 0;
    const contentLength = horizontal
      ? (this.container?.scrollWidth ?? 0)
      : (this.container?.scrollHeight ?? 0);
    const writingMode =
      this.writingMode && this.writingMode.startsWith('vertical') ? 'vertical' : 'horizontal';
    const rtlScrollType = this.settings.rtlScrollType;
    const rtl = this.isRtlDirection();

    if (!this.settings.fullsize) {
      if (rtl && rtlScrollType === 'default' && (writingMode === 'horizontal' || horizontal)) {
        offset = contentLength - visibleLength - offset;
      }
      if (rtl && rtlScrollType === 'negative' && (writingMode === 'horizontal' || horizontal)) {
        offset = offset * -1;
      }
    } else if (
      (horizontal && rtl && rtlScrollType === 'negative') ||
      (!horizontal && rtl && rtlScrollType === 'default')
    ) {
      offset = offset * -1;
    }

    const end = offset + visibleLength + delta;
    const start = offset - delta;

    if (end >= contentLength) {
      const last = this.views.last();
      const next = last?.section.next();
      if (next) {
        newViews.push(this.append(next));
      }
    }

    if (start < 0) {
      const first = this.views.first();
      const prev = first?.section.prev();
      if (prev) {
        newViews.push(this.prepend(prev));
      }
    }

    if (newViews.length > 0) {
      const promises = newViews.map((view) => this.displayViewOnce(view));
      return Promise.all(promises)
        .then(() => this.check())
        .then(
          () => this.update(delta).then(() => true),
          () => false,
        );
    }

    return this.update(delta).then(() => false);
  }

  override update(_offset?: number): Promise<void> {
    const container = this.bounds();
    const views = this.views.all().slice();
    const offset = typeof _offset === 'number' ? _offset : (this.settings.offset ?? 500);
    const visibleIndices: number[] = [];
    const promises: Array<Promise<unknown>> = [];

    for (let i = 0; i < views.length; i += 1) {
      const view = views[i];
      if (!view || this.evictedViews.has(view)) continue;

      const isVisible = this.isVisible(view, offset, offset, container);
      if (isVisible) {
        visibleIndices.push(i);
        if (!view.displayed && !this.displayingViews.has(view)) {
          promises.push(
            this.displayViewOnce(view).then(
              (displayedView) => {
                if (!this.evictedViews.has(displayedView)) {
                  displayedView.show();
                }
              },
              () => {
                if (!this.evictedViews.has(view)) {
                  view.hide();
                }
              },
            ),
          );
        } else if (view.displayed) {
          view.show();
        }
      }
    }

    if (visibleIndices.length > 0) {
      const firstVisibleIdx = visibleIndices[0]!;
      const lastVisibleIdx = visibleIndices[visibleIndices.length - 1]!;

      for (let i = 0; i < firstVisibleIdx; i += 1) {
        const view = views[i];
        if (view && !this.displayingViews.has(view) && !this.evictedViews.has(view)) {
          this.erase(view, true);
        }
      }

      for (let i = lastVisibleIdx + 1; i < views.length; i += 1) {
        const view = views[i];
        if (view && !this.displayingViews.has(view) && !this.evictedViews.has(view)) {
          this.erase(view, false);
        }
      }
    }

    if (promises.length > 0) {
      return Promise.all(promises).then(() => undefined);
    }
    return Promise.resolve();
  }

  override trim(): Promise<void> {
    const views = this.views.all().slice();
    const displayed = this.views.displayed();
    if (displayed.length === 0) return Promise.resolve();

    const first = displayed[0]!;
    const last = displayed[displayed.length - 1]!;
    const firstIndex = views.indexOf(first);
    const lastIndex = views.indexOf(last);

    for (let i = 0; i < firstIndex; i += 1) {
      const view = views[i];
      if (view && !this.displayingViews.has(view) && !this.evictedViews.has(view)) {
        this.erase(view, true);
      }
    }

    for (let i = lastIndex + 1; i < views.length; i += 1) {
      const view = views[i];
      if (view && !this.displayingViews.has(view) && !this.evictedViews.has(view)) {
        this.erase(view, false);
      }
    }

    return Promise.resolve();
  }

  override erase(view: ContinuousViewLike, above?: boolean | ContinuousViewLike[]): void {
    const idx = this.views.indexOf(view);
    if (idx === -1) return;

    const isAbove = Boolean(above);
    const beforeScroll = this.syncScrollCoordinates();
    const viewsBefore = this.views.all();
    const anchor = isAbove ? viewsBefore[idx + 1] : undefined;
    const anchorBefore = anchor ? this.viewAnchorCoordinate(anchor) : null;
    const fallbackSize = this.isHorizontalAxis()
      ? Math.floor(view.bounds().width || view.element?.offsetWidth || 0)
      : Math.floor(view.bounds().height || view.element?.offsetHeight || 0);

    this.evictedViews.add(view);
    this.displayingViews.delete(view);
    this.views.remove(view);

    if (!isAbove) return;

    let delta = 0;
    if (anchor && anchorBefore !== null && this.views.indexOf(anchor) !== -1) {
      delta = this.viewAnchorCoordinate(anchor) - anchorBefore;
    } else if (fallbackSize > 0) {
      delta = -fallbackSize;
    }

    if (!Number.isFinite(delta) || delta === 0) return;

    if (this.isHorizontalAxis()) {
      const dir = this.isRtlDirection() ? -1 : 1;
      this.scrollTo(beforeScroll.left + delta * dir, beforeScroll.top, true);
    } else {
      this.scrollTo(beforeScroll.left, Math.max(0, beforeScroll.top + delta), true);
    }
  }

  override visible(): ContinuousViewLike[] {
    const container = this.bounds();
    const views = this.views.displayed();
    const result: ContinuousViewLike[] = [];
    for (const view of views) {
      if (this.evictedViews.has(view)) continue;
      const position = view.position();
      if (this.isHorizontalAxis()) {
        if (
          position.right > container.left + VISIBILITY_EDGE_EPSILON_PX &&
          position.left < container.right - VISIBILITY_EDGE_EPSILON_PX
        ) {
          result.push(view);
        }
      } else if (
        position.bottom > container.top + VISIBILITY_EDGE_EPSILON_PX &&
        position.top < container.bottom - VISIBILITY_EDGE_EPSILON_PX
      ) {
        result.push(view);
      }
    }
    if (result.length > 0) return result;
    return super.visible();
  }

  override scrolledLocation(): Array<{
    index: number;
    href: string;
    pages: number[];
    totalPages: number;
    mapping: unknown;
  }> {
    const visible = this.visible();
    const container = this.container.getBoundingClientRect();
    const winHeight = typeof window !== 'undefined' ? window.innerHeight : container.height;
    const winWidth = typeof window !== 'undefined' ? window.innerWidth : container.width;
    const pageHeight = Math.max(
      1,
      container.height > 0 && container.height < winHeight
        ? container.height
        : container.height || winHeight || this.layout?.height || 1,
    );
    const pageWidth = Math.max(
      1,
      container.width > 0 && container.width < winWidth
        ? container.width
        : container.width || winWidth || this.layout?.width || 1,
    );
    const vertical = !this.isHorizontalAxis();
    const offset = this.settings.fullsize ? (vertical ? window.scrollY : window.scrollX) : 0;

    return visible.map((view) => {
      const { index, href } = view.section;
      const position = view.position();
      const insets = readViewContentInsets(view.element);
      const width = Math.max(1, view.width() || position.width - insets.left);
      const height = Math.max(1, view.height() || position.height - insets.top);

      let startPos: number;
      let endPos: number;
      let stopPos: number;
      let totalPages: number;
      let viewLength: number;

      if (vertical) {
        const contentTop = position.top + insets.top;
        startPos = Math.max(0, offset + container.top - contentTop);
        endPos = Math.min(height, startPos + pageHeight);
        stopPos = pageHeight;
        viewLength = height;
        totalPages = Math.max(1, this.layout.count(height, pageHeight).pages);
      } else {
        const contentLeft = position.left + insets.left;
        startPos = Math.max(0, offset + container.left - contentLeft);
        endPos = Math.min(width, startPos + pageWidth);
        stopPos = pageWidth;
        viewLength = width;
        totalPages = Math.max(1, this.layout.count(width, pageWidth).pages);
      }

      let page: number;
      if (endPos >= viewLength - SCROLL_BOTTOM_EPSILON_PX && startPos > 0) {
        page = totalPages;
      } else {
        page = Math.floor(Math.max(0, startPos) / stopPos) + 1;
      }

      if (this.isRtlDirection() && !vertical) {
        page = totalPages - page + 1;
      }

      page = Math.max(1, Math.min(totalPages, page));

      const mapping = this.mapping.page(view.contents, view.section.cfiBase, startPos, endPos);

      return {
        index,
        href,
        pages: [page],
        totalPages,
        mapping,
      };
    });
  }

  override destroy(): void {
    clearTimeout(this.trimTimeout);
    clearTimeout(this.scrollTimeout);
    clearTimeout(this.afterScrolled);
    super.destroy();
  }
}
