// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

type MockSection = { href: string; index: number; pageCount: number };

const state = vi.hoisted(() => {
  let sections: MockSection[] = [];
  let sectionIndex = 0;
  let page = 1;
  let pageWidth = 400;
  let spreadDivisor = 1;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  function locationAt(targetSectionIndex: number, targetPage: number): Location {
    const section = sections[targetSectionIndex] ?? sections[0]!;
    const cfi = `epubcfi(/6/${(section.index + 1) * 2}!/4/2:${targetPage})`;
    const endPage = Math.min(section.pageCount, targetPage + spreadDivisor - 1);
    return {
      start: {
        cfi,
        href: section.href,
        index: section.index,
        location: targetPage,
        percentage: (targetPage - 1) / Math.max(1, section.pageCount),
        displayed: { page: targetPage, total: section.pageCount },
      },
      end: {
        cfi: `epubcfi(/6/${(section.index + 1) * 2}!/4/2:${endPage})`,
        href: section.href,
        index: section.index,
        location: endPage,
        percentage: endPage / Math.max(1, section.pageCount),
        displayed: { page: endPage, total: section.pageCount },
      },
      atStart: targetSectionIndex === 0 && targetPage === 1,
      atEnd: targetSectionIndex === sections.length - 1 && endPage >= section.pageCount,
    } as Location;
  }

  function locationObject(): Location {
    return locationAt(sectionIndex, page);
  }

  function emit(event: string, ...args: unknown[]): void {
    for (const handler of listeners.get(event) ?? []) handler(...args);
  }

  function syncLocation(): Location {
    const loc = locationObject();
    rendition.location = loc;
    emit('relocated', loc);
    return loc;
  }

  const manager = {
    layout: {
      get delta() {
        return pageWidth;
      },
    },
    views: {
      first: () => ({
        width: () =>
          Math.max(1, Math.ceil((sections[sectionIndex]?.pageCount ?? 1) / spreadDivisor)) *
          pageWidth,
      }),
    },
    moveTo: vi.fn((offset: { left: number; top: number }) => {
      const total = sections[sectionIndex]?.pageCount ?? 1;
      const spreadCount = Math.max(1, Math.ceil(total / spreadDivisor));
      const spreadIndex = Math.max(
        0,
        Math.min(spreadCount - 1, Math.floor(offset.left / pageWidth)),
      );
      page = spreadIndex * spreadDivisor + 1;
      rendition.location = locationObject();
    }),
  };

  const reportLocation = vi.fn(async () => {
    syncLocation();
  });

  const rendition = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(handler);
    }),
    started: Promise.resolve(),
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    location: undefined as Location | undefined,
    _layout: {
      get divisor() {
        return spreadDivisor;
      },
    },
    manager,
    currentLocation: vi.fn(() => rendition.location),
    reportLocation: reportLocation as () => Promise<void> | void,
    display: vi.fn(async (target?: string) => {
      if (!target) {
        sectionIndex = 0;
        page = 1;
      } else if (target.startsWith('epubcfi(')) {
        const match = target.match(/\/6\/(\d+)!\/4\/2:(\d+)/);
        if (match) {
          sectionIndex = Math.max(0, Number(match[1]) / 2 - 1);
          page = Number(match[2]);
        }
      } else {
        const found = sections.findIndex((item) => item.href === target);
        if (found < 0) throw new Error('No Section Found');
        sectionIndex = found;
        page = 1;
      }
      syncLocation();
    }),
    next: vi.fn(async () => {
      const section = sections[sectionIndex]!;
      if (page < section.pageCount) page += 1;
      else if (sectionIndex < sections.length - 1) {
        sectionIndex += 1;
        page = 1;
      }
      syncLocation();
    }),
    prev: vi.fn(async () => {
      if (page > 1) page -= 1;
      else if (sectionIndex > 0) {
        sectionIndex -= 1;
        page = sections[sectionIndex]!.pageCount;
      }
      syncLocation();
    }),
    resize: vi.fn(),
    destroy: vi.fn(),
  };

  type HookTask = (...args: unknown[]) => unknown;
  function createMockSpineContentHook() {
    const tasks: HookTask[] = [];
    return {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as HookTask);
          else if (Array.isArray(entry)) {
            for (const nested of entry) {
              if (typeof nested === 'function') tasks.push(nested as HookTask);
            }
          }
        }
      },
      deregister(fn: HookTask) {
        const index = tasks.indexOf(fn);
        if (index >= 0) tasks.splice(index, 1);
      },
      list() {
        return tasks;
      },
      async trigger(...args: unknown[]) {
        const promises: Promise<unknown>[] = [];
        for (const task of tasks) {
          const result = task(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            promises.push(Promise.resolve(result));
          }
        }
        return Promise.all(promises);
      },
      clear() {
        tasks.length = 0;
        return tasks;
      },
    };
  }

  const spineContentHook = createMockSpineContentHook();

  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    packaging: { navPath: '', ncxPath: '' },
    spine: {
      hooks: { content: spineContentHook },
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of sections) visit({ href: section.href, index: section.index });
      }),
    },
    navigation: { toc: [] },
  };

  return {
    book,
    rendition,
    reportLocation,
    manager,
    emit,
    locationAt,
    setPosition(nextSectionIndex: number, nextPage: number, nextWidth = pageWidth) {
      sectionIndex = nextSectionIndex;
      page = nextPage;
      pageWidth = nextWidth;
      return syncLocation();
    },
    setSilentPosition(nextSectionIndex: number, nextPage: number, nextWidth = pageWidth) {
      sectionIndex = nextSectionIndex;
      page = nextPage;
      pageWidth = nextWidth;
      const loc = locationObject();
      rendition.location = loc;
      return loc;
    },
    reset(nextSections?: MockSection[], nextDivisor = 1) {
      sections = nextSections ?? [
        { href: 'chapter-1.xhtml', index: 0, pageCount: 40 },
        { href: 'chapter-2.xhtml', index: 1, pageCount: 100 },
      ];
      sectionIndex = 0;
      page = 1;
      pageWidth = 400;
      spreadDivisor = nextDivisor;
      listeners.clear();
      spineContentHook.clear();
      rendition.location = undefined;
      rendition.reportLocation = reportLocation;
    },
  };
});

