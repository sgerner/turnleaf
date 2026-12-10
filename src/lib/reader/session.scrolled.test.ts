// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Location } from 'epubjs';
import { defaultAppearance } from './appearance';

interface MockView {
  displayed: boolean;
  element: HTMLElement;
  section: { href: string; index: number };
  contents: {
    document: Document;
    window: Window;
    addStylesheetCss: ReturnType<typeof vi.fn>;
  };
  width: () => number;
  height: () => number;
  expand: ReturnType<typeof vi.fn>;
  pane: { render: ReturnType<typeof vi.fn> };
}

interface MockRendition {
  started: Promise<void>;
  settings: Record<string, unknown>;
  location?: Location;
  manager: {
    isPaginated: boolean;
    container: HTMLElement;
    scrollTop: number;
    settings: Record<string, unknown>;
    layout: { delta: number; height: number; divisor: number };
    views: {
      length: number;
      forEach: (cb: (view: MockView) => void) => void;
      first: () => MockView | undefined;
    };
    moveTo: ReturnType<typeof vi.fn>;
    updateLayout: ReturnType<typeof vi.fn>;
    isRendered: () => boolean;
  };
  hooks: {
    content: { register: ReturnType<typeof vi.fn>; list: () => unknown[] };
    unloaded: { register: ReturnType<typeof vi.fn> };
    render: { register: ReturnType<typeof vi.fn> };
  };
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  display: ReturnType<typeof vi.fn>;
  next: ReturnType<typeof vi.fn>;
  prev: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  spread: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  currentLocation: ReturnType<typeof vi.fn>;
  reportLocation: ReturnType<typeof vi.fn>;
  getRange: ReturnType<typeof vi.fn>;
  views: () => { forEach: (cb: (view: MockView) => void) => void };
  _emit: (event: string, ...args: unknown[]) => void;
}

