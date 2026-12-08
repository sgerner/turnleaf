// @vitest-environment jsdom

import type { Contents as EpubContents, Location } from 'epubjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';
import {
  TurnleafContinuousViewManager,
  type ContinuousSectionLike,
  type ContinuousViewLike,
} from './continuous-view-manager';
import { ReaderSession, resolveReaderPaginationLayout } from './session';

const DIVIDER_MARGIN_TOP = 24;
const DIVIDER_BORDER_TOP = 1;
const DIVIDER_PADDING_TOP = 24;
const DIVIDER_TOTAL = DIVIDER_MARGIN_TOP + DIVIDER_BORDER_TOP + DIVIDER_PADDING_TOP;

interface FakeSection extends ContinuousSectionLike {
  height: number;
  width: number;
}

class FakeIframeView implements ContinuousViewLike {
  section: FakeSection;
  element: HTMLElement;
  iframe: HTMLIFrameElement;
  contents: unknown;
  displayed = false;
  expanded = false;
  settings: { axis?: string; direction?: string };
  onDisplayed?: (view: ContinuousViewLike) => void;
  onResize?: (view: ContinuousViewLike) => void;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private destroyed = false;
  private currentHeight = 0;
  private currentWidth = 0;
  private readonly onLayoutChange: () => void;

  constructor(
    section: FakeSection,
    settings: { axis?: string; direction?: string },
    onLayoutChange: () => void,
  ) {
    this.section = section;
    this.settings = { ...settings };
    this.onLayoutChange = onLayoutChange;
    this.element = document.createElement('div');
    this.element.className = 'epub-view';
    this.iframe = document.createElement('iframe');
    this.element.appendChild(this.iframe);
    this.contents = { sectionIndex: section.index, href: section.href };
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  display(): Promise<ContinuousViewLike> {
    if (this.destroyed) {
      const error = new Error('View display aborted because the view was destroyed.');
      error.name = 'TurnleafViewDisplayAborted';
      return Promise.reject(error);
    }
    const prevHeight = this.currentHeight;
    const prevWidth = this.currentWidth;
    this.currentHeight = this.section.height;
    this.currentWidth = this.section.width;
    this.displayed = true;
    this.onLayoutChange();
    this.emit('resized', {
      width: this.currentWidth,
      height: this.currentHeight,
      widthDelta: this.currentWidth - prevWidth,
      heightDelta: this.currentHeight - prevHeight,
    });
    this.onDisplayed?.(this);
    return Promise.resolve(this);
  }

  show(): void {
    this.element.style.visibility = 'visible';
  }

  hide(): void {
    this.element.style.visibility = 'hidden';
  }

  destroy(): void {
    this.destroyed = true;
    this.displayed = false;
    this.onLayoutChange();
  }

  offset(): { left: number; top: number } {
    return {
      left: this.element.offsetLeft,
      top: this.element.offsetTop,
    };
  }

  position(): DOMRect {
    return this.element.getBoundingClientRect();
  }

  bounds(): { width: number; height: number } {
    return {
      width: this.currentWidth,
      height: this.currentHeight,
    };
  }

  width(): number {
    return this.currentWidth;
  }

  height(): number {
    return this.currentHeight;
  }

  locationOf(target: string): { left: number; top: number } {
    const match = /@(\d+)/.exec(target);
    const offset = match ? Number(match[1]) : 0;
    return this.settings.axis === 'horizontal'
      ? { left: offset, top: 0 }
      : { left: 0, top: offset };
  }
}

function createFakeSections(count: number, height = 1200, width = 760): FakeSection[] {
  const sections: FakeSection[] = [];
  for (let i = 0; i < count; i += 1) {
    sections.push({
      index: i,
      href: `chapter-${i + 1}.xhtml`,
      cfiBase: `/6/${(i + 1) * 2}`,
      height,
      width,
      prev: () => sections[i - 1],
      next: () => sections[i + 1],
    });
  }
  return sections;
}

function createContinuousHarness(options?: {
  sectionCount?: number;
  sectionHeight?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  direction?: 'ltr' | 'rtl';
  axis?: 'vertical' | 'horizontal';
  withDividers?: boolean;
}) {
  const sectionCount = options?.sectionCount ?? 6;
  const sectionHeight = options?.sectionHeight ?? 1200;
  const viewportWidth = options?.viewportWidth ?? 760;
  const viewportHeight = options?.viewportHeight ?? 600;
  const withDividers = options?.withDividers ?? true;
  const sections = createFakeSections(sectionCount, sectionHeight, viewportWidth);

  const host = document.createElement('div');
  document.body.appendChild(host);

  const queue = {
    enqueue: <T>(task: () => T | Promise<T>) => Promise.resolve().then(task),
  };

  let managerRef: TurnleafContinuousViewManager | null = null;
  const createdViews: FakeIframeView[] = [];

  const relayoutViews = () => {
    const activeManager = managerRef;
    if (!activeManager?.container || !activeManager.views) return;
    const allViews = activeManager.views.all();
    let cursorTop = 0;
    let cursorLeft = 0;
    const isHorizontal = activeManager.settings.axis === 'horizontal';

    for (let i = 0; i < allViews.length; i += 1) {
      const view = allViews[i] as FakeIframeView;
      const hasDivider = withDividers && !isHorizontal && i > 0;
      const marginTop = hasDivider ? DIVIDER_MARGIN_TOP : 0;
      const borderTop = hasDivider ? DIVIDER_BORDER_TOP : 0;
      const paddingTop = hasDivider ? DIVIDER_PADDING_TOP : 0;
      const viewTop = cursorTop + marginTop;
      const viewLeft = cursorLeft;
      const contentHeight = view.height();
      const contentWidth = view.width();
      const boxHeight = borderTop + paddingTop + contentHeight;

      view.element.style.borderTopWidth = `${borderTop}px`;
      view.element.style.paddingTop = `${paddingTop}px`;
      Object.defineProperty(view.element, 'offsetTop', {
        configurable: true,
        value: viewTop,
      });
      Object.defineProperty(view.element, 'offsetLeft', {
        configurable: true,
        value: viewLeft,
      });
      Object.defineProperty(view.element, 'clientTop', {
        configurable: true,
        value: borderTop,
      });
      Object.defineProperty(view.element, 'offsetHeight', {
        configurable: true,
        value: boxHeight,
      });
      Object.defineProperty(view.element, 'offsetWidth', {
        configurable: true,
        value: contentWidth,
      });
      view.element.getBoundingClientRect = () => {
        const scrollTop = activeManager.container.scrollTop;
        const scrollLeft = activeManager.container.scrollLeft;
        const top = viewTop - scrollTop;
        const left = viewLeft - scrollLeft;
        return {
          x: left,
          y: top,
          left,
          top,
          right: left + contentWidth,
          bottom: top + boxHeight,
          width: contentWidth,
          height: boxHeight,
          toJSON: () => ({}),
        } as DOMRect;
      };

      cursorTop = viewTop + boxHeight;
      cursorLeft = viewLeft + contentWidth;
    }

    Object.defineProperty(activeManager.container, 'scrollHeight', {
      configurable: true,
      value: Math.max(viewportHeight, cursorTop),
    });
    Object.defineProperty(activeManager.container, 'scrollWidth', {
      configurable: true,
      value: Math.max(viewportWidth, cursorLeft),
    });
  };

  class BoundFakeView extends FakeIframeView {
    constructor(section: FakeSection, settings: { axis?: string; direction?: string }) {
      super(section, settings, relayoutViews);
      createdViews.push(this);
    }
  }

  const manager = new TurnleafContinuousViewManager({
    view: BoundFakeView,
    queue,
    request: () => Promise.resolve(''),
    settings: {
      flow: 'scrolled',
      axis: options?.axis ?? 'vertical',
      ...(options?.direction ? { direction: options.direction } : {}),
      offset: 500,
      offsetDelta: 250,
    },
  });
  managerRef = manager;

  manager.layout = {
    name: 'reflowable',
    width: viewportWidth,
    height: viewportHeight,
    delta: viewportWidth,
    divisor: 1,
    props: { flow: 'scrolled', divisor: 1 },
    settings: { spread: 'none' },
    spread: vi.fn(() => false),
    count: (totalLength: number, pageLength?: number) => {
      const len = pageLength || viewportHeight;
      const pages = Math.max(1, Math.ceil(totalLength / len));
      return { spreads: pages, pages };
    },
  };
  (manager.layout as unknown as { calculate: () => void }).calculate = vi.fn();

  manager.render(host, { width: viewportWidth, height: viewportHeight });

  manager.mapping = {
    page: (_contents: unknown, cfiBase: string, start: number, end: number) => ({
      start: `epubcfi(${cfiBase}!@${Math.round(start)})`,
      end: `epubcfi(${cfiBase}!@${Math.round(end)})`,
    }),
  };

  Object.defineProperty(manager.container, 'clientWidth', {
    configurable: true,
    value: viewportWidth,
  });
  Object.defineProperty(manager.container, 'clientHeight', {
    configurable: true,
    value: viewportHeight,
  });
  manager.container.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: viewportWidth,
      bottom: viewportHeight,
      width: viewportWidth,
      height: viewportHeight,
      toJSON: () => ({}),
    }) as DOMRect;
  manager._bounds = manager.container.getBoundingClientRect();

  // Keep DOM offsets synced after views.prepend/append/remove
  const origPrepend = manager.views.prepend.bind(manager.views);
  manager.views.prepend = (view) => {
    const res = origPrepend(view);
    relayoutViews();
    return res;
  };
  const origAppend = manager.views.append.bind(manager.views);
  manager.views.append = (view) => {
    const res = origAppend(view);
    relayoutViews();
    return res;
  };
  const origRemove = manager.views.remove.bind(manager.views);
  manager.views.remove = (view) => {
    origRemove(view);
    relayoutViews();
  };

  return {
    host,
    manager,
    sections,
    createdViews,
    relayoutViews,
    cleanup: () => {
      manager.destroy();
      host.remove();
    },
  };
}