vi.mock('epubjs', () => ({ default: vi.fn(() => state.book) }));

import { ReaderSession, resolveSectionPageIndex, resolveSpinePercentageTarget } from './session';

function makeContents(collapsed = true): Contents {
  const frame = document.createElement('iframe');
  vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
  return {
    document,
    window: {
      frameElement: frame,
      innerWidth: 360,
      getSelection: () => ({ isCollapsed: collapsed }),
    },
  } as unknown as Contents;
}

function touchGesture(
  target: EventTarget,
  contents: Contents,
  id: number,
  points: Array<[number, number]>,
): void {
  const [startX, startY] = points[0]!;
  state.emit(
    'touchstart',
    { target, timeStamp: 10, touches: [{ identifier: id, clientX: startX, clientY: startY }] },
    contents,
  );
  for (const [index, [x, y]] of points.slice(1).entries()) {
    state.emit(
      'touchmove',
      {
        target,
        timeStamp: 10 + (index + 1) * 40,
        touches: [{ identifier: id, clientX: x, clientY: y }],
      },
      contents,
    );
  }
  const [endX, endY] = points.at(-1)!;
  state.emit(
    'touchend',
    {
      target,
      timeStamp: 120,
      touches: [],
      changedTouches: [{ identifier: id, clientX: endX, clientY: endY }],
    },
    contents,
  );
}