const harness = vi.hoisted(() => {
  const sections = [
    { href: 'ch1.xhtml', index: 0, linear: true },
    { href: 'ch2.xhtml', index: 1, linear: true },
    { href: 'ch3.xhtml', index: 2, linear: true },
  ];
  let activeSectionIndex = 0;
  let displayedPage = 1;
  let displayedTotal = 5;
  let renditions: MockRendition[] = [];
  let renderToCalls: Array<{ target: HTMLElement; options: Record<string, unknown> }> = [];
  const spineContentHookTasks: unknown[] = [];
  let currentContainer: HTMLElement | null = null;
  let currentViews: MockView[] = [];

  function makeLocation(sectionIndex: number, page: number, total: number): Location {
    const sec = sections[sectionIndex] ?? sections[0]!;
    const cfi = `epubcfi(/6/${(sectionIndex + 1) * 2}!/4/${page * 2}/1:0)`;
    return {
      start: {
        href: sec.href,
        index: sec.index,
        cfi,
        displayed: { page, total },
      },
      end: {
        href: sec.href,
        index: sec.index,
        cfi,
        displayed: { page, total },
      },
    } as unknown as Location;
  }

  function createMockRendition(
    target: HTMLElement,
    options: Record<string, unknown>,
  ): MockRendition {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const contentHooks: Array<(contents: unknown) => void> = [];
    const container =
      currentContainer ??
      (() => {
        const el = document.createElement('div');
        el.className = 'epub-container';
        Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
        Object.defineProperty(el, 'scrollHeight', { value: 3000, configurable: true });
        Object.defineProperty(el, 'clientWidth', { value: 588, configurable: true });
        el.scrollTop = 0;
        el.scrollLeft = 0;
        target.appendChild(el);
        return el;
      })();

    const isScrolled = options.flow === 'scrolled';
    const rendition: MockRendition = {
      started: Promise.resolve(),
      settings: { ...options },
      manager: {
        isPaginated: !isScrolled,
        container,
        scrollTop: 0,
        settings: {
          ...options,
          axis: isScrolled ? 'vertical' : 'horizontal',
          direction: 'ltr',
        },
        layout: { delta: 588, height: 600, divisor: isScrolled ? 1 : 2 },
        views: {
          get length() {
            return currentViews.length;
          },
          forEach(cb) {
            currentViews.forEach(cb);
          },
          first() {
            return currentViews[0];
          },
        },
        moveTo: vi.fn(),
        updateLayout: vi.fn(),
        isRendered: () => true,
      },
      hooks: {
        content: {
          register: vi.fn((fn: (contents: unknown) => void) => {
            contentHooks.push(fn);
          }),
          list: () => contentHooks,
        },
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
        if (typeof targetArg === 'string') {
          const idxByHref = sections.findIndex((s) => s.href === targetArg);
          if (idxByHref >= 0) {
            activeSectionIndex = idxByHref;
            displayedPage = 1;
          } else {
            const match = targetArg.match(/\/6\/(\d+)!/);
            if (match) {
              activeSectionIndex = Math.max(0, Number(match[1]) / 2 - 1);
            }
          }
        }
        const loc = makeLocation(activeSectionIndex, displayedPage, displayedTotal);
        rendition.location = loc;
        if (currentViews.length === 0) {
          const sec = sections[activeSectionIndex] ?? sections[0]!;
          const el = document.createElement('div');
          container.appendChild(el);
          currentViews = [
            {
              displayed: true,
              element: el,
              section: { href: sec.href, index: sec.index },
              contents: { document, window, addStylesheetCss: vi.fn() },
              width: () => 588,
              height: () => 1800,
              expand: vi.fn(),
              pane: { render: vi.fn() },
            },
          ];
        }
        for (const view of currentViews) {
          rendition._emit('rendered', view.section, view);
        }
        rendition._emit('relocated', loc);
        return loc;
      }),
      next: vi.fn(async () => {
        if (!isScrolled && activeSectionIndex < sections.length - 1) {
          activeSectionIndex += 1;
        }
        const loc = makeLocation(activeSectionIndex, displayedPage, displayedTotal);
        rendition.location = loc;
        rendition._emit('relocated', loc);
      }),
      prev: vi.fn(async () => {
        if (!isScrolled && activeSectionIndex > 0) {
          activeSectionIndex -= 1;
        }
        const loc = makeLocation(activeSectionIndex, displayedPage, displayedTotal);
        rendition.location = loc;
        rendition._emit('relocated', loc);
      }),
      resize: vi.fn(),
      spread: vi.fn((mode: string, min?: number) => {
        rendition.settings.spread = mode;
        rendition.manager.settings.spread = mode;
        if (min !== undefined) {
          rendition.settings.minSpreadWidth = min;
          rendition.manager.settings.minSpreadWidth = min;
        }
      }),
      destroy: vi.fn(),
      currentLocation: vi.fn(() => makeLocation(activeSectionIndex, displayedPage, displayedTotal)),
      reportLocation: vi.fn(async () => {
        const loc = makeLocation(activeSectionIndex, displayedPage, displayedTotal);
        rendition.location = loc;
        rendition._emit('relocated', loc);
        return loc;
      }),
      getRange: vi.fn(() => {
        const range = document.createRange();
        return range;
      }),
      views: () => ({
        forEach(cb: (view: MockView) => void) {
          currentViews.forEach(cb);
        },
      }),
      _emit(event: string, ...args: unknown[]) {
        for (const fn of [...(listeners.get(event) ?? [])]) {
          fn(...args);
        }
      },
    };
    return rendition;
  }

  const createSpineHooks = () => ({
    content: {
      register: vi.fn((task: unknown) => {
        spineContentHookTasks.push(task);
      }),
      deregister: vi.fn((task: unknown) => {
        const idx = spineContentHookTasks.indexOf(task);
        if (idx >= 0) spineContentHookTasks.splice(idx, 1);
      }),
      list: () => spineContentHookTasks,
      trigger: vi.fn(),
    },
  });

  const mockBook = {
    ready: Promise.resolve(),
    navigation: { toc: [] as unknown[] },
    loaded: {
      navigation: Promise.resolve({ toc: [] }),
      spine: Promise.resolve(),
      metadata: Promise.resolve({}),
      resources: Promise.resolve({}),
    },
    spine: {
      spineItems: sections,
      each(cb: (section: (typeof sections)[number]) => void) {
        sections.forEach(cb);
      },
      hooks: createSpineHooks(),
    },
    on: vi.fn(),
    off: vi.fn(),
    destroy: vi.fn(),
    renderTo: vi.fn((target: HTMLElement, options: Record<string, unknown>) => {
      renderToCalls.push({ target, options });
      const r = createMockRendition(target, options);
      renditions.push(r);
      return r;
    }),
  };

  return {
    sections,
    mockBook,
    get renditions() {
      return renditions;
    },
    get renderToCalls() {
      return renderToCalls;
    },
    setContainer(el: HTMLElement | null) {
      currentContainer = el;
    },
    setViews(views: MockView[]) {
      currentViews = views;
    },
    setActiveSectionIndex(idx: number) {
      activeSectionIndex = idx;
    },
    setDisplayed(page: number, total: number) {
      displayedPage = page;
      displayedTotal = total;
    },
    reset() {
      activeSectionIndex = 0;
      displayedPage = 1;
      displayedTotal = 5;
      renditions = [];
      renderToCalls = [];
      spineContentHookTasks.length = 0;
      currentContainer = null;
      currentViews = [];
      mockBook.spine.hooks = createSpineHooks();
      mockBook.renderTo.mockClear();
    },
  };
});

