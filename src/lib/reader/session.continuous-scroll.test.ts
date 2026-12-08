// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Contents, Location } from 'epubjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance, type Appearance } from './appearance';
import { ReaderSession, type ReaderLocation, type ReaderLocationOrigin } from './session';

const scrolledAppearance: Appearance = {
  ...defaultAppearance,
  flow: 'scrolled',
};

function makeLocation(
  cfi: string,
  index: number,
  href: string,
  page: number,
  total: number,
): Location {
  return {
    start: {
      index,
      href,
      cfi,
      displayed: { page, total },
      location: page,
      percentage: total > 0 ? (page - 1) / total : 0,
    },
    end: {
      index,
      href,
      cfi,
      displayed: { page, total },
      location: page,
      percentage: total > 0 ? page / total : 1,
    },
    atStart: index === 0 && page <= 1,
    atEnd: false,
  };
}

type FakeSessionHandle = {
  session: ReaderSession;
  container: HTMLDivElement;
  events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }>;
  scrollToSpy: ReturnType<typeof vi.fn>;
  managerScrollToSpy: ReturnType<typeof vi.fn>;
  updateAxisSpy: ReturnType<typeof vi.fn>;
  displaySpy: ReturnType<typeof vi.fn>;
  nextSpy: ReturnType<typeof vi.fn>;
  prevSpy: ReturnType<typeof vi.fn>;
  setCurrentLocation: (loc: Location) => void;
  manager: Record<string, unknown>;
  rendition: Record<string, unknown>;
};

