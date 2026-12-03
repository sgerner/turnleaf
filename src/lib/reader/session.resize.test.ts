// @vitest-environment jsdom

import type { Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

import { createMockEpubHarness, stubResizeObserver } from './fixtures/session-test-helpers';
import { ReaderSession } from './session';

const createBookMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
vi.mock('epubjs', () => ({ default: (...args: unknown[]) => createBookMock(...args) }));
const { rendition: mockRendition, reset } = createMockEpubHarness({ createBook: createBookMock });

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
  let resizeObserver: ReturnType<typeof stubResizeObserver>;

  beforeEach(() => {
    reset();
    resizeObserver = stubResizeObserver();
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
    resizeObserver.trigger(width, height);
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
    const liveLocation = makeLocation(xpathResolvedCfi, 'second.xhtml', 1);
    Object.assign(mockRendition, { currentLocation: () => liveLocation });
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
        relocated(liveLocation);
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
    Reflect.deleteProperty(mockRendition, 'currentLocation');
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

  it('ignores TurnleafViewDisplayAborted on rendition displayError and retries resized next() turns', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const nextCfi = 'epubcfi(/6/4!/4/2/1:0)';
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

    let abortFirstNext!: (reason?: unknown) => void;
    mockRendition.next
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            abortFirstNext = reject;
          }),
      )
      .mockImplementationOnce(async () => {
        const displayErrorListeners = mockRendition.on.mock.calls
          .filter(([name]) => name === 'displayError')
          .map(([, fn]) => fn as (error: unknown) => void);
        for (const listener of displayErrorListeners) {
          listener(createViewAbortError());
        }
        mockRendition.location = { start: { cfi: nextCfi } };
        relocated(makeLocation(nextCfi, 'second.xhtml', 1));
      });
    mockRendition.resize.mockImplementationOnce(() => {
      resized({ width: 360, height: 700 });
      const displayErrorListeners = mockRendition.on.mock.calls
        .filter(([name]) => name === 'displayError')
        .map(([, fn]) => fn as (error: unknown) => void);
      for (const listener of displayErrorListeners) {
        listener(createViewAbortError());
      }
      abortFirstNext(createViewAbortError());
    });

    const pendingTurn = session.next();
    triggerResize(360, 700);
    await expect(pendingTurn).resolves.toBeUndefined();
    expect(mockRendition.next).toHaveBeenCalledTimes(2);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: nextCfi, href: 'second.xhtml' }),
      'navigation',
    );

    session.destroy();
  });
});