describe('TurnleafContinuousViewManager', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('evicts Chapter 1 past 500px offscreen and re-renders a fresh view on scroll-back without TurnleafViewDisplayAborted', async () => {
    const harness = createContinuousHarness({
      sectionCount: 4,
      sectionHeight: 1200,
      viewportHeight: 600,
    });
    try {
      await harness.manager.display(harness.sections[0]!);
      expect(harness.manager.views.all().map((v) => v.section.index)).toContain(0);

      // Scroll 1,800px past Chapter 1 (Chapter 1 bottom is at 1200, well past 500px threshold)
      harness.manager.scrollTo(0, 1800, false);
      await harness.manager.check();

      // Chapter 1 must have been cleanly evicted from active views (not left as a destroyed shell)
      expect(harness.manager.views.all().some((v) => v.section.index === 0)).toBe(false);

      // Scroll back toward the top (200px): check() must prepend a fresh Chapter 1 view without throwing
      harness.manager.scrollTo(0, 200, false);
      await expect(harness.manager.check()).resolves.toBeDefined();

      const chapter1Views = harness.manager.views.all().filter((v) => v.section.index === 0);
      expect(chapter1Views).toHaveLength(1);
      expect(chapter1Views[0]!.displayed).toBe(true);

      // Scroll into Chapter 1 at 200px and confirm it is visible
      harness.manager.scrollTo(0, 200, false);
      const visible = harness.manager.visible();
      expect(visible.some((v) => v.section.index === 0)).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it('opens Chapter 6 at a target CFI with 0px divider drift across 49px chapter dividers', async () => {
    const harness = createContinuousHarness({
      sectionCount: 6,
      sectionHeight: 1200,
      viewportHeight: 600,
      withDividers: true,
    });
    try {
      await harness.manager.display(harness.sections[5]!, 'epubcfi(/6/12!@350)');

      const chapter6View = harness.manager.views.all().find((v) => v.section.index === 5);
      expect(chapter6View).toBeDefined();

      // Chapter 6 content origin = offsetTop + borderTop (1) + paddingTop (24)
      const contentTop = chapter6View!.element.offsetTop + DIVIDER_BORDER_TOP + DIVIDER_PADDING_TOP;
      // Exact scrollTop must land on contentTop + 350 with 0px drift!
      expect(harness.manager.container.scrollTop).toBe(contentTop + 350);
      expect(harness.manager.scrollTop).toBe(contentTop + 350);

      // Location must report Chapter 6 (index 5), NOT shifted back into Chapter 5
      const locations = harness.manager.scrolledLocation();
      expect(locations[0]?.index).toBe(5);
      expect(locations[0]?.mapping).toEqual({
        start: 'epubcfi(/6/12!@350)',
        end: 'epubcfi(/6/12!@950)',
      });
    } finally {
      harness.cleanup();
    }
  });

  it('keeps scrollLeft at 0 for LTR in-place CFI navigation and accounts for border/padding offsets', async () => {
    const harness = createContinuousHarness({
      sectionCount: 4,
      sectionHeight: 1200,
      viewportHeight: 600,
      withDividers: true,
    });
    try {
      // Initial display of Chapter 2 (which will prepend Chapter 1 so Chapter 2 has a 49px divider)
      await harness.manager.display(harness.sections[1]!);
      expect(harness.manager.settings.direction).toBe('ltr');
      expect(harness.manager.container.scrollLeft).toBe(0);

      // In-place CFI navigation on already-rendered Chapter 2
      await harness.manager.display(harness.sections[1]!, 'epubcfi(/6/4!@420)');
      expect(harness.manager.container.scrollLeft).toBe(0);

      const chapter2View = harness.manager.views.all().find((v) => v.section.index === 1);
      expect(chapter2View).toBeDefined();
      const expectedTop =
        chapter2View!.element.offsetTop + DIVIDER_BORDER_TOP + DIVIDER_PADDING_TOP + 420;
      expect(harness.manager.container.scrollTop).toBe(expectedTop);
      expect(DIVIDER_TOTAL).toBe(49);
    } finally {
      harness.cleanup();
    }
  });

  it('reports one page per viewport slice so a 10-screen chapter has totalPages = 10 and pages = [1]', async () => {
    const harness = createContinuousHarness({
      sectionCount: 2,
      sectionHeight: 6000,
      viewportHeight: 600,
      withDividers: false,
    });
    try {
      await harness.manager.display(harness.sections[0]!);
      const startLoc = harness.manager.scrolledLocation();
      expect(startLoc).toHaveLength(1);
      expect(startLoc[0]?.totalPages).toBe(10);
      expect(startLoc[0]?.pages).toEqual([1]);

      // Scroll to page 5 (offset 2400)
      harness.manager.scrollTo(0, 2400, true);
      const midLoc = harness.manager.scrolledLocation();
      expect(midLoc[0]?.pages).toEqual([5]);

      // Scroll to bottom (offset 5400)
      harness.manager.scrollTo(0, 5400, true);
      const endLoc = harness.manager.scrolledLocation();
      expect(endLoc[0]?.pages).toEqual([10]);
    } finally {
      harness.cleanup();
    }
  });

  it('keeps spread disabled when updateAxis switches to horizontal for vertical-rl scrolled books', () => {
    const harness = createContinuousHarness({
      sectionCount: 2,
      axis: 'vertical',
      direction: 'rtl',
    });
    try {
      harness.manager.isPaginated = false;
      harness.manager.updateAxis('horizontal');
      expect(harness.manager.settings.axis).toBe('horizontal');
      expect(harness.manager.layout.spread).toHaveBeenCalledWith('none');
      expect(harness.manager.container.style.overflowX).toBe('auto');
      expect(harness.manager.container.style.overflowY).toBe('hidden');
    } finally {
      harness.cleanup();
    }
  });

  it('does not double-subtract scrollTop when removing an above-viewport view triggers browser clamping', async () => {
    const harness = createContinuousHarness({
      sectionCount: 2,
      sectionHeight: 1200,
      viewportHeight: 600,
      withDividers: false,
    });
    try {
      await harness.manager.display(harness.sections[0]!);
      // Both Chapter 1 (1200) and Chapter 2 (1200) are loaded -> scrollHeight = 2400, maxScroll = 1800
      harness.manager.scrollTo(0, 1800, false);

      // Simulate browser clamping scrollTop to new maxScroll (600) during views.remove(ch1)
      const origRemove = harness.manager.views.remove.bind(harness.manager.views);
      harness.manager.views.remove = (view) => {
        origRemove(view);
        const newMax = Math.max(
          0,
          harness.manager.container.scrollHeight - harness.manager.container.clientHeight,
        );
        if (harness.manager.container.scrollTop > newMax) {
          harness.manager.container.scrollTop = newMax;
        }
      };

      const ch1 = harness.manager.views.all().find((v) => v.section.index === 0);
      expect(ch1).toBeDefined();
      harness.manager.erase(ch1!, true);

      // Must remain at 600 (1800 - 1200), NOT double-subtracted to 0
      expect(harness.manager.container.scrollTop).toBe(600);
      expect(harness.manager.scrollTop).toBe(600);
    } finally {
      harness.cleanup();
    }
  });
});

describe('Continuous scroll layout, completion gating, and jumps', () => {
  it('preserves #590 single-column measure for horizontal scrolled text and full width for vertical-rl scrolled text', () => {
    const scrolledAppearance = {
      ...defaultAppearance,
      fontSize: 18,
      margin: 24,
      flow: 'scrolled' as const,
    };
    const layout760 = resolveReaderPaginationLayout(760, 800, scrolledAppearance, 'horizontal');
    expect(layout760.columns).toBe(1);
    expect(layout760.stageWidth).toBe(588);

    const layout1000 = resolveReaderPaginationLayout(1000, 800, scrolledAppearance, 'horizontal');
    expect(layout1000.columns).toBe(1);
    expect(layout1000.stageWidth).toBe(588);
    expect(layout1000.minSpreadWidth).toBeGreaterThan(1000);

    // vertical-rl scrolled chapters retain full viewport width for horizontal scrolling
    const verticalScrolled1000 = resolveReaderPaginationLayout(
      1000,
      800,
      scrolledAppearance,
      'vertical',
    );
    expect(verticalScrolled1000.columns).toBe(1);
    expect(verticalScrolled1000.stageWidth).toBe(1000);
    expect(verticalScrolled1000.minSpreadWidth).toBeGreaterThan(1000);

    // Paginated flow on 1000px still produces 2-column spreads as before
    const paginated1000 = resolveReaderPaginationLayout(
      1000,
      800,
      { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
      'horizontal',
    );
    expect(paginated1000.columns).toBe(2);
  });

  it('gates atLinearEnd on physical scroll bottom and reports pageCount = 10 for a 10-screen scrolled chapter', () => {
    const session = new ReaderSession('book.epub');
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 6000 });
    container.scrollTop = 0;

    const reported: Array<{
      pageCount: number;
      pageIndex: number;
      atLinearEnd: boolean;
      percentage: number;
    }> = [];

    const internal = session as unknown as {
      appearance: typeof defaultAppearance;
      epubContainer: HTMLElement;
      onLocation: (loc: {
        pageCount: number;
        pageIndex: number;
        atLinearEnd: boolean;
        percentage: number;
      }) => void;
      book: {
        navigation: { toc: [] };
        spine: { each: (cb: (s: { href: string; index: number; linear: string }) => void) => void };
      };
      reportLocation: (location: Location, origin: 'page') => void;
    };
    internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
    internal.epubContainer = container;
    internal.onLocation = (loc) => reported.push(loc);
    internal.book = {
      navigation: { toc: [] },
      spine: {
        each: (cb) => {
          cb({ href: 'chapter-1.xhtml', index: 0, linear: 'yes' });
        },
      },
    };

    const topLocation = {
      start: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 10 },
      },
      end: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:100)',
        displayed: { page: 2, total: 10 },
      },
    } as unknown as Location;

    internal.reportLocation(topLocation, 'page');
    expect(reported.at(-1)?.pageCount).toBe(10);
    expect(reported.at(-1)?.pageIndex).toBe(0);
    expect(reported.at(-1)?.atLinearEnd).toBe(false);
    expect(reported.at(-1)?.percentage).toBe(0);

    // Near the bottom but not at scroll bottom yet (scrollTop = 5000 < 5400 - 4)
    container.scrollTop = 5000;
    const nearEndLocation = {
      start: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/20/1:0)',
        displayed: { page: 10, total: 10 },
      },
      end: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/20/1:100)',
        displayed: { page: 10, total: 10 },
      },
    } as unknown as Location;

    internal.reportLocation(nearEndLocation, 'page');
    expect(reported.at(-1)?.atLinearEnd).toBe(false);
    expect(reported.at(-1)?.percentage).toBeLessThan(1);

    // Physically at scroll bottom (scrollTop = 5400 === scrollHeight - clientHeight)
    container.scrollTop = 5400;
    internal.reportLocation(nearEndLocation, 'page');
    expect(reported.at(-1)?.atLinearEnd).toBe(true);
    expect(reported.at(-1)?.percentage).toBe(1);

    session.destroy();
  });

  it('preserves horizontal axis for vertical-rl chapters in scrolled flow', () => {
    const session = new ReaderSession('book.epub');
    const doc = document.implementation.createHTMLDocument('Vertical');
    doc.documentElement.style.writingMode = 'vertical-rl';

    const viewSetAxis = vi.fn();
    const managerUpdateAxis = vi.fn();
    const layoutFormat = vi.fn();
    const contents = { document: doc } as unknown as EpubContents;

    const fakeView = {
      contents,
      displayed: true,
      section: { href: 'chapter-1.xhtml', index: 0 },
      settings: { axis: 'horizontal' },
      setAxis: viewSetAxis,
      setWritingMode: vi.fn(),
      expand: vi.fn(),
    };

    const internal = session as unknown as {
      appearance: typeof defaultAppearance;
      rendition: {
        manager: {
          writingMode?: string;
          views: { forEach: (cb: (v: typeof fakeView) => void) => void };
          updateAxis: typeof managerUpdateAxis;
          layout: { format: typeof layoutFormat };
        };
      };
      syncRenderedViewWritingMode: (c: EpubContents) => void;
    };
    internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
    internal.rendition = {
      manager: {
        views: {
          forEach: (cb) => cb(fakeView),
        },
        updateAxis: managerUpdateAxis,
        layout: { format: layoutFormat },
      },
    };

    internal.syncRenderedViewWritingMode(contents);

    // Must NOT overwrite axis to 'vertical' in scrolled mode
    expect(viewSetAxis).not.toHaveBeenCalledWith('vertical');
    expect(managerUpdateAxis).not.toHaveBeenCalledWith('vertical');
    expect(layoutFormat).toHaveBeenCalledWith(contents, fakeView.section, 'horizontal');

    session.destroy();
  });

  it('scrolls to target section coordinates on jumpToPage and resets hasPendingUserNavigation to false', async () => {
    const session = new ReaderSession('book.epub');
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 7249 });

    const chapter2El = document.createElement('div');
    chapter2El.style.borderTopWidth = '1px';
    chapter2El.style.paddingTop = '24px';
    Object.defineProperty(chapter2El, 'offsetTop', { configurable: true, value: 1224 });
    Object.defineProperty(chapter2El, 'clientTop', { configurable: true, value: 1 });
    container.appendChild(chapter2El);
    document.body.appendChild(container);

    let currentPage = 1;
    const scrollToCalls: Array<{ left: number; top: number; silent?: boolean }> = [];
    const moveToSpy = vi.fn();

    const makeLocation = (page: number): Location =>
      ({
        start: {
          href: 'chapter-2.xhtml',
          index: 1,
          cfi: `epubcfi(/6/4!/4/${page * 2}/1:0)`,
          displayed: { page, total: 10 },
        },
        end: {
          href: 'chapter-2.xhtml',
          index: 1,
          cfi: `epubcfi(/6/4!/4/${page * 2}/1:50)`,
          displayed: { page, total: 10 },
        },
      }) as unknown as Location;

    const internal = session as unknown as {
      appearance: typeof defaultAppearance;
      epubContainer: HTMLElement;
      current: Location;
      rendition: {
        location: Location;
        currentLocation: () => Location;
        reportLocation: () => Promise<void>;
        getContents: () => unknown[];
        manager: {
          isPaginated: boolean;
          container: HTMLElement;
          scrollTop: number;
          scrollLeft: number;
          settings: { axis: string; direction: string };
          layout: { delta: number; width: number; height: number };
          views: {
            first: () => unknown;
            all: () => unknown[];
          };
          scrollTo: (x: number, y: number, silent?: boolean) => void;
          moveTo: ReturnType<typeof vi.fn>;
        };
      };
      relocated: (location: Location) => void;
      applyRelocation: (location: Location) => void;
      book: {
        navigation: { toc: [] };
        spine: { each: (cb: (s: { href: string; index: number; linear: string }) => void) => void };
      };
      onLocation: (loc: unknown) => void;
    };

    const view1 = {
      element: document.createElement('div'),
      section: { href: 'chapter-1.xhtml' },
      width: () => 760,
      height: () => 1200,
    };
    const view2 = {
      element: chapter2El,
      section: { href: 'chapter-2.xhtml' },
      width: () => 760,
      height: () => 6000,
    };

    internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
    (internal as unknown as { assertSpineSanitizerReady: () => void }).assertSpineSanitizerReady =
      () => {};
    internal.epubContainer = container;
    internal.current = makeLocation(1);
    internal.onLocation = vi.fn();
    internal.book = {
      navigation: { toc: [] },
      spine: {
        each: (cb) => {
          cb({ href: 'chapter-1.xhtml', index: 0, linear: 'yes' });
          cb({ href: 'chapter-2.xhtml', index: 1, linear: 'yes' });
        },
      },
    };
    internal.rendition = {
      location: makeLocation(1),
      currentLocation: () => makeLocation(currentPage),
      reportLocation: () => {
        internal.relocated(makeLocation(currentPage));
        return Promise.resolve();
      },
      getContents: () => [],
      manager: {
        isPaginated: false,
        container,
        scrollTop: 0,
        scrollLeft: 0,
        settings: { axis: 'vertical', direction: 'ltr' },
        layout: { delta: 760, width: 760, height: 600 },
        views: {
          first: () => view1,
          all: () => [view1, view2],
        },
        scrollTo: (x, y, silent) => {
          scrollToCalls.push({ left: x, top: y, ...(silent !== undefined ? { silent } : {}) });
          container.scrollLeft = x;
          container.scrollTop = y;
          internal.rendition.manager.scrollLeft = x;
          internal.rendition.manager.scrollTop = y;
          const withinChapter2 = Math.max(0, y - (1224 + 25));
          currentPage = Math.floor(withinChapter2 / 600) + 1;
          internal.rendition.location = makeLocation(currentPage);
        },
        moveTo: moveToSpy,
      },
    };
    Object.assign(internal.rendition.manager, {
      stage: {},
      isRendered: () => true,
    });
    Object.assign(internal.rendition.manager.views, { length: 2 });
    Object.assign(internal.rendition, {
      off: vi.fn(),
      destroy: vi.fn(),
      display: vi.fn(async (href: string) => {
        if (href === 'chapter-2.xhtml') {
          currentPage = 1;
          container.scrollTop = 1249;
          internal.rendition.location = makeLocation(1);
        }
      }),
    });
    internal.relocated = (loc) => {
      internal.applyRelocation(loc);
    };
    // Wire applyRelocation via a minimal open-like setup? Instead call jumpToPage with real pendingJumpOperation check
    internal.applyRelocation = (loc) => {
      const s = session as unknown as {
        pendingJumpOperation: { generation: number } | null;
        current: Location;
      };
      s.pendingJumpOperation = null;
      s.current = loc;
    };

    const ok = await session.jumpToPage(5);
    // Chapter 2 content origin = 1224 + 1 + 24 = 1249; page 5 = index 4 * 600 = 2400 -> 3649
    expect(scrollToCalls).toEqual([{ left: 0, top: 1249 + 2400, silent: true }]);
    expect(container.scrollTop).toBe(3649);
    expect(moveToSpy).not.toHaveBeenCalled();
    expect(ok).toBe(true);
    expect(session.hasPendingUserNavigation()).toBe(false);

    // Also verify jumpToPercentage scrolls within Chapter 2 and settles pending navigation
    scrollToCalls.length = 0;
    const pctOk = await session.jumpToPercentage(0.8);
    expect(pctOk).toBe(true);
    expect(scrollToCalls.length).toBeGreaterThan(0);
    expect(session.hasPendingUserNavigation()).toBe(false);

    session.destroy();
  });

  it('restores Kavita XPath positions on Chapter 3 and Chapter 6 without divider-drift rejection', async () => {
    const harness = createContinuousHarness({
      sectionCount: 6,
      sectionHeight: 1200,
      viewportHeight: 600,
      withDividers: true,
    });
    try {
      // Chapter 3 (spine index 2)
      await harness.manager.display(harness.sections[2]!);
      const ch3Locations = harness.manager.scrolledLocation();
      expect(ch3Locations[0]?.index).toBe(2);
      expect(ch3Locations[0]?.href).toBe('chapter-3.xhtml');

      await harness.manager.display(harness.sections[2]!, 'epubcfi(/6/6!@280)');
      const ch3Target = harness.manager.scrolledLocation();
      expect(ch3Target[0]?.index).toBe(2);
      expect(ch3Target[0]?.mapping).toEqual({
        start: 'epubcfi(/6/6!@280)',
        end: 'epubcfi(/6/6!@880)',
      });

      // Chapter 6 (spine index 5)
      await harness.manager.display(harness.sections[5]!);
      const ch6Locations = harness.manager.scrolledLocation();
      expect(ch6Locations[0]?.index).toBe(5);
      expect(ch6Locations[0]?.href).toBe('chapter-6.xhtml');

      await harness.manager.display(harness.sections[5]!, 'epubcfi(/6/12!@410)');
      const ch6Target = harness.manager.scrolledLocation();
      expect(ch6Target[0]?.index).toBe(5);
      expect(ch6Target[0]?.mapping).toEqual({
        start: 'epubcfi(/6/12!@410)',
        end: 'epubcfi(/6/12!@1010)',
      });
    } finally {
      harness.cleanup();
    }
  });

  it('scrolls horizontally for vertical-rl scrolled books and returns false at horizontal boundaries', () => {
    const session = new ReaderSession('book.epub');
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 2400 });
    container.scrollLeft = 0;
    container.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object' && options !== null && typeof options.left === 'number') {
        container.scrollLeft = options.left;
      }
    }) as typeof container.scrollTo;

    const reportLocation = vi.fn(() => Promise.resolve());
    const internal = session as unknown as {
      appearance: typeof defaultAppearance;
      epubContainer: HTMLElement;
      appliedStageAxis: 'horizontal' | 'vertical';
      rendition: {
        reportLocation: typeof reportLocation;
        manager: {
          writingMode: string;
          settings: { direction: string; rtlScrollType: string };
        };
      };
      scrollContinuousBy: (direction: 'next' | 'previous') => boolean;
    };
    internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
    internal.epubContainer = container;
    internal.appliedStageAxis = 'vertical';
    internal.rendition = {
      reportLocation,
      manager: {
        writingMode: 'vertical-rl',
        settings: { direction: 'rtl', rtlScrollType: 'negative' },
      },
    };

    // Mid-chapter RTL horizontal scroll advances by -680px (85% of 800px)
    expect(internal.scrollContinuousBy('next')).toBe(true);
    expect(container.scrollLeft).toBe(-680);

    // At the RTL end boundary (-1600), next returns false so next() can turn spine sections
    container.scrollLeft = -1600;
    expect(internal.scrollContinuousBy('next')).toBe(false);

    // At the RTL start boundary (0), previous returns false so previous() can turn spine sections
    container.scrollLeft = 0;
    expect(internal.scrollContinuousBy('previous')).toBe(false);

    session.destroy();
  });

  it('gates atLinearEnd on horizontal scroll end for vertical-rl RTL scrolled books while leaving paginated mode unchanged', () => {
    const session = new ReaderSession('book.epub');
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 2400 });
    container.scrollLeft = -400;

    const reported: Array<{ atLinearEnd: boolean; percentage: number }> = [];
    const internal = session as unknown as {
      appearance: typeof defaultAppearance;
      epubContainer: HTMLElement;
      appliedStageAxis: 'horizontal' | 'vertical';
      rendition: {
        manager: {
          writingMode: string;
          settings: { direction: string; rtlScrollType: string };
        };
      };
      onLocation: (loc: { atLinearEnd: boolean; percentage: number }) => void;
      book: {
        navigation: { toc: [] };
        spine: { each: (cb: (s: { href: string; index: number; linear: string }) => void) => void };
      };
      reportLocation: (location: Location, origin: 'page') => void;
    };
    internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
    internal.epubContainer = container;
    internal.appliedStageAxis = 'vertical';
    internal.rendition = {
      manager: {
        writingMode: 'vertical-rl',
        settings: { direction: 'rtl', rtlScrollType: 'negative' },
      },
    };
    internal.onLocation = (loc) => reported.push(loc);
    internal.book = {
      navigation: { toc: [] },
      spine: {
        each: (cb) => {
          cb({ href: 'chapter-1.xhtml', index: 0, linear: 'yes' });
        },
      },
    };

    const endSectionLocation = {
      start: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/20/1:0)',
        displayed: { page: 3, total: 3 },
      },
      end: {
        href: 'chapter-1.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/20/1:50)',
        displayed: { page: 3, total: 3 },
      },
    } as unknown as Location;

    // Not physically at horizontal RTL end (-400 vs -1600): must NOT report atLinearEnd
    internal.reportLocation(endSectionLocation, 'page');
    expect(reported.at(-1)?.atLinearEnd).toBe(false);

    // Physically at horizontal RTL end (-1600): reports atLinearEnd = true
    container.scrollLeft = -1600;
    internal.reportLocation(endSectionLocation, 'page');
    expect(reported.at(-1)?.atLinearEnd).toBe(true);

    // Paginated mode still uses atSectionEnd directly regardless of scrolled container state
    container.scrollLeft = 0;
    internal.appearance = { ...defaultAppearance, flow: 'paginated' };
    internal.reportLocation(endSectionLocation, 'page');
    expect(reported.at(-1)?.atLinearEnd).toBe(true);

    session.destroy();
  });

  it('ports TurnleafContinuousViewManager onto createRendition and swaps renditions in-session while retaining listeners and searchHighlight', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const renderToCalls: Array<Record<string, unknown>> = [];
    const createdRenditions: Array<{
      destroy: ReturnType<typeof vi.fn>;
      display: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      off: ReturnType<typeof vi.fn>;
      hooks: {
        content: { register: ReturnType<typeof vi.fn> };
        unloaded: { register: ReturnType<typeof vi.fn> };
      };
      reportLocation: ReturnType<typeof vi.fn>;
    }> = [];
    const sections = [
      { href: 'ch1.xhtml', index: 0, linear: true },
      { href: 'ch2.xhtml', index: 1, linear: true },
    ];
    const makeLoc = (cfi: string, href = 'ch2.xhtml', index = 1): Location =>
      ({
        start: { href, index, cfi, displayed: { page: 1, total: 4 } },
        end: { href, index, cfi, displayed: { page: 1, total: 4 } },
      }) as unknown as Location;

    const session = new ReaderSession('book.epub');
    const internal = session as unknown as {
      book: Record<string, unknown>;
      spineSanitizerRegistered: boolean;
      spineSanitizerError: Error | null;
      installedSpineContentHook: unknown;
      installedSpineHookTask: unknown;
    };
    const sanitizerTask = vi.fn();
    const contentHook = {
      register: vi.fn(),
      list: () => [sanitizerTask],
      trigger: vi.fn(),
    };
    internal.spineSanitizerRegistered = true;
    internal.spineSanitizerError = null;
    internal.installedSpineContentHook = contentHook;
    internal.installedSpineHookTask = sanitizerTask;
    internal.book = {
      ready: Promise.resolve(),
      navigation: { toc: [] },
      loaded: {
        navigation: Promise.resolve({ toc: [] }),
        spine: Promise.resolve(),
        metadata: Promise.resolve({}),
        resources: Promise.resolve({}),
      },
      spine: {
        spineItems: sections,
        each: (cb: (s: (typeof sections)[number]) => void) => sections.forEach(cb),
        get: (target?: string | number) => {
          if (typeof target === 'number') return sections[target] ?? null;
          if (typeof target === 'string') {
            return (
              sections.find((s) => s.href === target || target.includes('/6/4')) ?? sections[0]
            );
          }
          return sections[0];
        },
        hooks: {
          content: contentHook,
        },
      },
      on: vi.fn(),
      off: vi.fn(),
      destroy: vi.fn(),
      renderTo: vi.fn((_target: HTMLElement, options: Record<string, unknown>) => {
        renderToCalls.push(options);
        const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const container = document.createElement('div');
        container.className = 'epub-container';
        Object.defineProperty(container, 'clientHeight', { value: 900, configurable: true });
        Object.defineProperty(container, 'scrollHeight', { value: 3600, configurable: true });
        Object.defineProperty(container, 'clientWidth', { value: 588, configurable: true });
        host.replaceChildren(container);

        const isScrolled = options.flow === 'scrolled';
        const mockView = {
          displayed: true,
          section: sections[1],
          element: document.createElement('div'),
          window: window,
          document: document,
        };
        const rendition = {
          started: Promise.resolve(),
          settings: { ...options },
          location: undefined as Location | undefined,
          manager: {
            isPaginated: !isScrolled,
            container,
            scrollTop: 0,
            scrollLeft: 0,
            settings: {
              ...options,
              axis: isScrolled ? 'vertical' : 'horizontal',
              direction: 'ltr',
            },
            layout: { delta: 588, width: 588, height: 900, divisor: isScrolled ? 1 : 2 },
            views: {
              length: 1,
              forEach: (cb: (view: typeof mockView) => void) => cb(mockView),
              all: () => [mockView],
              first: () => mockView,
            },
            moveTo: vi.fn(),
            updateLayout: vi.fn(),
            isRendered: () => true,
          },
          hooks: {
            content: { register: vi.fn(), list: () => [] },
            unloaded: { register: vi.fn() },
            render: { register: vi.fn() },
          },
          on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
            let set = listeners.get(event);
            if (!set) {
              set = new Set();
              listeners.set(event, set);
            }
            set.add(fn);
          }),
          off: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
            listeners.get(event)?.delete(fn);
          }),
          display: vi.fn(async (targetArg?: string) => {
            const loc = makeLoc(targetArg ?? 'epubcfi(/6/4!/4/6/1:10)');
            rendition.location = loc;
            for (const fn of [...(listeners.get('relocated') ?? [])]) fn(loc);
            return loc;
          }),
          resize: vi.fn(),
          spread: vi.fn(),
          destroy: vi.fn(),
          themes: {
            default: vi.fn(),
            override: vi.fn(),
            register: vi.fn(),
            select: vi.fn(),
          },
          annotations: {
            highlight: vi.fn(),
            remove: vi.fn(),
            add: vi.fn(),
          },
          getContents: vi.fn(() => []),
          currentLocation: vi.fn(() => rendition.location),
          reportLocation: vi.fn(async () => {
            const loc = rendition.location ?? makeLoc('epubcfi(/6/4!/4/6/1:10)');
            for (const fn of [...(listeners.get('relocated') ?? [])]) fn(loc);
            return loc;
          }),
          views: () => ({ forEach: vi.fn() }),
        };
        createdRenditions.push(rendition);
        return rendition;
      }),
    };

    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/6/1:10)',
        null,
        null,
        { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
      );

      expect(renderToCalls).toHaveLength(1);
      expect(renderToCalls[0]).toMatchObject({
        manager: 'default',
        flow: 'paginated',
        spread: 'auto',
      });
      session.setSearchHighlight('epubcfi(/6/4!/4/6/1:10)');

      // Swap in-session to scrolled: must construct TurnleafContinuousViewManager and reattach listeners
      session.applyAppearance({ ...defaultAppearance, fontSize: 18, margin: 24, flow: 'scrolled' });
      await vi.waitFor(() => expect(renderToCalls).toHaveLength(2));

      expect(createdRenditions[0]!.destroy).toHaveBeenCalledTimes(1);
      expect(renderToCalls[1]).toMatchObject({
        manager: TurnleafContinuousViewManager,
        flow: 'scrolled',
        spread: 'none',
        width: 588,
      });

      const scrolledRendition = createdRenditions[1]!;
      await vi.waitFor(() =>
        expect(scrolledRendition.display).toHaveBeenCalledWith('epubcfi(/6/4!/4/6/1:10)'),
      );
      expect(scrolledRendition.on).toHaveBeenCalledWith('relocated', expect.any(Function));
      expect(scrolledRendition.on).toHaveBeenCalledWith('click', expect.any(Function));
      expect(scrolledRendition.hooks.content.register.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(session.getSearchHighlight()).toBe('epubcfi(/6/4!/4/6/1:10)');

      // Swap back to paginated in-session
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'paginated',
      });
      await vi.waitFor(() => expect(renderToCalls).toHaveLength(3));
      expect(scrolledRendition.destroy).toHaveBeenCalledTimes(1);
      expect(renderToCalls[2]).toMatchObject({
        manager: 'default',
        flow: 'paginated',
        spread: 'auto',
      });
      expect(session.getSearchHighlight()).toBe('epubcfi(/6/4!/4/6/1:10)');
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('debounces scrolled location reporting until scrollend or settle timer on both vertical and horizontal axes', () => {
    vi.useFakeTimers();
    try {
      const session = new ReaderSession('book.epub');
      const container = document.createElement('div');
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 2400 });
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 2400 });
      container.scrollTop = 0;
      container.scrollLeft = 0;
      container.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
        if (typeof options === 'object' && options !== null) {
          if (typeof options.top === 'number') container.scrollTop = options.top;
          if (typeof options.left === 'number') container.scrollLeft = options.left;
        }
      }) as typeof container.scrollTo;

      const reportLocation = vi.fn(() => Promise.resolve());
      const internal = session as unknown as {
        appearance: typeof defaultAppearance;
        epubContainer: HTMLElement;
        appliedStageAxis: 'horizontal' | 'vertical';
        rendition: {
          reportLocation: typeof reportLocation;
          manager: {
            writingMode?: string;
            settings: { direction: string; rtlScrollType?: string };
          };
        };
        scrollContinuousBy: (direction: 'next' | 'previous') => boolean;
      };
      internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
      internal.epubContainer = container;
      internal.appliedStageAxis = 'horizontal';
      internal.rendition = {
        reportLocation,
        manager: {
          settings: { direction: 'ltr' },
        },
      };

      // Vertical scroll defers reportLocation until scrollend
      expect(internal.scrollContinuousBy('next')).toBe(true);
      expect(container.scrollTop).toBe(510);
      expect(reportLocation).not.toHaveBeenCalled();

      container.dispatchEvent(new Event('scrollend'));
      expect(reportLocation).toHaveBeenCalledTimes(1);

      // Vertical boundary returns false so next() falls through to spine turn
      container.scrollTop = 1800;
      expect(internal.scrollContinuousBy('next')).toBe(false);

      // Horizontal vertical-rl scroll defers reportLocation and settles via fallback timer
      reportLocation.mockClear();
      internal.appliedStageAxis = 'vertical';
      internal.rendition.manager.writingMode = 'vertical-rl';
      internal.rendition.manager.settings = { direction: 'rtl', rtlScrollType: 'negative' };
      container.scrollLeft = 0;

      expect(internal.scrollContinuousBy('next')).toBe(true);
      expect(container.scrollLeft).toBe(-680);
      expect(reportLocation).not.toHaveBeenCalled();

      vi.advanceTimersByTime(160);
      expect(reportLocation).toHaveBeenCalledTimes(1);

      session.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles section-relative jumps and physical-end completion in horizontal RTL, vertical-lr, and vertical-rl (negative/default/reverse) books', async () => {
    // 1. Horizontal-tb RTL (Arabic/Hebrew): vertical scroll axis, RTL inline direction
    {
      const session = new ReaderSession('rtl-horizontal.epub');
      const container = document.createElement('div');
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 4200 });
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 588 });
      container.scrollTop = 1200;

      const ch1El = document.createElement('div');
      Object.defineProperty(ch1El, 'offsetTop', { configurable: true, value: 0 });
      const ch2El = document.createElement('div');
      Object.defineProperty(ch2El, 'offsetTop', { configurable: true, value: 1200 });
      container.append(ch1El, ch2El);

      const reported: Array<{ pageIndex: number; pageCount: number; atLinearEnd: boolean }> = [];
      const makeLoc = (page: number): Location =>
        ({
          start: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: `epubcfi(/6/4!/4/${page * 2}/1:0)`,
            displayed: { page, total: 5 },
          },
          end: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: `epubcfi(/6/4!/4/${page * 2}/1:20)`,
            displayed: { page, total: 5 },
          },
        }) as unknown as Location;

      const internal = session as unknown as {
        appearance: typeof defaultAppearance;
        epubContainer: HTMLElement;
        current: Location;
        onLocation: (loc: { pageIndex: number; pageCount: number; atLinearEnd: boolean }) => void;
        assertSpineSanitizerReady: () => void;
        book: {
          navigation: { toc: [] };
          spine: {
            each: (cb: (s: { href: string; index: number; linear: string }) => void) => void;
          };
        };
        rendition: {
          location: Location;
          currentLocation: () => Location;
          reportLocation: () => Promise<void>;
          getContents: () => [];
          manager: {
            isPaginated: boolean;
            container: HTMLElement;
            scrollTop: number;
            scrollLeft: number;
            settings: { axis: string; direction: string };
            layout: { delta: number; width: number; height: number };
            views: {
              length: number;
              first: () => unknown;
              forEach: (cb: (v: unknown) => void) => void;
            };
          };
          off: ReturnType<typeof vi.fn>;
          destroy: ReturnType<typeof vi.fn>;
        };
        relocated: (loc: Location) => void;
        reportLocation: (loc: Location, origin: 'page') => void;
      };
      const views = [
        {
          displayed: true,
          element: ch1El,
          section: { href: 'ch1.xhtml', index: 0 },
          height: () => 1200,
        },
        {
          displayed: true,
          element: ch2El,
          section: { href: 'ch2.xhtml', index: 1 },
          height: () => 3000,
        },
      ];
      internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
      internal.assertSpineSanitizerReady = () => {};
      internal.epubContainer = container;
      internal.current = makeLoc(1);
      internal.onLocation = (loc) => reported.push(loc);
      internal.book = {
        navigation: { toc: [] },
        spine: {
          each: (cb) => {
            cb({ href: 'ch1.xhtml', index: 0, linear: 'yes' });
            cb({ href: 'ch2.xhtml', index: 1, linear: 'yes' });
          },
        },
      };
      internal.rendition = {
        location: makeLoc(1),
        currentLocation: () => makeLoc(1),
        reportLocation: async () => {
          internal.reportLocation(makeLoc(1), 'page');
        },
        getContents: () => [],
        manager: {
          isPaginated: false,
          container,
          scrollTop: 1200,
          scrollLeft: 0,
          settings: { axis: 'vertical', direction: 'rtl' },
          layout: { delta: 588, width: 588, height: 600 },
          views: { length: 2, first: () => views[0], forEach: (cb) => views.forEach(cb) },
        },
        off: vi.fn(),
        destroy: vi.fn(),
      };
      internal.relocated = (loc) => internal.reportLocation(loc, 'page');

      // Jump to page 4 (index 3) of ch2: 1200 + 3 * 600 = 3000 (not yet at bottom 3600)
      expect(await session.jumpToPage(4)).toBe(true);
      expect(container.scrollTop).toBe(3000);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 3, pageCount: 5, atLinearEnd: false });

      // Jump to page 5 (index 4) of ch2: 1200 + 4 * 600 = 3600 (physical bottom)
      expect(await session.jumpToPage(5)).toBe(true);
      expect(container.scrollTop).toBe(3600);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 4, pageCount: 5, atLinearEnd: true });
      session.destroy();
    }

    // 2. Vertical-rl RTL across all three rtlScrollType conventions ('negative', 'default', 'reverse')
    // Multi-view container: scrollWidth = 5000, clientWidth = 600 (maxScroll = 4400)
    // Ch1 (width 2000) is at DOM left [3000, 5000]; Ch2 (width 3000, 5 pages) is at DOM left [0, 3000]
    for (const rtlScrollType of ['negative', 'default', 'reverse'] as const) {
      const session = new ReaderSession(`vertical-rl-${rtlScrollType}.epub`);
      const container = document.createElement('div');
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 5000 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
      // Start at page 1 of Ch2 (viewportLeft = 2400)
      container.scrollLeft =
        rtlScrollType === 'negative' ? -2000 : rtlScrollType === 'default' ? 2400 : 2000;

      const ch1El = document.createElement('div');
      Object.defineProperty(ch1El, 'offsetLeft', { configurable: true, value: 3000 });
      const ch2El = document.createElement('div');
      Object.defineProperty(ch2El, 'offsetLeft', { configurable: true, value: 0 });
      container.append(ch2El, ch1El);

      const reported: Array<{ pageIndex: number; pageCount: number; atLinearEnd: boolean }> = [];
      const makeLoc = (): Location =>
        ({
          start: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            displayed: { page: 1, total: 5 },
          },
          end: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: 'epubcfi(/6/4!/4/10/1:0)',
            displayed: { page: 5, total: 5 },
          },
        }) as unknown as Location;

      const internal = session as unknown as {
        appearance: typeof defaultAppearance;
        epubContainer: HTMLElement;
        appliedStageAxis: 'horizontal' | 'vertical';
        current: Location;
        onLocation: (loc: { pageIndex: number; pageCount: number; atLinearEnd: boolean }) => void;
        assertSpineSanitizerReady: () => void;
        book: {
          navigation: { toc: [] };
          spine: {
            each: (cb: (s: { href: string; index: number; linear: string }) => void) => void;
          };
        };
        rendition: {
          location: Location;
          currentLocation: () => Location;
          reportLocation: () => Promise<void>;
          getContents: () => [];
          manager: {
            isPaginated: boolean;
            container: HTMLElement;
            writingMode: string;
            scrollTop: number;
            scrollLeft: number;
            settings: { axis: string; direction: string; rtlScrollType: string };
            layout: { delta: number; width: number; height: number };
            views: {
              length: number;
              first: () => unknown;
              forEach: (cb: (v: unknown) => void) => void;
            };
          };
          off: ReturnType<typeof vi.fn>;
          destroy: ReturnType<typeof vi.fn>;
        };
        relocated: (loc: Location) => void;
        reportLocation: (loc: Location, origin: 'page') => void;
      };
      const views = [
        {
          displayed: true,
          element: ch1El,
          section: { href: 'ch1.xhtml', index: 0 },
          width: () => 2000,
        },
        {
          displayed: true,
          element: ch2El,
          section: { href: 'ch2.xhtml', index: 1 },
          width: () => 3000,
        },
      ];
      internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
      internal.assertSpineSanitizerReady = () => {};
      internal.epubContainer = container;
      internal.appliedStageAxis = 'vertical';
      internal.current = makeLoc();
      internal.onLocation = (loc) => reported.push(loc);
      internal.book = {
        navigation: { toc: [] },
        spine: {
          each: (cb) => {
            cb({ href: 'ch1.xhtml', index: 0, linear: 'yes' });
            cb({ href: 'ch2.xhtml', index: 1, linear: 'yes' });
          },
        },
      };
      internal.rendition = {
        location: makeLoc(),
        currentLocation: () => makeLoc(),
        reportLocation: async () => {
          internal.reportLocation(makeLoc(), 'page');
        },
        getContents: () => [],
        manager: {
          isPaginated: false,
          container,
          writingMode: 'vertical-rl',
          scrollTop: 0,
          scrollLeft: container.scrollLeft,
          settings: { axis: 'horizontal', direction: 'rtl', rtlScrollType },
          layout: { delta: 600, width: 600, height: 800 },
          views: { length: 2, first: () => views[0], forEach: (cb) => views.forEach(cb) },
        },
        off: vi.fn(),
        destroy: vi.fn(),
      };
      internal.relocated = (loc) => internal.reportLocation(loc, 'page');

      // Jump to page 3 (0-indexed 2) of Ch2: desiredViewportLeft = 1200
      expect(await session.jumpToPage(3)).toBe(true);
      const expectedMidLeft =
        rtlScrollType === 'negative' ? -3200 : rtlScrollType === 'default' ? 1200 : 3200;
      expect(container.scrollLeft).toBe(expectedMidLeft);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 2, pageCount: 5, atLinearEnd: false });

      // Jump to page 5 (0-indexed 4, physical end) of Ch2: desiredViewportLeft = 0
      expect(await session.jumpToPage(5)).toBe(true);
      const expectedEndLeft =
        rtlScrollType === 'negative' ? -4400 : rtlScrollType === 'default' ? 0 : 4400;
      expect(container.scrollLeft).toBe(expectedEndLeft);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 4, pageCount: 5, atLinearEnd: true });
      session.destroy();
    }

    // 3. Vertical-lr LTR: horizontal scroll axis, LTR progression
    {
      const session = new ReaderSession('vertical-lr.epub');
      const container = document.createElement('div');
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 4200 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
      container.scrollLeft = 1200;

      const ch1El = document.createElement('div');
      Object.defineProperty(ch1El, 'offsetLeft', { configurable: true, value: 0 });
      const ch2El = document.createElement('div');
      Object.defineProperty(ch2El, 'offsetLeft', { configurable: true, value: 1200 });
      container.append(ch1El, ch2El);

      const reported: Array<{ pageIndex: number; pageCount: number; atLinearEnd: boolean }> = [];
      const makeLoc = (): Location =>
        ({
          start: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            displayed: { page: 1, total: 5 },
          },
          end: {
            href: 'ch2.xhtml',
            index: 1,
            cfi: 'epubcfi(/6/4!/4/10/1:0)',
            displayed: { page: 5, total: 5 },
          },
        }) as unknown as Location;

      const internal = session as unknown as {
        appearance: typeof defaultAppearance;
        epubContainer: HTMLElement;
        appliedStageAxis: 'horizontal' | 'vertical';
        current: Location;
        onLocation: (loc: { pageIndex: number; pageCount: number; atLinearEnd: boolean }) => void;
        assertSpineSanitizerReady: () => void;
        book: {
          navigation: { toc: [] };
          spine: {
            each: (cb: (s: { href: string; index: number; linear: string }) => void) => void;
          };
        };
        rendition: {
          location: Location;
          currentLocation: () => Location;
          reportLocation: () => Promise<void>;
          getContents: () => [];
          manager: {
            isPaginated: boolean;
            container: HTMLElement;
            writingMode: string;
            scrollTop: number;
            scrollLeft: number;
            settings: { axis: string; direction: string };
            layout: { delta: number; width: number; height: number };
            views: {
              length: number;
              first: () => unknown;
              forEach: (cb: (v: unknown) => void) => void;
            };
          };
          off: ReturnType<typeof vi.fn>;
          destroy: ReturnType<typeof vi.fn>;
        };
        relocated: (loc: Location) => void;
        reportLocation: (loc: Location, origin: 'page') => void;
      };
      const views = [
        {
          displayed: true,
          element: ch1El,
          section: { href: 'ch1.xhtml', index: 0 },
          width: () => 1200,
        },
        {
          displayed: true,
          element: ch2El,
          section: { href: 'ch2.xhtml', index: 1 },
          width: () => 3000,
        },
      ];
      internal.appearance = { ...defaultAppearance, flow: 'scrolled' };
      internal.assertSpineSanitizerReady = () => {};
      internal.epubContainer = container;
      internal.appliedStageAxis = 'vertical';
      internal.current = makeLoc();
      internal.onLocation = (loc) => reported.push(loc);
      internal.book = {
        navigation: { toc: [] },
        spine: {
          each: (cb) => {
            cb({ href: 'ch1.xhtml', index: 0, linear: 'yes' });
            cb({ href: 'ch2.xhtml', index: 1, linear: 'yes' });
          },
        },
      };
      internal.rendition = {
        location: makeLoc(),
        currentLocation: () => makeLoc(),
        reportLocation: async () => {
          internal.reportLocation(makeLoc(), 'page');
        },
        getContents: () => [],
        manager: {
          isPaginated: false,
          container,
          writingMode: 'vertical-lr',
          scrollTop: 0,
          scrollLeft: 1200,
          settings: { axis: 'horizontal', direction: 'ltr' },
          layout: { delta: 600, width: 600, height: 800 },
          views: { length: 2, first: () => views[0], forEach: (cb) => views.forEach(cb) },
        },
        off: vi.fn(),
        destroy: vi.fn(),
      };
      internal.relocated = (loc) => internal.reportLocation(loc, 'page');

      // Jump to page 4 (index 3) of Ch2: 1200 + 3 * 600 = 3000 (not yet at end 3600)
      expect(await session.jumpToPage(4)).toBe(true);
      expect(container.scrollLeft).toBe(3000);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 3, pageCount: 5, atLinearEnd: false });

      // Jump to page 5 (index 4, physical end): 1200 + 4 * 600 = 3600
      expect(await session.jumpToPage(5)).toBe(true);
      expect(container.scrollLeft).toBe(3600);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 4, pageCount: 5, atLinearEnd: true });
      session.destroy();
    }
  });
});
