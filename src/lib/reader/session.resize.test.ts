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
    display: vi.fn(async (_target?: string) => {}),
    getContents: vi.fn((): unknown[] => []),
    resize: vi.fn((_width?: number, _height?: number, _epubcfi?: string) => {}),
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

function getEventListener(eventName: string): (...args: unknown[]) => void {
  const listener = mockRendition.on.mock.calls.find(([name]) => name === eventName)?.[1];
  if (typeof listener !== 'function') {
    throw new Error(`Expected ${eventName} listener`);
  }
  return listener as (...args: unknown[]) => void;
}

function getRelocatedListener(): (location: Location) => void {
  return getEventListener('relocated') as (location: Location) => void;
}

function createViewAbortError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = 'TurnleafViewDisplayAborted';
  return error;
}

describe('ReaderSession in-flight display retry and recovery during viewport resize', () => {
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

  it('retries TurnleafViewDisplayAborted across displayCfi, display, and displayServerLocation while suppressing stale onResized restores', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const targetCfi = 'epubcfi(/6/4!/4/6/1:0)';
    const xpathResolvedCfi = 'epubcfi(/6/4!/4/4/1:0)';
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
    const resized = getEventListener('resized');
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // 1. displayCfi retries at resized viewport and clears rendition.location before Rendition.onResized checks it.
    let abortFirstCfiAttempt!: (reason?: unknown) => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortFirstCfiAttempt = reject;
          }),
      )
      .mockImplementationOnce(async (target?: string) => {
        expect(target).toBe(targetCfi);
        mockRendition.location = { start: { cfi: targetCfi } };
        relocated(makeLocation(targetCfi, 'second.xhtml', 1));
      });
    mockRendition.resize.mockImplementationOnce(() => {
      abortFirstCfiAttempt(createViewAbortError());
      resized({ width: 480, height: 720 });
      // Mimic epub.js Rendition.onResized: only restores if this.location?.start exists after emitting 'resized'.
      if (mockRendition.location?.start?.cfi) {
        void mockRendition.display(mockRendition.location.start.cfi);
      }
    });

    const inFlightCfi = session.displayCfi(targetCfi);
    triggerResize(480, 720);

    await expect(inFlightCfi).resolves.toBe(true);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(mockRendition.display.mock.calls).toEqual([[targetCfi], [targetCfi]]);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: targetCfi, href: 'second.xhtml' }),
      'navigation',
    );

    // 2. display(href) retries TurnleafViewDisplayAborted at resized viewport.
    onLocation.mockClear();
    mockRendition.display.mockClear();
    let abortHrefAttempt!: (reason?: unknown) => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortHrefAttempt = reject;
          }),
      )
      .mockImplementationOnce(async (target?: string) => {
        expect(target).toBe('first.xhtml');
        mockRendition.location = { start: { cfi: initialCfi } };
        relocated(makeLocation(initialCfi, 'first.xhtml', 0));
      });
    mockRendition.resize.mockImplementationOnce(() => {
      abortHrefAttempt(createViewAbortError());
      resized({ width: 500, height: 740 });
    });

    const inFlightHref = session.display('first.xhtml');
    triggerResize(500, 740);
    await expect(inFlightHref).resolves.toBeUndefined();
    expect(mockRendition.display.mock.calls).toEqual([['first.xhtml'], ['first.xhtml']]);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: initialCfi, href: 'first.xhtml' }),
      'navigation',
    );

    // 3. displayServerLocation (displayXPath) retries across resizes during both section.href and passage CFI display.
    onLocation.mockClear();
    mockRendition.display.mockClear();
    const doc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One</p><p>Two</p></body></html>',
      'application/xhtml+xml',
    );
    mockRendition.getContents.mockReturnValue([
      {
        document: doc,
        window,
        sectionIndex: 1,
        cfiFromRange: () => xpathResolvedCfi,
        cfiFromNode: () => xpathResolvedCfi,
        range: () => doc.createRange(),
      },
    ]);
    let abortXPathSection!: (reason?: unknown) => void;
    let abortXPathCfi!: (reason?: unknown) => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortXPathSection = reject;
          }),
      )
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortXPathCfi = reject;
          }),
      )
      .mockImplementationOnce(async (target?: string) => {
        expect(target).toBe(xpathResolvedCfi);
        mockRendition.location = { start: { cfi: xpathResolvedCfi } };
        relocated(makeLocation(xpathResolvedCfi, 'second.xhtml', 1));
      });
    mockRendition.resize
      .mockImplementationOnce(() => {
        abortXPathSection(createViewAbortError());
        resized({ width: 510, height: 760 });
      })
      .mockImplementationOnce(() => {
        abortXPathCfi(createViewAbortError());
        resized({ width: 520, height: 780 });
      });

    const serverXPathPromise = session.displayServerLocation('//body/DocFragment[2]/body/p[2]');
    triggerResize(510, 760);
    await vi.waitFor(() => expect(mockRendition.display).toHaveBeenCalledWith(xpathResolvedCfi));
    triggerResize(520, 780);

    await expect(serverXPathPromise).resolves.toBe(true);
    expect(mockRendition.display.mock.calls).toEqual([
      ['second.xhtml'],
      ['second.xhtml'],
      [xpathResolvedCfi],
      [xpathResolvedCfi],
    ]);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: xpathResolvedCfi, href: 'second.xhtml' }),
      'restore',
    );

    session.destroy();
  });

  it('restores the snapshot CFI when a resized display fails with a non-retryable error', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const abortedTargetCfi = 'epubcfi(/6/99!/4/2/1:0)';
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
    const resized = getEventListener('resized');
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(makeLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    let abortInFlightDisplay!: (reason?: unknown) => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortInFlightDisplay = reject;
          }),
      )
      .mockImplementationOnce(async (target?: string) => {
        expect(target).toBe(initialCfi);
        mockRendition.location = { start: { cfi: initialCfi } };
        relocated(makeLocation(initialCfi, 'first.xhtml', 0));
      });
    mockRendition.resize.mockImplementationOnce(() => {
      resized({ width: 480, height: 720 });
      abortInFlightDisplay(new Error('No Section Found'));
    });

    const inFlightDisplay = session.displayCfi(abortedTargetCfi);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(abortedTargetCfi);

    triggerResize(480, 720);

    await expect(inFlightDisplay).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(mockRendition.display.mock.calls).toEqual([[abortedTargetCfi], [initialCfi]]);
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
});
