// @vitest-environment jsdom

import type { Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

const { createMockSpineContentHook, mockBook, mockRendition } = vi.hoisted(() => {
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

  const sections = [
    { href: 'first.xhtml', index: 0 },
    { href: 'second.xhtml', index: 1 },
  ];
  const rendition = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined as { start: { cfi: string } } | undefined,
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    display: vi.fn(async () => {}),
    next: vi.fn(async () => {}),
    prev: vi.fn(async () => {}),
    getContents: vi.fn((): unknown[] => []),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    packaging: { navPath: '', ncxPath: '' },
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of sections) {
          visit(section);
        }
      }),
    },
    navigation: { toc: [] },
  };
  return { createMockSpineContentHook, mockBook: book, mockRendition: rendition };
});

vi.mock('epubjs', () => ({ default: vi.fn(() => mockBook) }));

import { ReaderSession } from './session';

function makeLocation(cfi: string, href = 'first.xhtml', index = 0): Location {
  return {
    start: {
      cfi,
      href,
      index,
      percentage: index / 2,
      displayed: { page: 1, total: 4 },
    },
  } as Location;
}

function getRelocatedListener(): (location: Location) => void {
  const listener = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
  if (typeof listener !== 'function') {
    throw new Error('Expected relocated listener');
  }
  return listener;
}

function getResizedListener(): () => void {
  const listener = mockRendition.on.mock.calls.find(([name]) => name === 'resized')?.[1];
  if (typeof listener !== 'function') {
    throw new Error('Expected resized listener');
  }
  return listener;
}