describe('ReaderSession swipe navigation and intra-chapter percentage targeting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.reset();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('turns forward/backward on horizontal swipes, suppresses trailing clicks, and keeps stationary taps', async () => {
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const onLocation = vi.fn();
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, onLocation, onTap);

    const contents = makeContents(true);
    const paragraph = document.createElement('p');

    touchGesture(paragraph, contents, 1, [
      [280, 300],
      [100, 310],
    ]);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');
    onTap.mockClear();

    state.emit('click', new MouseEvent('click', { clientX: 100, clientY: 310 }), contents);
    expect(onTap).not.toHaveBeenCalled();

    touchGesture(paragraph, contents, 2, [
      [300, 300],
      [302, 301],
    ]);
    state.emit('click', new MouseEvent('click', { clientX: 302, clientY: 301 }), contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');
    onTap.mockClear();

    touchGesture(paragraph, contents, 3, [
      [80, 300],
      [240, 292],
    ]);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('previous');
    session.destroy();
  });

  it('ignores multi-touch, vertical drift, interactive controls, and active selection during swipes', async () => {
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);

    const paragraph = document.createElement('p');
    const input = document.createElement('input');
    const cleanContents = makeContents(true);

    // Multi-touch gesture (second finger joins mid-swipe, lifts before first)
    state.emit(
      'touchstart',
      { target: paragraph, touches: [{ identifier: 1, clientX: 260, clientY: 200 }] },
      cleanContents,
    );
    state.emit(
      'touchstart',
      {
        target: paragraph,
        touches: [
          { identifier: 1, clientX: 240, clientY: 200 },
          { identifier: 2, clientX: 120, clientY: 210 },
        ],
      },
      cleanContents,
    );
    state.emit(
      'touchend',
      {
        target: paragraph,
        touches: [{ identifier: 1, clientX: 140, clientY: 200 }],
        changedTouches: [{ identifier: 2, clientX: 120, clientY: 210 }],
      },
      cleanContents,
    );
    state.emit(
      'touchend',
      {
        target: paragraph,
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }],
      },
      cleanContents,
    );

    // Excessive vertical drift, interactive control target, and non-collapsed selection
    touchGesture(paragraph, cleanContents, 3, [
      [240, 200],
      [140, 290],
    ]);
    touchGesture(input, cleanContents, 4, [
      [260, 200],
      [100, 200],
    ]);
    touchGesture(paragraph, makeContents(false), 5, [
      [80, 200],
      [220, 200],
    ]);

    expect(onTap).not.toHaveBeenCalled();
    session.destroy();
  });

  it('inverts intra-chapter semantic percentage and lands on target intra-chapter pages', async () => {
    expect(resolveSpinePercentageTarget((1 + 0 / 30) / 49, 49)?.sectionIndex).toBe(1);
    const mid = resolveSpinePercentageTarget((1 + 3 / 7) / 3, 3)!;
    expect([mid.sectionIndex, resolveSectionPageIndex(mid.sectionProgress, 7)]).toEqual([1, 3]);
    expect(resolveSectionPageIndex(resolveSpinePercentageTarget(1, 4)!.sectionProgress, 25)).toBe(
      24,
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      0.975,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    expect(state.manager.moveTo).toHaveBeenCalledWith({ left: 95 * 400, top: 0 }, 100 * 400);
    expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
      href: 'chapter-2.xhtml',
      spineIndex: 1,
      pageIndex: 95,
      pageCount: 100,
    });
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    const beforeScrubCfi = onLocation.mock.calls.at(-1)?.[0].cfi;

    // Cross-chapter scrub to 25% -> chapter-1.xhtml pageIndex 20 (page 21 of 40)
    onLocation.mockClear();
    expect(await session.jumpToPercentage(0.25)).toBe(true);
    const jumpCalls = onLocation.mock.calls.filter(([, origin]) => origin === 'jump');
    expect(jumpCalls).toHaveLength(1);
    expect(jumpCalls[0]).toEqual([
      expect.objectContaining({ href: 'chapter-1.xhtml', pageIndex: 20, pageCount: 40 }),
      'jump',
      { cfi: beforeScrubCfi, href: 'chapter-2.xhtml' },
    ]);

    // Intra-chapter page jump to page 12 -> pageIndex 11 (single relocation, no section reload)
    const beforePageJumpCfi = jumpCalls[0]![0].cfi;
    onLocation.mockClear();
    expect(await session.jumpToPage(12)).toBe(true);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ href: 'chapter-1.xhtml', pageIndex: 11, pageCount: 40 }),
      'jump',
      { cfi: beforePageJumpCfi, href: 'chapter-1.xhtml' },
    );

    // Server percentage sync within the open book (does not flag pending user navigation)
    onLocation.mockClear();
    let serverSyncPendingUserNav = true;
    const origReport = state.reportLocation.getMockImplementation();
    state.reportLocation.mockImplementationOnce(async () => {
      serverSyncPendingUserNav = session.hasPendingUserNavigation();
      await origReport?.();
    });
    expect(await session.displayServerPercentage(0.2)).toBe(true);
    expect(serverSyncPendingUserNav).toBe(false);
    expect(session.hasPendingUserNavigation()).toBe(false);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ href: 'chapter-1.xhtml', pageIndex: 16, pageCount: 40 }),
      'restore',
    );

    let userJumpPendingUserNav = false;
    state.reportLocation.mockImplementationOnce(async () => {
      userJumpPendingUserNav = session.hasPendingUserNavigation();
      await origReport?.();
    });
    expect(await session.jumpToPage(5)).toBe(true);
    expect(userJumpPendingUserNav).toBe(true);
    expect(session.hasPendingUserNavigation()).toBe(false);

    session.destroy();
  });

  it('targets spread indices consistently during 2-column spread percentage and page jumps', async () => {
    state.reset(
      [
        { href: 'chapter-1.xhtml', index: 0, pageCount: 8 },
        { href: 'chapter-2.xhtml', index: 1, pageCount: 12 },
      ],
      2,
    );
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 800));
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, 0.75, defaultAppearance, onLocation, vi.fn());

    // 0.75 across 2 chapters -> chapter 2 (6 spreads from 12 columns), spreadIndex 3 (columns 7-8)
    expect(state.manager.moveTo).toHaveBeenCalledWith({ left: 3 * 400, top: 0 }, 6 * 400);
    expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
      href: 'chapter-2.xhtml',
      pageIndex: 3,
      pageCount: 6,
    });

    onLocation.mockClear();
    state.manager.moveTo.mockClear();
    expect(await session.jumpToPage(5)).toBe(true);
    expect(state.manager.moveTo).toHaveBeenCalledWith({ left: 4 * 400, top: 0 }, 6 * 400);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        href: 'chapter-2.xhtml',
        cfi: 'epubcfi(/6/4!/4/2:9)',
        pageIndex: 4,
        pageCount: 6,
      }),
      'jump',
      { cfi: 'epubcfi(/6/4!/4/2:7)', href: 'chapter-2.xhtml' },
    );

    session.destroy();
  });

  it('binds relocation and return targets to the active jump when earlier page turns, resizes, or overlapping jumps emit delayed relocations', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback);
        }
        observe(): void {}
        disconnect(): void {}
      },
    );

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 640));
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    expect(onLocation.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:1)');

    // 1. Delayed relocation from an earlier page turn arrives while jumpToPercentage is reporting its scrub target.
    const delayedPageTurnLoc = state.locationAt(0, 2);
    let resolveTurn!: () => void;
    state.rendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTurn = resolve;
        }),
    );
    let finishScrubReport!: () => void;
    let notifyScrubReporting!: () => void;
    const scrubReporting = new Promise<void>((resolve) => {
      notifyScrubReporting = resolve;
    });
    state.reportLocation.mockImplementationOnce(async () => {
      notifyScrubReporting();
      await new Promise<void>((resolve) => {
        finishScrubReport = resolve;
      });
      state.emit('relocated', state.rendition.location);
    });

    onLocation.mockClear();
    const inFlightTurn = session.next();
    const scrubPromise = session.jumpToPercentage(0.25);
    await scrubReporting;

    // Earlier page turn resolves and emits its delayed page-2 relocation mid-scrub.
    resolveTurn();
    state.emit('relocated', delayedPageTurnLoc);
    await inFlightTurn;
    expect(onLocation).not.toHaveBeenCalled();

    // Scrub destination finishes reporting -> classified as 'jump' (never degraded to 'restore').
    finishScrubReport();
    expect(await scrubPromise).toBe(true);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2:21)',
        href: 'chapter-1.xhtml',
        pageIndex: 20,
      }),
      'jump',
      { cfi: 'epubcfi(/6/2!/4/2:1)', href: 'chapter-1.xhtml' },
    );
    expect(state.rendition.location?.start.cfi).toBe('epubcfi(/6/2!/4/2:21)');

    // Late duplicate or stale relocation after settlement cannot overwrite current CFI.
    state.emit('relocated', delayedPageTurnLoc);
    state.emit('relocated', state.locationAt(0, 21));
    expect(onLocation).toHaveBeenCalledOnce();

    // 2. Delayed relocation from an earlier ResizeObserver resize arrives during jumpToPage.
    state.rendition.resize.mockImplementationOnce((width: number) => {
      state.emit('resized', { width, height: 640 });
      state.setSilentPosition(0, 9, width);
    });
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 800, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    const delayedResizeLoc = state.locationAt(0, 9);

    let finishPageReport!: () => void;
    let notifyPageReporting!: () => void;
    const pageReporting = new Promise<void>((resolve) => {
      notifyPageReporting = resolve;
    });
    state.reportLocation.mockImplementationOnce(async () => {
      notifyPageReporting();
      await new Promise<void>((resolve) => {
        finishPageReport = resolve;
      });
      state.emit('relocated', state.rendition.location);
    });

    onLocation.mockClear();
    const pageJumpPromise = session.jumpToPage(30);
    await pageReporting;
    state.emit('relocated', delayedResizeLoc);
    expect(onLocation).not.toHaveBeenCalled();

    finishPageReport();
    expect(await pageJumpPromise).toBe(true);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2:30)',
        href: 'chapter-1.xhtml',
        pageIndex: 29,
      }),
      'jump',
      { cfi: 'epubcfi(/6/2!/4/2:9)', href: 'chapter-1.xhtml' },
    );

    // 3. Overlapping unsettled jumps preserve the original pre-jump returnTarget.
    let releaseFirstOverlap!: () => void;
    let notifyFirstOverlap!: () => void;
    const firstOverlapReady = new Promise<void>((resolve) => {
      notifyFirstOverlap = resolve;
    });
    state.reportLocation.mockImplementationOnce(async () => {
      notifyFirstOverlap();
      await new Promise<void>((resolve) => {
        releaseFirstOverlap = resolve;
      });
    });

    onLocation.mockClear();
    const firstOverlap = session.jumpToPercentage(0.1);
    await firstOverlapReady;
    const secondOverlap = session.jumpToPage(15);
    releaseFirstOverlap();

    expect(await firstOverlap).toBe(false);
    expect(await secondOverlap).toBe(true);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2:15)',
        href: 'chapter-1.xhtml',
        pageIndex: 14,
      }),
      'jump',
      { cfi: 'epubcfi(/6/2!/4/2:30)', href: 'chapter-1.xhtml' },
    );

    session.destroy();
  });

  it('aborts an in-flight display during a viewport resize and preserves the resized CFI', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback);
        }
        observe(): void {}
        disconnect(): void {}
      },
    );

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 640));
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      'epubcfi(/6/2!/4/2:6)',
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    expect(onLocation.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:6)');

    // 1. In-flight jumpToPercentage display rejected/aborted when ResizeObserver resizes viewport
    let notifyDisplayStarted!: () => void;
    const displayStarted = new Promise<void>((resolve) => {
      notifyDisplayStarted = resolve;
    });
    let abortInFlightDisplay!: (reason?: unknown) => void;
    state.rendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          abortInFlightDisplay = reject;
          notifyDisplayStarted();
        }),
    );
    state.rendition.resize.mockImplementationOnce((width: number) => {
      abortInFlightDisplay(new DOMException('Display aborted by resize', 'AbortError'));
      state.emit('resized', { width, height: 640 });
      queueMicrotask(() => {
        state.setPosition(0, 3, width);
      });
    });

    state.manager.moveTo.mockClear();
    onLocation.mockClear();
    const abortedJump = session.jumpToPercentage(0.75);
    await displayStarted;
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 800, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    expect(await abortedJump).toBe(false);
    await Promise.resolve();
    expect(state.manager.moveTo).not.toHaveBeenCalled();
    expect(onLocation.mock.calls.map(([, origin]) => origin)).toEqual(['restore']);
    expect(onLocation.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:3)');
    expect(state.rendition.location?.start.cfi).toBe('epubcfi(/6/2!/4/2:3)');

    // 2. In-flight display superseded/aborted by epub.js early-resolve resize reflow + displayCfi abort
    let notifyEarlyStarted!: () => void;
    const earlyStarted = new Promise<void>((resolve) => {
      notifyEarlyStarted = resolve;
    });
    let finishEarlyDisplay!: () => void;
    state.rendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishEarlyDisplay = resolve;
          notifyEarlyStarted();
        }),
    );
    state.rendition.resize.mockImplementationOnce((width: number) => {
      finishEarlyDisplay();
      state.emit('resized', { width, height: 640 });
      state.setPosition(0, 6, width);
    });

    const inFlightJump2 = session.jumpToPercentage(0.9);
    await earlyStarted;
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 400, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    expect(await inFlightJump2).toBe(false);
    expect(state.manager.moveTo).not.toHaveBeenCalled();
    expect(onLocation.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:6)');
    expect(state.rendition.location?.start.cfi).toBe('epubcfi(/6/2!/4/2:6)');

    // 3. In-flight displayCfi aborted during resize preserves resized CFI
    let rejectCfiDisplay!: (reason?: unknown) => void;
    state.rendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCfiDisplay = reject;
        }),
    );
    state.rendition.resize.mockImplementationOnce((width: number) => {
      rejectCfiDisplay(new DOMException('Display aborted by resize', 'AbortError'));
      state.emit('resized', { width, height: 640 });
      setTimeout(() => {
        state.setPosition(0, 4, width);
      }, 0);
    });

    onLocation.mockClear();
    const abortedCfiDisplay = session.displayCfi('epubcfi(/6/4!/4/2:50)');
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 600, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    expect(await abortedCfiDisplay).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onLocation.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(onLocation.mock.calls.every(([, origin]) => origin === 'restore')).toBe(true);
    expect(onLocation.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:4)');
    expect(state.rendition.location?.start.cfi).toBe('epubcfi(/6/2!/4/2:4)');

    session.destroy();
  });
});
