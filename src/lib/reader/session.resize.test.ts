// @vitest-environment jsdom

import type { Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

const { mockBook, mockRendition } = vi.hoisted(() => {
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
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of sections) {
          visit(section);
        }
      }),
    },
    navigation: { toc: [] },
  };
  return { mockBook: book, mockRendition: rendition };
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
    mockRendition.next.mockImplementation(async () => {});
    mockRendition.prev.mockImplementation(async () => {});
    mockRendition.getContents.mockReturnValue([]);
    mockRendition.location = undefined;
    mockRendition.started = Promise.resolve();
    delete (mockRendition as { q?: unknown; manager?: unknown }).q;
    delete (mockRendition as { q?: unknown; manager?: unknown }).manager;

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

  it('retries next and previous page steps when a concurrent viewport resize clears the in-flight step', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const secondCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      createViewport(412, 867),
      firstCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRelocatedListener();
    mockRendition.location = { start: { cfi: firstCfi } };
    relocated(makeLocation(firstCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // Simulate EPUB.js DefaultViewManager.next() swallowing an aborted append when ReaderChrome
    // finishes hiding Android system bars (resizing 412x867 -> 412x915) mid-turn, followed by
    // the retried next() advancing to Chapter 2.
    let resolveAbortedNext!: () => void;
    mockRendition.next
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveAbortedNext = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        mockRendition.location = { start: { cfi: secondCfi } };
        relocated(makeLocation(secondCfi, 'second.xhtml', 1));
      });
    mockRendition.resize.mockImplementationOnce(() => {
      // EPUB.js rendition.onResized re-displays the pre-step location.start.cfi
      relocated(makeLocation(firstCfi, 'first.xhtml', 0));
      resolveAbortedNext();
    });

    const stepNext = session.next();
    expect(mockRendition.next).toHaveBeenCalledTimes(1);

    triggerResize(412, 915);
    await stepNext;

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);
    expect(mockRendition.next).toHaveBeenCalledTimes(2);
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ cfi: secondCfi, href: 'second.xhtml' }),
      'navigation',
    ]);

    // Also verify a resize during reportLocation's post-step animation frame on a queued rendition
    // retries previous() back to Chapter 1.
    const queuedRendition = mockRendition as typeof mockRendition & {
      q?: object;
      manager?: { rendered?: boolean };
    };
    queuedRendition.q = {};
    queuedRendition.manager = { rendered: true };
    onLocation.mockClear();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(16));
      return 1;
    });

    mockRendition.prev
      .mockImplementationOnce(async () => {
        // EPUB.js schedules reportedLocationAfterRAF; before it fires, a resize clears views.
        window.requestAnimationFrame(() => {
          triggerResize(412, 867);
        });
      })
      .mockImplementationOnce(async () => {
        window.requestAnimationFrame(() => {
          mockRendition.location = { start: { cfi: firstCfi } };
          relocated(makeLocation(firstCfi, 'first.xhtml', 0));
        });
      });

    await session.previous();

    expect(mockRendition.prev).toHaveBeenCalledTimes(2);
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ cfi: firstCfi, href: 'first.xhtml' }),
      'navigation',
    ]);

    delete queuedRendition.q;
    session.destroy();
  });

  it('buffers viewport resizes observed before rendition.started and flushes them once started', async () => {
    let resolveStarted!: () => void;
    mockRendition.started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      createViewport(412, 867),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    // ResizeObserver fires while book archive is still opening (before rendition.started resolves).
    triggerResize(412, 915);
    expect(mockRendition.resize).not.toHaveBeenCalled();

    resolveStarted();
    await openPromise;

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);
    session.destroy();
  });

  it('retries server XPath and percentage restores when aborted by a concurrent viewport resize', async () => {
    const doc = document.implementation.createHTMLDocument('');
    doc.body.innerHTML = '<h1>Chapter 2</h1><p>Restored paragraph</p>';
    const paragraphCfi = 'epubcfi(/6/4!/4/4/1:0)';
    const abortedError = Object.assign(new Error('EPUB view destroyed before display completed.'), {
      name: 'TurnleafViewDisplayAborted',
    });

    const session = new ReaderSession('book.epub');
    await session.open(
      createViewport(412, 867),
      'epubcfi(/6/2!/4/2/1:0)',
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.location = { start: { cfi: 'epubcfi(/6/2!/4/2/1:0)' } };
    mockRendition.display.mockClear();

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

  it('clears pending navigation when a boundary page step settles without movement so subsequent resizes preserve the active CFI', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const lastCfi = 'epubcfi(/6/4!/4/8/1:0)';
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      createViewport(412, 915),
      firstCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRelocatedListener();
    mockRendition.location = { start: { cfi: firstCfi } };
    relocated(makeLocation(firstCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // 1. Start-of-book boundary step on a queued rendition: prev() emits relocated at the same
    // start CFI after requestAnimationFrame without moving pages, then a viewport resize follows.
    const queuedRendition = mockRendition as typeof mockRendition & {
      q?: object;
      manager?: { rendered?: boolean };
    };
    queuedRendition.q = {};
    queuedRendition.manager = { rendered: true };
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(16));
      return 1;
    });
    mockRendition.prev.mockImplementationOnce(async () => {
      window.requestAnimationFrame(() => {
        relocated(makeLocation(firstCfi, 'first.xhtml', 0));
      });
    });

    await session.previous();

    expect(mockRendition.prev).toHaveBeenCalledTimes(1);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: firstCfi, href: 'first.xhtml' }),
      'restore',
    );

    triggerResize(504, 720);

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(504, 720);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(firstCfi);

    // 2. End-of-book boundary step without emitting relocated: next() resolves at lastCfi without
    // movement, then both a viewport resize and an appearance reflow still preserve lastCfi.
    delete queuedRendition.q;
    mockRendition.location = { start: { cfi: lastCfi } };
    relocated(makeLocation(lastCfi, 'second.xhtml', 1));
    onLocation.mockClear();
    mockRendition.resize.mockClear();
    mockRendition.display.mockClear();

    await session.next();
    expect(mockRendition.next).toHaveBeenCalledTimes(1);
    expect(onLocation).not.toHaveBeenCalled();

    triggerResize(360, 640);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(360, 640);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastCfi);

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastCfi);

    session.destroy();
  });
});