describe('ReaderSession in-flight display abort during viewport resize', () => {
  let resizeCallbacks: ResizeObserverCallback[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resizeCallbacks = [];
    mockRendition.display.mockImplementation(async () => {});
    mockRendition.next.mockImplementation(async () => {});
    mockRendition.prev.mockImplementation(async () => {});
    mockRendition.getContents.mockReturnValue([]);
    mockRendition.location = undefined;
    mockBook.spine.hooks.content = createMockSpineContentHook();

    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createViewport(width = 360, height = 640): HTMLDivElement {
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height));
    return viewport;
  }

  function triggerResize(width: number, height: number): void {
    resizeCallbacks[0]?.(
      [{ contentRect: { width, height } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
  }

  it('aborts an in-flight display during a viewport resize and preserves the final CFI', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const abortedTargetCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      createViewport(360, 640),
      initialCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRelocatedListener();
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    let abortInFlightDisplay!: (reason?: unknown) => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          abortInFlightDisplay = reject;
        }),
    );
    mockRendition.resize.mockImplementationOnce(() => {
      abortInFlightDisplay(new DOMException('Display aborted during resize', 'AbortError'));
      relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    });

    const inFlightDisplay = session.displayCfi(abortedTargetCfi);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(abortedTargetCfi);

    triggerResize(480, 720);

    await expect(inFlightDisplay).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: initialCfi, href: 'first.xhtml' }),
      'restore',
    );

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);

    session.destroy();
  });

  it('cancels an in-flight server-location display superseded during a resize and keeps the final CFI', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const finalCfi = 'epubcfi(/6/4!/4/8/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      createViewport(360, 640),
      initialCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRelocatedListener();
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    let resolveInFlightChapter!: () => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveInFlightChapter = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        mockRendition.location = { start: { cfi: finalCfi } };
        relocated(makeLocation(finalCfi, 'second.xhtml', 1));
      });

    const inFlightServerDisplay = session.displayServerLocation('//body/DocFragment[2]/body/p[2]');
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('second.xhtml');

    triggerResize(520, 700);
    const replacementDisplay = session.displayCfi(finalCfi);
    resolveInFlightChapter();

    await expect(inFlightServerDisplay).resolves.toBe(false);
    await expect(replacementDisplay).resolves.toBe(true);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(520, 700);
    expect(mockRendition.display.mock.calls).toEqual([['second.xhtml'], [finalCfi]]);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: finalCfi, href: 'second.xhtml' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('navigation');

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(finalCfi);

    session.destroy();
  });

  it('reports restore rather than navigation when a resize aborts an in-flight navigation and reflows the starting column CFI', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const reflowedCfi = 'epubcfi(/6/2!/4/2/1:18)';
    const abortedTargetCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      createViewport(360, 640),
      initialCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRelocatedListener();
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    let abortInFlightDisplay!: (reason?: unknown) => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          abortInFlightDisplay = reject;
        }),
    );
    mockRendition.resize.mockImplementationOnce(() => {
      // Synchronous resize relocation fires with a reflowed column start CFI before promise catch microtasks run.
      mockRendition.location = { start: { cfi: reflowedCfi } };
      relocated(makeLocation(reflowedCfi, 'first.xhtml', 0));
      abortInFlightDisplay(new DOMException('Display aborted during resize', 'AbortError'));
    });

    const inFlightDisplay = session.displayCfi(abortedTargetCfi);
    triggerResize(500, 720);

    await expect(inFlightDisplay).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(500, 720);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: reflowedCfi, href: 'first.xhtml' }),
      'restore',
    );

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(reflowedCfi);

    session.destroy();
  });

  it('handles direct EPUB.js resized events and ignores stale relocations in the empty-view gap after manager.clear()', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const settledCfi = 'epubcfi(/6/2!/4/8/1:0)';
    const reflowedCfi = 'epubcfi(/6/2!/4/8/1:14)';
    const abortedTargetCfi = 'epubcfi(/6/4!/4/6/1:0)';
    const onLocation = vi.fn();
    const expandableRendition = mockRendition as typeof mockRendition & {
      currentLocation?: () => Location | Record<string, never>;
      views?: () => Array<{ displayed: boolean }>;
    };

    let displayedViews: Array<{ displayed: boolean }> = [{ displayed: true }];
    let liveLocation: Location | Record<string, never> = makeLocation(initialCfi, 'first.xhtml', 0);
    expandableRendition.views = () => displayedViews;
    expandableRendition.currentLocation = () => liveLocation;

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        createViewport(360, 640),
        initialCfi,
        null,
        null,
        defaultAppearance,
        onLocation,
        vi.fn(),
      );
      const relocated = getRelocatedListener();
      const resized = getResizedListener();
      mockRendition.location = { start: { cfi: initialCfi } };
      relocated(makeLocation(initialCfi, 'first.xhtml', 0));
      onLocation.mockClear();
      mockRendition.display.mockClear();

      // Settle settledCfi eagerly via displayCfi.
      mockRendition.display.mockImplementationOnce(async () => {
        liveLocation = makeLocation(settledCfi, 'first.xhtml', 0);
      });
      await expect(session.displayCfi(settledCfi)).resolves.toBe(true);
      expect(onLocation.mock.calls.map(([loc, origin]) => [loc.cfi, origin])).toEqual([
        [settledCfi, 'navigation'],
      ]);
      onLocation.mockClear();

      // Start an in-flight navigation to chapter 2, then simulate EPUB.js's own window/orientation
      // resize firing 'resized' directly (without ResizeObserver) and clearing views via manager.clear().
      let rejectAbortedDisplay!: (reason?: unknown) => void;
      mockRendition.display.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectAbortedDisplay = reject;
          }),
      );
      const inFlightDisplay = session.displayCfi(abortedTargetCfi);

      // Simulate manager.clear() emptying views and emitting 'resized' before the replacement view displays.
      displayedViews = [];
      liveLocation = {};
      resized();
      rejectAbortedDisplay(
        new DOMException('Display aborted during orientation resize', 'AbortError'),
      );
      await expect(inFlightDisplay).resolves.toBe(false);

      // While views are still empty after manager.clear(), a delayed stale RAF from initialCfi must be ignored
      // and must not clobber rendition.location away from settledCfi.
      mockRendition.location = { start: { cfi: initialCfi } };
      relocated(makeLocation(initialCfi, 'first.xhtml', 0));
      expect(onLocation).not.toHaveBeenCalled();
      expect(mockRendition.location?.start.cfi).toBe(settledCfi);

      // Once the resized view displays at reflowedCfi, it settles cleanly with 'restore' origin.
      displayedViews = [{ displayed: true }];
      liveLocation = makeLocation(reflowedCfi, 'first.xhtml', 0);
      mockRendition.location = { start: { cfi: reflowedCfi } };
      relocated(makeLocation(reflowedCfi, 'first.xhtml', 0));

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: reflowedCfi, href: 'first.xhtml' }),
        'restore',
      );
    } finally {
      session.destroy();
      delete expandableRendition.views;
      delete expandableRendition.currentLocation;
    }
  });

  it('defers ResizeObserver viewport resizes during an in-flight next() page turn until the new CFI settles', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const turnedCfi = 'epubcfi(/6/2!/4/8/1:0)';
    const onLocation = vi.fn();
    const expandableRendition = mockRendition as typeof mockRendition & {
      currentLocation?: () => Location;
    };
    let liveLocation = makeLocation(initialCfi, 'first.xhtml', 0);
    expandableRendition.currentLocation = () => liveLocation;

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        createViewport(360, 640),
        initialCfi,
        null,
        null,
        defaultAppearance,
        onLocation,
        vi.fn(),
      );
      const relocated = getRelocatedListener();
      mockRendition.location = { start: { cfi: initialCfi } };
      relocated(liveLocation);
      onLocation.mockClear();

      let resolveTurn!: () => void;
      mockRendition.next.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveTurn = () => {
              liveLocation = makeLocation(turnedCfi, 'first.xhtml', 0);
              resolve();
            };
          }),
      );

      let cfiDuringDeferredResize: string | undefined;
      mockRendition.resize.mockImplementationOnce(() => {
        cfiDuringDeferredResize = mockRendition.location?.start.cfi;
      });

      const pendingTurn = session.next();
      // Immersive system bar transition resizes the viewport while next() is still in flight.
      triggerResize(360, 700);
      expect(mockRendition.resize).not.toHaveBeenCalled();

      resolveTurn();
      await pendingTurn;

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: turnedCfi, href: 'first.xhtml' }),
        'navigation',
      );
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(360, 700);
      expect(cfiDuringDeferredResize).toBe(turnedCfi);
    } finally {
      session.destroy();
      delete expandableRendition.currentLocation;
    }
  });
});