function createScrolledSessionHarness(options?: {
  appearance?: Appearance;
  axis?: 'vertical' | 'horizontal';
  direction?: 'ltr' | 'rtl';
  rtlScrollType?: 'negative' | 'default';
  clientHeight?: number;
  scrollHeight?: number;
  clientWidth?: number;
  scrollWidth?: number;
  viewOffset?: { left: number; top: number };
  sections?: Array<{ index: number; href: string; linear?: boolean }>;
}): FakeSessionHandle {
  const appearance = options?.appearance ?? scrolledAppearance;
  const sections = options?.sections ?? [
    { index: 0, href: 'ch1.xhtml', linear: true },
    { index: 1, href: 'ch2.xhtml', linear: true },
    { index: 2, href: 'ch3.xhtml', linear: true },
  ];
  const initialLoc = makeLocation('epubcfi(/6/2!/4/2/1:0)', 0, sections[0]!.href, 1, 4);
  let currentLoc: Location = initialLoc;

  const viewport = document.createElement('div');
  const container = document.createElement('div');
  container.className = 'epub-container';
  Object.defineProperty(container, 'clientHeight', {
    configurable: true,
    value: options?.clientHeight ?? 600,
  });
  Object.defineProperty(container, 'scrollHeight', {
    configurable: true,
    value: options?.scrollHeight ?? 2400,
  });
  Object.defineProperty(container, 'clientWidth', {
    configurable: true,
    value: options?.clientWidth ?? 588,
  });
  Object.defineProperty(container, 'scrollWidth', {
    configurable: true,
    value: options?.scrollWidth ?? 588,
  });
  container.scrollTop = 0;
  container.scrollLeft = 0;

  const scrollToSpy = vi.fn();
  container.scrollTo = scrollToSpy as unknown as typeof container.scrollTo;
  viewport.appendChild(container);
  document.body.appendChild(viewport);

  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const managerScrollToSpy = vi.fn((x: number, y: number) => {
    container.scrollLeft = x;
    container.scrollTop = y;
  });
  const viewOffset = options?.viewOffset ?? { left: 0, top: 0 };
  const viewElement = document.createElement('div');
  viewElement.className = 'epub-view';
  Object.defineProperty(viewElement, 'offsetLeft', { configurable: true, value: viewOffset.left });
  Object.defineProperty(viewElement, 'offsetTop', { configurable: true, value: viewOffset.top });
  container.appendChild(viewElement);
  const fakeView = {
    displayed: true,
    section: { index: 0, href: sections[0]!.href },
    settings: { axis: options?.axis ?? 'vertical', flow: 'scrolled' },
    element: viewElement,
    offset: () => viewOffset,
    width: () => options?.scrollWidth ?? 588,
    height: () => options?.scrollHeight ?? 2400,
    setAxis: vi.fn(),
    setWritingMode: vi.fn(),
    expand: vi.fn(),
  };

  const updateAxisSpy = vi.fn();
  const manager: Record<string, unknown> = {
    isPaginated: false,
    container,
    settings: {
      axis: options?.axis ?? 'vertical',
      direction: options?.direction ?? 'ltr',
      rtlScrollType: options?.rtlScrollType ?? 'default',
      spread: 'none',
    },
    layout: {
      delta: options?.clientWidth ?? 588,
      height: options?.clientHeight ?? 600,
      width: options?.clientWidth ?? 588,
      format: vi.fn(),
    },
    views: {
      length: 1,
      first: () => fakeView,
      forEach: (cb: (view: typeof fakeView) => void) => cb(fakeView),
      find: () => fakeView,
    },
    scrollTo: managerScrollToSpy,
    moveTo: vi.fn(),
    updateAxis: updateAxisSpy,
  };

  const emitRelocated = (loc: Location) => {
    currentLoc = loc;
    rendition.location = loc;
    for (const cb of listeners.get('relocated') ?? []) {
      cb(loc);
    }
  };

  const displaySpy = vi.fn(async (target?: string) => {
    const matched = sections.find((s) => s.href === target);
    if (matched) {
      const nextLoc = makeLocation(
        `epubcfi(/6/${(matched.index + 1) * 2}!/4/2/1:0)`,
        matched.index,
        matched.href,
        1,
        4,
      );
      emitRelocated(nextLoc);
    }
  });
  const nextSpy = vi.fn(async () => undefined);
  const prevSpy = vi.fn(async () => undefined);

  const rendition: Record<string, unknown> = {
    manager,
    location: initialLoc,
    settings: {
      direction: options?.direction ?? 'ltr',
      spread: 'none',
    },
    on: (event: string, cb: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(cb);
      listeners.set(event, existing);
    },
    off: vi.fn(),
    currentLocation: () => currentLoc,
    reportLocation: vi.fn(() => {
      emitRelocated(currentLoc);
      return Promise.resolve();
    }),
    display: displaySpy,
    next: nextSpy,
    prev: prevSpy,
    spread: vi.fn(),
    resize: vi.fn(),
    getContents: () => [],
    destroy: vi.fn(),
  };

  const session = new ReaderSession('/fake.epub', 'Test Book');
  const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];

  const internal = session as unknown as {
    appearance: Appearance;
    rendition: unknown;
    viewportTarget: HTMLElement | null;
    current: Location | null;
    onLocation: ((loc: ReaderLocation, origin: ReaderLocationOrigin) => void) | null;
    book: {
      spine: { each: (cb: (s: { index: number; href: string; linear?: boolean }) => void) => void };
      navigation?: { toc: unknown[] };
    };
    renditionStarted: boolean;
    bindEpubContainer: () => HTMLElement | null;
    installRenditionHooks: () => void;
    instrumentRenditionManager: () => void;
  };

  internal.appearance = appearance;
  internal.rendition = rendition;
  internal.viewportTarget = viewport;
  internal.current = initialLoc;
  internal.renditionStarted = true;
  internal.onLocation = (location, origin) => {
    events.push({ location, origin });
  };
  internal.book.spine.each = (cb) => {
    for (const s of sections) cb(s);
  };
  internal.book.navigation = { toc: [] };

  internal.bindEpubContainer();
  internal.installRenditionHooks();
  internal.instrumentRenditionManager();

  return {
    session,
    container,
    events,
    scrollToSpy,
    managerScrollToSpy,
    updateAxisSpy,
    displaySpy,
    nextSpy,
    prevSpy,
    setCurrentLocation: (loc: Location) => {
      currentLoc = loc;
      rendition.location = loc;
    },
    manager,
    rendition,
  };
}