vi.mock('epubjs', () => ({
  default: vi.fn(() => harness.mockBook),
}));

import { ReaderSession, resolveReaderPaginationLayout } from './session';

describe('Continuous scroll layout, navigation, and in-session rendition swap', () => {
  beforeEach(() => {
    harness.reset();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces 588px single-column stageWidth and spread none on 1024x768 and 1280x900 viewports in scrolled mode', () => {
    const scrolledAppearance = {
      ...defaultAppearance,
      fontSize: 18,
      margin: 24,
      flow: 'scrolled' as const,
    };
    const tablet = resolveReaderPaginationLayout(1024, 768, scrolledAppearance, 'horizontal');
    expect(tablet).toMatchObject({
      columns: 1,
      spread: 'none',
      gap: 48,
      stageWidth: 588,
      stageHeight: 768,
    });
    expect(tablet.minSpreadWidth).toBeGreaterThan(1024);

    const desktop = resolveReaderPaginationLayout(1280, 900, scrolledAppearance, 'horizontal');
    expect(desktop).toMatchObject({
      columns: 1,
      spread: 'none',
      gap: 48,
      stageWidth: 588,
      stageHeight: 900,
    });
    expect(desktop.minSpreadWidth).toBeGreaterThan(1280);

    // Paginated mode retains 2-column spreads on wide viewports
    const paginated = resolveReaderPaginationLayout(
      1280,
      900,
      { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
      'horizontal',
    );
    expect(paginated.columns).toBe(2);
    expect(paginated.stageWidth).toBe(1176);
  });

  it('opens scrolled horizontal chapters at 588px with spread none and keeps spread none after horizontal-tb layout sync', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        null,
        null,
        null,
        { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'scrolled' },
        vi.fn(),
        vi.fn(),
      );

      expect(harness.renderToCalls[0]?.options).toMatchObject({
        width: 588,
        height: 900,
        manager: 'continuous',
        flow: 'scrolled',
        spread: 'none',
        allowScriptedContent: false,
      });

      const rendition = harness.renditions[0]!;
      rendition.manager.layout.divisor = 2;

      // Applying a margin/font update in scrolled mode must keep spread: 'none'
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        lineHeight: 1.8,
        flow: 'scrolled',
      });
      expect(rendition.settings.spread).toBe('none');
      expect(rendition.manager.settings.spread).toBe('none');
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('scrolls .epub-container vertically on jumpToPage and jumpToPercentage and derives pageIndex from vertical scroll offset', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1024, 768));
    const container = document.createElement('div');
    container.className = 'epub-container';
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(container, 'scrollHeight', { value: 5000, configurable: true });
    Object.defineProperty(container, 'clientWidth', { value: 588, configurable: true });
    container.scrollTop = 0;
    container.scrollLeft = 0;

    // Simulate two mounted chapter views: ch1 at top=0 (height 1200), ch2 at top=1200 (height 3000)
    const ch1El = document.createElement('div');
    Object.defineProperty(ch1El, 'offsetTop', { value: 0, configurable: true });
    const ch2El = document.createElement('div');
    Object.defineProperty(ch2El, 'offsetTop', { value: 1200, configurable: true });
    container.appendChild(ch1El);
    container.appendChild(ch2El);
    host.appendChild(container);
    document.body.appendChild(host);

    harness.setContainer(container);
    harness.setViews([
      {
        displayed: true,
        element: ch1El,
        section: { href: 'ch1.xhtml', index: 0 },
        contents: { document, window, addStylesheetCss: vi.fn() },
        width: () => 588,
        height: () => 1200,
        expand: vi.fn(),
        pane: { render: vi.fn() },
      },
      {
        displayed: true,
        element: ch2El,
        section: { href: 'ch2.xhtml', index: 1 },
        contents: { document, window, addStylesheetCss: vi.fn() },
        width: () => 588,
        height: () => 3000,
        expand: vi.fn(),
        pane: { render: vi.fn() },
      },
    ]);
    harness.setActiveSectionIndex(1);
    harness.setDisplayed(1, 5);

    const reported: Array<{ pageIndex: number; pageCount: number; href: string }> = [];
    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/2/1:0)',
        null,
        null,
        { ...defaultAppearance, flow: 'scrolled' },
        (loc) => {
          reported.push({ pageIndex: loc.pageIndex, pageCount: loc.pageCount, href: loc.href });
        },
        vi.fn(),
      );

      // Jump to page 4 (0-indexed pageIndex 3) in ch2 (viewTop = 1200, pageHeight = 600 -> scrollTop = 1200 + 1800 = 3000)
      const jumped = await session.jumpToPage(4);
      expect(jumped).toBe(true);
      expect(container.scrollTop).toBe(3000);
      expect(container.scrollLeft).toBe(0);
      expect(reported.at(-1)).toMatchObject({ pageIndex: 3, pageCount: 5, href: 'ch2.xhtml' });
      expect(harness.renditions[0]!.manager.moveTo).not.toHaveBeenCalled();

      // Jump via percentage into ch2 (~50% of 3-chapter book -> middle of ch2)
      const pctJumped = await session.jumpToPercentage(0.5);
      expect(pctJumped).toBe(true);
      expect(container.scrollTop).toBe(1200 + 2 * 600);
      expect(reported.at(-1)?.pageIndex).toBe(2);
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('defers reportLocation until scroll settles mid-chapter and navigates across spine sections at scroll boundaries', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1024, 768));
    const container = document.createElement('div');
    container.className = 'epub-container';
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(container, 'scrollHeight', { value: 1800, configurable: true });
    container.scrollTop = 0;
    container.scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
      if (typeof options === 'object' && options !== null && typeof options.top === 'number') {
        container.scrollTop = options.top;
      } else if (typeof y === 'number') {
        container.scrollTop = y;
      }
    }) as typeof container.scrollTo;
    host.appendChild(container);
    document.body.appendChild(host);
    harness.setContainer(container);
    harness.setActiveSectionIndex(1);

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/2/1:0)',
        null,
        null,
        { ...defaultAppearance, flow: 'scrolled' },
        vi.fn(),
        vi.fn(),
      );

      const rendition = harness.renditions[0]!;
      const reportLocationSpy = vi.spyOn(rendition, 'reportLocation');

      // Mid-chapter next() scrolls by 85% viewport height without synchronous reportLocation
      await session.next();
      expect(container.scrollTop).toBe(510);
      expect(reportLocationSpy).not.toHaveBeenCalled();

      // Dispatching scrollend triggers settled reportLocation once
      container.dispatchEvent(new Event('scrollend'));
      expect(reportLocationSpy).toHaveBeenCalledTimes(1);

      // At bottom boundary (scrollTop === maxTop = 1200), next() falls through to turnByDirection -> ch3.xhtml
      container.scrollTop = 1200;
      rendition.display.mockClear();
      await session.next();
      expect(rendition.display).toHaveBeenCalledWith('ch3.xhtml');

      // At top boundary (scrollTop === 0), previous() falls through to turnByDirection -> ch2.xhtml
      container.scrollTop = 0;
      rendition.display.mockClear();
      await session.previous();
      expect(rendition.display).toHaveBeenCalledWith('ch2.xhtml');
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('swaps internal rendition between default and continuous managers on flow change while preserving CFI, sanitizer, annotations, and searchHighlight', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/6/1:10)',
        null,
        null,
        { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
        vi.fn(),
        vi.fn(),
      );

      expect(harness.renderToCalls).toHaveLength(1);
      expect(harness.renderToCalls[0]?.options).toMatchObject({
        manager: 'default',
        flow: 'paginated',
        spread: 'auto',
        width: 1176,
        allowScriptedContent: false,
      });

      const firstRendition = harness.renditions[0]!;
      session.updateHighlights([{ cfi: 'epubcfi(/6/4!/4/4/1:0)' }]);
      session.setSearchHighlight('epubcfi(/6/4!/4/6/1:10)');
      expect(session.getSearchHighlight()).toBe('epubcfi(/6/4!/4/6/1:10)');

      // Toggle to continuous scroll in-session
      session.applyAppearance({ ...defaultAppearance, fontSize: 18, margin: 24, flow: 'scrolled' });
      await vi.waitFor(() => expect(harness.renderToCalls).toHaveLength(2));

      expect(firstRendition.destroy).toHaveBeenCalledTimes(1);
      expect(harness.renderToCalls[1]?.options).toMatchObject({
        manager: 'continuous',
        flow: 'scrolled',
        spread: 'none',
        width: 588,
        allowScriptedContent: false,
      });

      const secondRendition = harness.renditions[1]!;
      await vi.waitFor(() =>
        expect(secondRendition.display).toHaveBeenCalledWith('epubcfi(/6/4!/4/2/1:0)'),
      );
      expect(session.getSearchHighlight()).toBe('epubcfi(/6/4!/4/6/1:10)');

      // Toggle back to paginated in-session
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'paginated',
      });
      await vi.waitFor(() => expect(harness.renderToCalls).toHaveLength(3));

      expect(secondRendition.destroy).toHaveBeenCalledTimes(1);
      expect(harness.renderToCalls[2]?.options).toMatchObject({
        manager: 'default',
        flow: 'paginated',
        spread: 'auto',
        width: 1176,
        allowScriptedContent: false,
      });
      expect(session.getSearchHighlight()).toBe('epubcfi(/6/4!/4/6/1:10)');
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('computes final-chapter completion from scroll geometry instead of epubjs multi-page ranges and flushes dirty scroll before flow swaps', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1024, 768));
    const container = document.createElement('div');
    container.className = 'epub-container';
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(container, 'scrollHeight', { value: 1800, configurable: true });
    Object.defineProperty(container, 'clientWidth', { value: 588, configurable: true });
    container.scrollTop = 0;

    const ch3El = document.createElement('div');
    Object.defineProperty(ch3El, 'offsetTop', { value: 0, configurable: true });
    container.appendChild(ch3El);
    host.appendChild(container);
    document.body.appendChild(host);

    let viewHeight = 1200;
    harness.setContainer(container);
    harness.setViews([
      {
        displayed: true,
        element: ch3El,
        section: { href: 'ch3.xhtml', index: 2 },
        contents: { document, window, addStylesheetCss: vi.fn() },
        width: () => 588,
        height: () => viewHeight,
        expand: vi.fn(),
        pane: { render: vi.fn() },
      },
    ]);
    harness.setActiveSectionIndex(2);
    harness.setDisplayed(1, 2);

    const reported: Array<{
      cfi: string;
      origin: string;
      percentage: number;
      atLinearEnd: boolean | undefined;
    }> = [];
    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/6!/4/2/1:0)',
        null,
        null,
        { ...defaultAppearance, flow: 'scrolled' },
        (loc, origin) => {
          reported.push({
            cfi: loc.cfi,
            origin,
            percentage: loc.percentage,
            atLinearEnd: loc.atLinearEnd,
          });
        },
        vi.fn(),
      );

      const firstRendition = harness.renditions[0]!;

      // 2-screen final chapter at scrollTop = 0 with epubjs pages [1, 2]
      firstRendition._emit('relocated', {
        start: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: 'epubcfi(/6/6!/4/2/1:0)',
          displayed: { page: 1, total: 2 },
        },
        end: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: 'epubcfi(/6/6!/4/4/1:0)',
          displayed: { page: 2, total: 2 },
        },
      } as unknown as Location);
      expect(reported.at(-1)).toMatchObject({ atLinearEnd: false });
      expect(reported.at(-1)!.percentage).toBeLessThan(1);

      // 3-screen final chapter at scrollTop = 1px with epubjs pages [2, 3]
      viewHeight = 1800;
      container.scrollTop = 1;
      firstRendition._emit('relocated', {
        start: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: 'epubcfi(/6/6!/4/4/1:0)',
          displayed: { page: 2, total: 3 },
        },
        end: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: 'epubcfi(/6/6!/4/6/1:0)',
          displayed: { page: 3, total: 3 },
        },
      } as unknown as Location);
      expect(reported.at(-1)).toMatchObject({ atLinearEnd: false });
      expect(reported.at(-1)!.percentage).toBeLessThan(1);

      // Scroll to mid-chapter and switch flow immediately without waiting for epubjs debounce
      container.scrollTop = 600;
      container.dispatchEvent(new Event('scroll'));
      const scrolledCfi = 'epubcfi(/6/6!/4/6/1:0)';
      firstRendition.currentLocation.mockReturnValue({
        start: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: scrolledCfi,
          displayed: { page: 2, total: 3 },
        },
        end: {
          href: 'ch3.xhtml',
          index: 2,
          cfi: 'epubcfi(/6/6!/4/8/1:0)',
          displayed: { page: 3, total: 3 },
        },
      } as unknown as Location);

      session.applyAppearance({ ...defaultAppearance, flow: 'paginated' });
      expect(reported.at(-1)).toMatchObject({
        cfi: scrolledCfi,
        origin: 'page',
        atLinearEnd: false,
      });

      await vi.waitFor(() => expect(harness.renderToCalls).toHaveLength(2));
      const secondRendition = harness.renditions[1]!;
      await vi.waitFor(() => expect(secondRendition.display).toHaveBeenCalledWith(scrolledCfi));
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('passes zero offset during mid-book paginated-to-scrolled swap display and restores 500px lookahead offset afterward', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/6/1:10)',
        null,
        null,
        { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
        vi.fn(),
        vi.fn(),
      );

      let settingsOffsetDuringDisplay: unknown;
      let managerOffsetDuringDisplay: unknown;
      let settingsOffsetDuringReport: unknown;
      let managerOffsetDuringReport: unknown;

      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'scrolled',
      });

      const scrolledRendition = harness.renditions[1]!;
      const originalDisplay = scrolledRendition.display.getMockImplementation() as (
        targetArg?: string,
      ) => Promise<Location>;
      scrolledRendition.display.mockImplementation(async (targetArg?: string) => {
        settingsOffsetDuringDisplay = scrolledRendition.settings.offset;
        managerOffsetDuringDisplay = scrolledRendition.manager.settings.offset;
        return originalDisplay(targetArg);
      });
      const reportLocationSpy = vi
        .spyOn(scrolledRendition, 'reportLocation')
        .mockImplementation(async () => {
          settingsOffsetDuringReport = scrolledRendition.settings.offset;
          managerOffsetDuringReport = scrolledRendition.manager.settings.offset;
          return scrolledRendition.location;
        });

      await vi.waitFor(() => expect(reportLocationSpy).toHaveBeenCalledTimes(1));

      expect(harness.renderToCalls[1]?.options.offset).toBe(0);
      expect(settingsOffsetDuringDisplay).toBe(0);
      expect(managerOffsetDuringDisplay).toBe(0);
      expect(settingsOffsetDuringReport).toBe(500);
      expect(managerOffsetDuringReport).toBe(500);
      expect(scrolledRendition.settings.offset).toBe(500);
      expect(scrolledRendition.manager.settings.offset).toBe(500);
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('leaves the newer paginated rendition untouched when toggling back before a scrolled swap finishes displaying', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        'epubcfi(/6/4!/4/6/1:10)',
        null,
        null,
        { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'paginated' },
        vi.fn(),
        vi.fn(),
      );

      let resolveScrolledDisplay!: () => void;
      const scrolledDisplayDeferred = new Promise<void>((resolve) => {
        resolveScrolledDisplay = resolve;
      });

      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'scrolled',
      });

      const scrolledRendition = harness.renditions[1]!;
      const scrolledReportSpy = vi.spyOn(scrolledRendition, 'reportLocation');
      const originalScrolledDisplay = scrolledRendition.display.getMockImplementation() as (
        targetArg?: string,
      ) => Promise<Location>;
      scrolledRendition.display.mockImplementation(async (targetArg?: string) => {
        await scrolledDisplayDeferred;
        return originalScrolledDisplay(targetArg);
      });

      await vi.waitFor(() => expect(scrolledRendition.display).toHaveBeenCalledTimes(1));
      expect(scrolledRendition.settings.offset).toBe(0);
      expect(scrolledRendition.manager.settings.offset).toBe(0);

      // Rapidly toggle back to paginated while scrolled display is still pending
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'paginated',
      });

      const paginatedRendition = harness.renditions[2]!;
      const paginatedReportSpy = vi.spyOn(paginatedRendition, 'reportLocation');
      await vi.waitFor(() => expect(paginatedReportSpy).toHaveBeenCalledTimes(1));

      // Now let the stale scrolled display resolve
      resolveScrolledDisplay();
      await Promise.resolve();
      await Promise.resolve();

      expect(scrolledRendition.settings.offset).toBe(0);
      expect(scrolledRendition.manager.settings.offset).toBe(0);
      expect(scrolledReportSpy).not.toHaveBeenCalled();
      expect(paginatedRendition.settings.offset).toBeUndefined();
      expect(paginatedRendition.manager.settings.offset).toBeUndefined();
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('clears excluded-font docs before rendition.destroy, detaches tapBoundsTarget, cancels pending selections, and deregisters spine hooks on destroy', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const events: string[] = [];
    const onTap = vi.fn();
    const renditionSpineHook = vi.fn();
    const originalRenderTo = harness.mockBook.renderTo.getMockImplementation() as (
      target: HTMLElement,
      options: Record<string, unknown>,
    ) => MockRendition;
    harness.mockBook.renderTo.mockImplementationOnce(
      (target: HTMLElement, options: Record<string, unknown>) => {
        harness.mockBook.spine.hooks.content.register(renditionSpineHook);
        return originalRenderTo(target, options);
      },
    );

    const session = new ReaderSession('book.epub');
    try {
      const spineHookCountBeforeOpen = harness.mockBook.spine.hooks.content.list().length;
      await session.open(
        host,
        null,
        null,
        null,
        { ...defaultAppearance, flow: 'paginated' },
        vi.fn(),
        onTap,
        vi.fn(),
      );
      expect(harness.mockBook.spine.hooks.content.list()).toHaveLength(
        spineHookCountBeforeOpen + 1,
      );

      host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 640, clientY: 450 }));
      expect(onTap).toHaveBeenCalledTimes(1);
      onTap.mockClear();

      const rendition = harness.renditions[0]!;
      rendition.destroy.mockImplementation(() => {
        events.push('rendition.destroy');
      });
      const wrappedDeregister = harness.mockBook.spine.hooks.content.deregister;
      const deregisterSpy = vi
        .spyOn(harness.mockBook.spine.hooks.content, 'deregister')
        .mockImplementation((task: unknown) => {
          events.push('spine.deregister');
          wrappedDeregister(task);
        });

      const contentDoc = document.implementation.createHTMLDocument('ch1');
      const excludedStyle = contentDoc.createElement('style');
      excludedStyle.id = 'epubjs-inserted-css-turnleaf-excluded-fonts';
      const originalRemove = excludedStyle.remove.bind(excludedStyle);
      excludedStyle.remove = () => {
        events.push('excluded-font-style.remove');
        originalRemove();
      };
      contentDoc.head.appendChild(excludedStyle);

      const observer = {
        disconnect: vi.fn(() => {
          events.push('excluded-font-observer.disconnect');
        }),
      } as unknown as MutationObserver;
      const cancelPendingSelection = vi.fn(() => {
        events.push('selection.cancel');
      });

      const internals = session as unknown as {
        excludedPublisherFontDocs: Set<Document>;
        excludedPublisherFontObservers: Map<Document, MutationObserver>;
        pendingSelectionCancels: Set<() => void>;
      };
      internals.excludedPublisherFontDocs.add(contentDoc);
      internals.excludedPublisherFontObservers.set(contentDoc, observer);
      internals.pendingSelectionCancels.add(cancelPendingSelection);

      harness.mockBook.destroy.mockClear();
      session.destroy();

      expect(contentDoc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(internals.excludedPublisherFontDocs.size).toBe(0);
      expect(internals.excludedPublisherFontObservers.size).toBe(0);
      expect(observer.disconnect).toHaveBeenCalledTimes(1);
      expect(cancelPendingSelection).toHaveBeenCalledTimes(1);
      expect(internals.pendingSelectionCancels.size).toBe(0);
      expect(deregisterSpy).toHaveBeenCalledTimes(1);
      expect(harness.mockBook.spine.hooks.content.list()).toHaveLength(spineHookCountBeforeOpen);
      expect(rendition.destroy).toHaveBeenCalledTimes(1);

      const destroyIdx = events.indexOf('rendition.destroy');
      expect(destroyIdx).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-observer.disconnect')).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-observer.disconnect')).toBeLessThan(destroyIdx);
      expect(events.indexOf('excluded-font-style.remove')).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-style.remove')).toBeLessThan(destroyIdx);
      expect(events.indexOf('selection.cancel')).toBeGreaterThan(-1);
      expect(events.indexOf('selection.cancel')).toBeLessThan(destroyIdx);
      expect(events.indexOf('spine.deregister')).toBeGreaterThan(-1);
      expect(events.indexOf('spine.deregister')).toBeLessThan(destroyIdx);

      host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 640, clientY: 450 }));
      expect(onTap).not.toHaveBeenCalled();

      // Calling destroy() a second time remains idempotent.
      expect(() => session.destroy()).not.toThrow();
      expect(harness.mockBook.destroy).toHaveBeenCalledTimes(1);
    } finally {
      session.destroy();
      host.remove();
    }
  });

  it('keeps tapBoundsTarget active while clearing excluded-font styles, canceling pending selections, and deregistering spine hooks during flow swap', async () => {
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 900));
    document.body.appendChild(host);

    const events: string[] = [];
    const onTap = vi.fn();
    const firstRenditionSpineHook = vi.fn();
    const originalRenderTo = harness.mockBook.renderTo.getMockImplementation() as (
      target: HTMLElement,
      options: Record<string, unknown>,
    ) => MockRendition;
    harness.mockBook.renderTo.mockImplementationOnce(
      (target: HTMLElement, options: Record<string, unknown>) => {
        harness.mockBook.spine.hooks.content.register(firstRenditionSpineHook);
        return originalRenderTo(target, options);
      },
    );

    const session = new ReaderSession('book.epub');
    try {
      const spineHookCountBeforeOpen = harness.mockBook.spine.hooks.content.list().length;
      await session.open(
        host,
        null,
        null,
        null,
        { ...defaultAppearance, flow: 'paginated' },
        vi.fn(),
        onTap,
        vi.fn(),
      );
      expect(harness.mockBook.spine.hooks.content.list()).toHaveLength(
        spineHookCountBeforeOpen + 1,
      );

      const firstRendition = harness.renditions[0]!;
      firstRendition.destroy.mockImplementation(() => {
        events.push('rendition.destroy');
      });
      const wrappedDeregister = harness.mockBook.spine.hooks.content.deregister;
      const deregisterSpy = vi
        .spyOn(harness.mockBook.spine.hooks.content, 'deregister')
        .mockImplementation((task: unknown) => {
          events.push('spine.deregister');
          wrappedDeregister(task);
        });

      const contentDoc = document.implementation.createHTMLDocument('ch1');
      const excludedStyle = contentDoc.createElement('style');
      excludedStyle.id = 'epubjs-inserted-css-turnleaf-excluded-fonts';
      const originalRemove = excludedStyle.remove.bind(excludedStyle);
      excludedStyle.remove = () => {
        events.push('excluded-font-style.remove');
        originalRemove();
      };
      contentDoc.head.appendChild(excludedStyle);

      const observer = {
        disconnect: vi.fn(() => {
          events.push('excluded-font-observer.disconnect');
        }),
      } as unknown as MutationObserver;
      const cancelPendingSelection = vi.fn(() => {
        events.push('selection.cancel');
      });

      const internals = session as unknown as {
        excludedPublisherFontDocs: Set<Document>;
        excludedPublisherFontObservers: Map<Document, MutationObserver>;
        pendingSelectionCancels: Set<() => void>;
      };
      internals.excludedPublisherFontDocs.add(contentDoc);
      internals.excludedPublisherFontObservers.set(contentDoc, observer);
      internals.pendingSelectionCancels.add(cancelPendingSelection);

      session.applyAppearance({ ...defaultAppearance, flow: 'scrolled' });

      await vi.waitFor(() => expect(harness.renditions).toHaveLength(2));
      const secondRendition = harness.renditions[1]!;
      const secondReportSpy = vi.spyOn(secondRendition, 'reportLocation');
      await vi.waitFor(() => expect(secondReportSpy).toHaveBeenCalledTimes(1));

      expect(contentDoc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(internals.excludedPublisherFontDocs.has(contentDoc)).toBe(false);
      expect(internals.excludedPublisherFontObservers.has(contentDoc)).toBe(false);
      expect(observer.disconnect).toHaveBeenCalledTimes(1);
      expect(cancelPendingSelection).toHaveBeenCalledTimes(1);
      expect(internals.pendingSelectionCancels.size).toBe(0);
      expect(deregisterSpy).toHaveBeenCalledTimes(1);
      expect(harness.mockBook.spine.hooks.content.list()).toHaveLength(spineHookCountBeforeOpen);
      expect(firstRendition.destroy).toHaveBeenCalledTimes(1);

      const destroyIdx = events.indexOf('rendition.destroy');
      expect(destroyIdx).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-observer.disconnect')).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-observer.disconnect')).toBeLessThan(destroyIdx);
      expect(events.indexOf('excluded-font-style.remove')).toBeGreaterThan(-1);
      expect(events.indexOf('excluded-font-style.remove')).toBeLessThan(destroyIdx);
      expect(events.indexOf('selection.cancel')).toBeGreaterThan(-1);
      expect(events.indexOf('selection.cancel')).toBeLessThan(destroyIdx);
      expect(events.indexOf('spine.deregister')).toBeGreaterThan(-1);
      expect(events.indexOf('spine.deregister')).toBeLessThan(destroyIdx);

      // Session-scoped tap handler remains active after flow swap.
      host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 640, clientY: 450 }));
      expect(onTap).toHaveBeenCalledTimes(1);
    } finally {
      session.destroy();
      host.remove();
    }
  });
});
