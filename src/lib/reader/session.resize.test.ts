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

describe('ReaderSession in-flight display abort during viewport resize', () => {
  let resizeCallbacks: ResizeObserverCallback[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resizeCallbacks = [];
    mockRendition.display.mockImplementation(async () => {});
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

  it('preserves the explicit saved target when resize clears or aborts display while an older cached location is still populated', async () => {
    const staleCachedCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const savedTargetCfi = 'epubcfi(/6/4!/4/12/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    // Pre-populate rendition.location with an older cached CFI before open() restores savedTargetCfi.
    mockRendition.location = { start: { cfi: staleCachedCfi } };

    let attempt = 0;
    mockRendition.display.mockImplementation(async (target?: string) => {
      attempt += 1;
      if (attempt === 1) {
        triggerResize(412, 891);
        const aborted = new Error('EPUB view destroyed before display completed.');
        aborted.name = 'TurnleafViewDisplayAborted';
        throw aborted;
      }
      if (target === savedTargetCfi) {
        mockRendition.location = { start: { cfi: savedTargetCfi } };
        getRelocatedListener()(makeLocation(savedTargetCfi, 'second.xhtml', 1));
      }
    });

    await session.open(
      createViewport(360, 640),
      savedTargetCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 891);
    expect(mockRendition.display.mock.calls).toEqual([[savedTargetCfi], [savedTargetCfi]]);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: savedTargetCfi, href: 'second.xhtml' }),
      'restore',
    );

    // Once open, a mid-session displayCfi aborted by view destruction resolves false and preserves savedTargetCfi.
    const jumpTargetCfi = 'epubcfi(/6/4!/4/20/1:0)';
    onLocation.mockClear();
    mockRendition.display.mockClear();
    mockRendition.resize.mockClear();
    mockRendition.display.mockImplementationOnce(async () => {
      triggerResize(504, 800);
      const aborted = new Error('EPUB view destroyed before display completed.');
      aborted.name = 'TurnleafViewDisplayAborted';
      throw aborted;
    });

    await expect(session.displayCfi(jumpTargetCfi)).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(504, 800);
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedTargetCfi);

    session.destroy();
  });

  it('reports changed-CFI resize relocations as restore without consuming a pending directional page step', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const resizeShiftedCfi = 'epubcfi(/6/2!/4/4/1:0)';
    const steppedPageCfi = 'epubcfi(/6/2!/4/10/1:0)';
    const onLocation = vi.fn();

    const nextMock = vi.fn<() => Promise<void>>();
    (mockRendition as typeof mockRendition & { next?: typeof nextMock }).next = nextMock;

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

    let finishNextStep!: () => void;
    nextMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextStep = () => {
            mockRendition.location = { start: { cfi: steppedPageCfi } };
            relocated(makeLocation(steppedPageCfi, 'first.xhtml', 0));
            resolve();
          };
        }),
    );

    mockRendition.resize.mockImplementationOnce(() => {
      mockRendition.location = { start: { cfi: resizeShiftedCfi } };
      relocated(makeLocation(resizeShiftedCfi, 'first.xhtml', 0));
    });

    const stepPromise = session.next();
    // Defer an appearance fontSize change while next() is in flight.
    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(mockRendition.display).not.toHaveBeenCalled();

    // Trigger a changed-CFI resize relocation BEFORE next() completes.
    triggerResize(504, 760);

    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: resizeShiftedCfi }),
      'restore',
    );
    // Deferred appearance reflow must NOT drain prematurely on the resize relocation.
    expect(mockRendition.display).not.toHaveBeenCalled();

    // Now finish the actual directional step: it reports 'navigation' and drains reflow on steppedPageCfi.
    finishNextStep();
    await stepPromise;

    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ cfi: steppedPageCfi }),
      'navigation',
    ]);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(steppedPageCfi);

    session.destroy();
  });

  it('retries server XPath and percentage restores when aborted by a concurrent viewport resize even with a stale cached location', async () => {
    const staleCachedCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const paragraphCfi = 'epubcfi(/6/4!/4/4/1:0)';
    const doc = document.implementation.createHTMLDocument('');
    doc.body.innerHTML = '<h1>Chapter 2</h1><p>Restored paragraph</p>';
    const abortedError = Object.assign(new Error('EPUB view destroyed before display completed.'), {
      name: 'TurnleafViewDisplayAborted',
    });

    const session = new ReaderSession('book.epub');
    await session.open(
      createViewport(412, 867),
      staleCachedCfi,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.location = { start: { cfi: staleCachedCfi } };
    getRelocatedListener()(makeLocation(staleCachedCfi, 'first.xhtml', 0));
    mockRendition.display.mockClear();
    mockRendition.resize.mockClear();

    mockRendition.display
      .mockImplementationOnce(async () => {
        triggerResize(412, 915);
        throw abortedError;
      })
      .mockImplementationOnce(async () => {
        mockRendition.getContents.mockReturnValue([
          {
            sectionIndex: 1,
            document: doc,
            cfiFromRange: () => paragraphCfi,
            cfiFromNode: () => paragraphCfi,
            range: () => doc.createRange(),
          },
        ]);
      })
      .mockImplementationOnce(async () => {
        mockRendition.location = { start: { cfi: paragraphCfi } };
      });

    await expect(session.displayServerLocation('//body/DocFragment[2]/body/p[1]')).resolves.toBe(
      true,
    );
    expect(mockRendition.display.mock.calls).toEqual([
      ['second.xhtml'],
      ['second.xhtml'],
      [paragraphCfi],
    ]);

    mockRendition.display.mockClear();
    mockRendition.display
      .mockImplementationOnce(async () => {
        triggerResize(412, 867);
        throw abortedError;
      })
      .mockImplementationOnce(async () => {});

    await expect(session.displayServerPercentage(0.5)).resolves.toBe(true);
    expect(mockRendition.display.mock.calls).toEqual([['second.xhtml'], ['second.xhtml']]);

    session.destroy();
  });

  it('re-displays the active chapter when a post-open resize clears views before relocated fires', async () => {
    const simulatedViews: unknown[] = [];
    const manager = {
      isRendered: () => true,
      views: simulatedViews,
    };
    (mockRendition as typeof mockRendition & { manager?: unknown }).manager = manager;
    mockRendition.display.mockImplementation(async () => {
      simulatedViews.splice(0, simulatedViews.length, { id: 'chapter-1' });
    });
    mockRendition.resize.mockImplementationOnce(() => {
      simulatedViews.length = 0;
    });

    try {
      const session = new ReaderSession('book.epub');
      await session.open(
        createViewport(411, 914),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      expect(simulatedViews).toHaveLength(1);
      expect(mockRendition.location).toBeUndefined();

      mockRendition.display.mockClear();
      mockRendition.resize.mockClear();
      triggerResize(411, 866);

      await vi.waitFor(() => {
        expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(411, 866);
        expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith();
        expect(simulatedViews).toHaveLength(1);
      });

      session.destroy();
    } finally {
      delete (mockRendition as typeof mockRendition & { manager?: unknown }).manager;
    }
  });

  it('retires same-CFI settled navigations and async boundary steps so deferred appearance reflow flushes', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const onLocation = vi.fn();
    const prevMock = vi.fn<() => Promise<void>>();
    (mockRendition as typeof mockRendition & { prev?: typeof prevMock }).prev = prevMock;

    try {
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

      // 1. Navigating to the already-displayed CFI emits a same-CFI relocated event; deferred reflow must flush.
      let settleSameCfiDisplay!: () => void;
      mockRendition.display.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            settleSameCfiDisplay = resolve;
          }),
      );

      const samePageJump = session.displayCfi(initialCfi);
      session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);

      settleSameCfiDisplay();
      await expect(samePageJump).resolves.toBe(true);
      mockRendition.display.mockClear();

      relocated(makeLocation(initialCfi, 'first.xhtml', 0));
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);

      // 2. Async start-of-book boundary previous() emitting same-CFI relocated also retires pending navigation.
      mockRendition.display.mockClear();
      prevMock.mockImplementationOnce(async () => {
        setTimeout(() => {
          relocated(makeLocation(initialCfi, 'first.xhtml', 0));
        }, 0);
      });

      const boundaryPrev = session.previous();
      session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
      await boundaryPrev;
      await vi.waitFor(() => {
        expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);
      });

      session.destroy();
    } finally {
      delete (mockRendition as typeof mockRendition & { prev?: unknown }).prev;
    }
  });

  it('preserves post-open chapter target before relocated and reports pre-step resize anchor as restore', async () => {
    const ch1Cfi = 'epubcfi(/6/2!/4/2/1:0)';
    const ch1ShiftedAnchorCfi = 'epubcfi(/6/2!/4/4/1:0)';
    const ch1NextPageCfi = 'epubcfi(/6/2!/4/8/1:0)';
    const simulatedViews: unknown[] = [{ id: 'chapter-1' }];
    const manager = {
      isRendered: () => true,
      views: simulatedViews,
    };
    const nextMock = vi.fn<() => Promise<void>>();
    (
      mockRendition as typeof mockRendition & { manager?: unknown; next?: typeof nextMock }
    ).manager = manager;
    (mockRendition as typeof mockRendition & { manager?: unknown; next?: typeof nextMock }).next =
      nextMock;

    const onLocation = vi.fn();
    try {
      const session = new ReaderSession('book.epub');
      await session.open(
        createViewport(400, 800),
        ch1Cfi,
        null,
        null,
        defaultAppearance,
        onLocation,
        vi.fn(),
      );
      const relocated = getRelocatedListener();
      mockRendition.location = { start: { cfi: ch1Cfi } };
      relocated(makeLocation(ch1Cfi, 'first.xhtml', 0));

      // 1. Post-open jump to Chapter 2 before relocated fires: resize clearing views must re-display 'second.xhtml', not revert to ch1Cfi.
      mockRendition.display.mockClear();
      mockRendition.resize.mockClear();
      mockRendition.display.mockImplementation(async () => {
        simulatedViews.splice(0, simulatedViews.length, { id: 'chapter-2' });
      });
      mockRendition.resize.mockImplementationOnce(() => {
        simulatedViews.length = 0;
      });

      await expect(session.displayServerPercentage(0.5)).resolves.toBe(true);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('second.xhtml');

      mockRendition.display.mockClear();
      triggerResize(420, 820);
      await vi.waitFor(() => {
        expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('second.xhtml');
      });

      // Settle back on ch1Cfi, then trigger a view-clearing resize mid-next() so navigateStep's
      // restoreStepAnchorAfterResize reports 'restore' without consuming userNavigationPending before next() finishes.
      mockRendition.location = { start: { cfi: ch1Cfi } };
      relocated(makeLocation(ch1Cfi, 'first.xhtml', 0));
      onLocation.mockClear();
      mockRendition.display.mockClear();

      mockRendition.resize.mockImplementationOnce(() => {
        simulatedViews.length = 0;
      });
      mockRendition.display.mockImplementation(async (target?: string) => {
        simulatedViews.splice(0, simulatedViews.length, { id: 'chapter-1' });
        if (target === ch1Cfi) {
          mockRendition.location = { start: { cfi: ch1ShiftedAnchorCfi } };
          relocated(makeLocation(ch1ShiftedAnchorCfi, 'first.xhtml', 0));
        }
      });
      nextMock
        .mockImplementationOnce(async () => {
          triggerResize(440, 820);
        })
        .mockImplementationOnce(async () => {
          mockRendition.location = { start: { cfi: ch1NextPageCfi } };
          relocated(makeLocation(ch1NextPageCfi, 'first.xhtml', 0));
        });

      const stepPromise = session.next();
      session.applyAppearance({ ...defaultAppearance, fontSize: 26 });
      await stepPromise;

      expect(onLocation.mock.calls).toEqual([
        [expect.objectContaining({ cfi: ch1ShiftedAnchorCfi }), 'restore'],
        [expect.objectContaining({ cfi: ch1NextPageCfi }), 'navigation'],
      ]);
      expect(mockRendition.display.mock.calls).toEqual([[ch1Cfi], [ch1NextPageCfi]]);

      session.destroy();
    } finally {
      delete (mockRendition as typeof mockRendition & { manager?: unknown; next?: unknown })
        .manager;
      delete (mockRendition as typeof mockRendition & { manager?: unknown; next?: unknown }).next;
    }
  });
});