describe('ReaderSession continuous scroll stepping, manager jumps, focus, and vertical-rl layout', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete document.documentElement.dataset.theme;
    vi.restoreAllMocks();
  });

  it('uses behavior: auto on eink and reduced motion, sums rapid bursts, and falls back to turnByDirection at boundaries', async () => {
    const harness = createScrolledSessionHarness({
      clientHeight: 600,
      scrollHeight: 2400,
    });

    // E-ink theme forces behavior: 'auto' and accumulates 3 rapid steps without waiting for scrollTop
    document.documentElement.dataset.theme = 'eink';
    await harness.session.next();
    await harness.session.next();
    await harness.session.next();

    expect(harness.scrollToSpy).toHaveBeenCalledTimes(3);
    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(1, {
      top: 510,
      left: 0,
      behavior: 'auto',
    });
    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(2, {
      top: 1020,
      left: 0,
      behavior: 'auto',
    });
    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(3, {
      top: 1530,
      left: 0,
      behavior: 'auto',
    });
    expect(harness.nextSpy).not.toHaveBeenCalled();

    // Reduced motion also uses behavior: 'auto'
    delete document.documentElement.dataset.theme;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn(
        (query: string) =>
          ({
            matches: query === '(prefers-reduced-motion: reduce)',
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
          }) as unknown as MediaQueryList,
      ),
    });
    // 4th step hits maxTop (1800)
    await harness.session.next();
    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(4, {
      top: 1800,
      left: 0,
      behavior: 'auto',
    });
    // 5th step is at boundary (1800 === maxTop), falls through to turnByDirection -> next chapter
    await harness.session.next();
    expect(harness.nextSpy).toHaveBeenCalledTimes(1);
    expect(harness.displaySpy).toHaveBeenCalledWith('ch2.xhtml');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    harness.session.destroy();
  });

  it('steps horizontally in scrolled vertical-rl (including negative RTL) and transitions chapters at boundaries', async () => {
    const harness = createScrolledSessionHarness({
      axis: 'horizontal',
      direction: 'rtl',
      rtlScrollType: 'negative',
      clientWidth: 800,
      scrollWidth: 2000,
      clientHeight: 600,
      scrollHeight: 600,
    });

    document.documentElement.dataset.theme = 'eink';
    await harness.session.next();
    await harness.session.next();

    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(1, {
      top: 0,
      left: -680,
      behavior: 'auto',
    });
    expect(harness.scrollToSpy).toHaveBeenNthCalledWith(2, {
      top: 0,
      left: -1200,
      behavior: 'auto',
    });
    expect(harness.nextSpy).not.toHaveBeenCalled();

    // At negative RTL boundary (-1200 === -maxScroll), falls through to next chapter
    await harness.session.next();
    expect(harness.nextSpy).toHaveBeenCalledTimes(1);
    expect(harness.displaySpy).toHaveBeenCalledWith('ch2.xhtml');
    harness.session.destroy();
  });

  it('transitions to adjacent chapter on short chapters where maxScroll === 0', async () => {
    const harness = createScrolledSessionHarness({
      clientHeight: 600,
      scrollHeight: 600,
    });
    await harness.session.next();
    expect(harness.scrollToSpy).not.toHaveBeenCalled();
    expect(harness.nextSpy).toHaveBeenCalledTimes(1);
    expect(harness.displaySpy).toHaveBeenCalledWith('ch2.xhtml');
    harness.session.destroy();
  });

  it('replaces ContinuousViewManager.moveTo with absolute scrollTo against active view offset for vertical and horizontal scrolled chapters', () => {
    const verticalHarness = createScrolledSessionHarness({
      axis: 'vertical',
      clientHeight: 600,
      scrollHeight: 3000,
      viewOffset: { left: 0, top: 400 },
    });
    verticalHarness.container.scrollTop = 1200;

    const moveTo = verticalHarness.manager.moveTo as (
      offset: { left: number; top: number },
      width?: number,
    ) => void;
    // Jumping back to top of view (offset.top === 0) must scroll to viewOffset.top (400), not no-op
    moveTo({ left: 0, top: 0 });
    expect(verticalHarness.managerScrollToSpy).toHaveBeenLastCalledWith(0, 400, true);

    // Jumping to page 2 (offset.top === 1200) scrolls to viewOffset.top + 1200 = 1600
    moveTo({ left: 0, top: 1200 });
    expect(verticalHarness.managerScrollToSpy).toHaveBeenLastCalledWith(0, 1600, true);
    verticalHarness.session.destroy();

    // Scrolled vertical-rl (horizontal axis, rtlScrollType: 'negative')
    const horizontalHarness = createScrolledSessionHarness({
      axis: 'horizontal',
      direction: 'rtl',
      rtlScrollType: 'negative',
      clientWidth: 800,
      scrollWidth: 2400,
      clientHeight: 600,
      scrollHeight: 600,
      viewOffset: { left: 0, top: 0 },
    });
    const rtlMoveTo = horizontalHarness.manager.moveTo as (
      offset: { left: number; top: number },
      width?: number,
    ) => void;
    // Page 0 (rightmost): left = 1600 -> 1600 - 1600 = 0
    rtlMoveTo({ left: 1600, top: 0 });
    expect(horizontalHarness.managerScrollToSpy).toHaveBeenLastCalledWith(0, 0, true);
    // Page 1 (middle): left = 800 -> 800 - 1600 = -800
    rtlMoveTo({ left: 800, top: 0 });
    expect(horizontalHarness.managerScrollToSpy).toHaveBeenLastCalledWith(-800, 0, true);
    // Page 2 (leftmost): left = 0 -> 0 - 1600 = -1600
    rtlMoveTo({ left: 0, top: 0 });
    expect(horizontalHarness.managerScrollToSpy).toHaveBeenLastCalledWith(-1600, 0, true);
    horizontalHarness.session.destroy();
  });

  it('handles vertical and horizontal scrolled chapters in moveToSectionPage', async () => {
    const harness = createScrolledSessionHarness({
      axis: 'vertical',
      clientHeight: 600,
      scrollHeight: 2400,
      clientWidth: 588,
      scrollWidth: 588,
    });
    const internal = harness.session as unknown as {
      locationGeneration: number;
      moveToSectionPage: (
        targetPageIndex: number,
        totalPages: number,
        generation: number,
        expectedHref: string | null,
      ) => Promise<boolean>;
    };
    const ok = await internal.moveToSectionPage(2, 4, internal.locationGeneration, 'ch1.xhtml');
    expect(ok).toBe(true);
    expect(harness.container.scrollTop).toBe(1200);
    expect(harness.container.scrollLeft).toBe(0);
    harness.session.destroy();

    // Horizontal scrolled vertical-rl uses wrapped manager.moveTo -> absolute scrollTo with RTL offset
    const verticalRlHarness = createScrolledSessionHarness({
      axis: 'horizontal',
      direction: 'rtl',
      rtlScrollType: 'negative',
      clientWidth: 800,
      scrollWidth: 2400,
      clientHeight: 600,
      scrollHeight: 600,
    });
    const verticalRlInternal = verticalRlHarness.session as unknown as {
      locationGeneration: number;
      moveToSectionPage: (
        targetPageIndex: number,
        totalPages: number,
        generation: number,
        expectedHref: string | null,
      ) => Promise<boolean>;
    };
    const rtlOk = await verticalRlInternal.moveToSectionPage(
      1,
      3,
      verticalRlInternal.locationGeneration,
      'ch1.xhtml',
    );
    expect(rtlOk).toBe(true);
    expect(verticalRlHarness.managerScrollToSpy).toHaveBeenCalledWith(-800, 0, true);
    verticalRlHarness.session.destroy();
  });

  it('skips offscreen focus reloads in scrolled mode', () => {
    const harness = createScrolledSessionHarness();
    const iframeDoc = document.implementation.createHTMLDocument('Chapter');
    const belowLink = iframeDoc.createElement('a');
    belowLink.href = '#bottom';
    belowLink.textContent = 'Bottom';
    iframeDoc.body.append(belowLink);

    const fakeContents = {
      document: iframeDoc,
      window: { frameElement: null },
    } as unknown as Contents;

    const internal = harness.session as unknown as {
      registerContentFocusAndLinks: (contents: Contents) => void;
      alignOffscreenFocus: ReturnType<typeof vi.fn>;
    };
    const alignSpy = vi.fn(async () => undefined);
    internal.alignOffscreenFocus = alignSpy;

    internal.registerContentFocusAndLinks(fakeContents);
    belowLink.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(alignSpy).not.toHaveBeenCalled();
    harness.session.destroy();
  });

  it('preserves horizontal axis, emits pan-x, buckets links on X, and enables horizontal overflow for scrolled vertical-rl', () => {
    const harness = createScrolledSessionHarness({
      axis: 'horizontal',
      direction: 'rtl',
      clientWidth: 1024,
      scrollWidth: 2400,
    });
    const iframeDoc = document.implementation.createHTMLDocument('Vertical');
    iframeDoc.documentElement.style.writingMode = 'vertical-rl';

    const fakeView = (harness.manager.views as { first: () => Record<string, unknown> }).first();
    const fakeContents = {
      document: iframeDoc,
      window: { frameElement: null },
    } as unknown as Contents;
    fakeView.contents = fakeContents;

    const internal = harness.session as unknown as {
      viewportSize: { width: number; height: number } | null;
      appliedStageAxis: string;
      syncRenderedViewWritingMode: (contents: Contents) => void;
      buildThemeCss: (value: Appearance, palette: Record<string, string>, axis?: string) => string;
    };
    internal.viewportSize = { width: 1024, height: 768 };
    internal.appliedStageAxis = 'horizontal';

    internal.syncRenderedViewWritingMode(fakeContents);
    expect(fakeView.setAxis).not.toHaveBeenCalled();
    expect(harness.updateAxisSpy).not.toHaveBeenCalled();
    expect(fakeView.setWritingMode).toHaveBeenCalledWith('vertical-rl');
    expect(harness.manager.writingMode).toBe('vertical-rl');
    expect(harness.rendition.resize).toHaveBeenCalledWith(1024, 768);

    const palette = {
      text: '#111111',
      link: '#0044cc',
      border: '#cccccc',
      calloutTint: '#f5f5f5',
      highlight: '#ffeb3b',
      searchHighlight: '#ff9800',
    };
    const verticalCss = internal.buildThemeCss(scrolledAppearance, palette, 'vertical');
    const horizontalCss = internal.buildThemeCss(scrolledAppearance, palette, 'horizontal');
    expect(verticalCss).toContain('touch-action: pan-x;');
    expect(horizontalCss).toContain('touch-action: pan-y;');

    const readerSvelte = readFileSync(
      resolve(process.cwd(), 'src/lib/components/Reader.svelte'),
      'utf8',
    );
    expect(readerSvelte).toContain(".reader-shell[data-flow='scrolled'][data-axis='vertical']");
    expect(readerSvelte).toContain('overflow-x: auto !important;');
    harness.session.destroy();
  });

  it('moves to the last page on scrolled reverse turns for vertical and horizontal vertical-rl chapters', async () => {
    const verticalHarness = createScrolledSessionHarness({
      axis: 'vertical',
      clientHeight: 600,
      scrollHeight: 2400,
      clientWidth: 588,
      scrollWidth: 588,
    });
    const ch2Loc = makeLocation('epubcfi(/6/4!/4/2/1:0)', 1, 'ch2.xhtml', 1, 4);
    verticalHarness.setCurrentLocation(ch2Loc);
    (verticalHarness.session as unknown as { current: Location }).current = ch2Loc;
    verticalHarness.container.scrollTop = 0;

    await verticalHarness.session.previous();
    expect(verticalHarness.displaySpy).toHaveBeenCalledWith('ch1.xhtml');
    expect(verticalHarness.container.scrollTop).toBe(1800);
    verticalHarness.session.destroy();

    const horizontalHarness = createScrolledSessionHarness({
      axis: 'horizontal',
      direction: 'rtl',
      rtlScrollType: 'negative',
      clientWidth: 800,
      scrollWidth: 2400,
      clientHeight: 600,
      scrollHeight: 600,
    });
    const rtlCh2Loc = makeLocation('epubcfi(/6/4!/4/2/1:0)', 1, 'ch2.xhtml', 1, 3);
    horizontalHarness.setCurrentLocation(rtlCh2Loc);
    (horizontalHarness.session as unknown as { current: Location }).current = rtlCh2Loc;
    horizontalHarness.container.scrollLeft = 0;

    await horizontalHarness.session.previous();
    expect(horizontalHarness.displaySpy).toHaveBeenCalledWith('ch1.xhtml');
    // RTL horizontal last page calls moveTo({ left: 0, top: 0 }) -> scrollTo(-1600, 0, true)
    expect(horizontalHarness.managerScrollToSpy).toHaveBeenCalledWith(-1600, 0, true);
    horizontalHarness.session.destroy();
  });
});
