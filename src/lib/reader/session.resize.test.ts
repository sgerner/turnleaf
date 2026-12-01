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
    display: vi.fn(async (_target?: string): Promise<unknown> => undefined),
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
    mockRendition.display.mockReset();
    mockRendition.next.mockReset();
    mockRendition.prev.mockReset();
    mockRendition.resize.mockReset();
    mockRendition.display.mockImplementation(async () => undefined);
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

  it('settles same-CFI chapter-boundary steps only after the final relocation-report window before viewport resizes and #291 appearance reflows', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const firstResizedCfi = 'epubcfi(/6/2!/4/2/1:4)';
    const firstReflowedCfi = 'epubcfi(/6/2!/4/2/1:8)';
    const lastCfi = 'epubcfi(/6/4!/4/8/1:0)';
    const lastResizedCfi = 'epubcfi(/6/4!/4/8/1:6)';
    const lastReflowedCfi = 'epubcfi(/6/4!/4/8/1:12)';

    const frame = document.createElement('iframe');
    document.body.append(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write('<!doctype html><html><head></head><body><p>Boundary prose</p></body></html>');
    chapterDoc.close();
    mockRendition.getContents.mockReturnValue([{ document: chapterDoc }]);

    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return nextRafId++;
    });
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };
    const flushAnimationFrame = async (): Promise<void> => {
      await flushMicrotasks();
      const pending = rafCallbacks.splice(0);
      for (const cb of pending) {
        cb(16);
      }
      await flushMicrotasks();
    };

    try {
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

      const queuedRendition = mockRendition as typeof mockRendition & {
        q?: object;
        manager?: { rendered?: boolean };
      };
      queuedRendition.q = {};
      queuedRendition.manager = { rendered: true };

      // 1. First-chapter start boundary (previous() at firstCfi):
      // First attempt hits a concurrent resize in the reportLocation window, so it retries instead
      // of settling; second attempt settles only after the final no-op relocation-report window.
      mockRendition.prev
        .mockImplementationOnce(async () => {
          window.requestAnimationFrame(() => {
            triggerResize(412, 915);
            relocated(makeLocation(firstCfi, 'first.xhtml', 0));
          });
        })
        .mockImplementationOnce(async () => {
          window.requestAnimationFrame(() => {
            relocated(makeLocation(firstCfi, 'first.xhtml', 0));
          });
        });

      let previousSettled = false;
      const previousPromise = session.previous().then(() => {
        previousSettled = true;
      });
      await flushMicrotasks();
      expect(mockRendition.prev).toHaveBeenCalledTimes(1);
      expect(previousSettled).toBe(false);

      // Flush intermediate resize window -> retries prev() without settling yet.
      await flushAnimationFrame();
      expect(mockRendition.prev).toHaveBeenCalledTimes(2);
      expect(previousSettled).toBe(false);

      // A #291 appearance update arriving before the final relocation-report window finishes
      // updates #epubjs-inserted-css-turnleaf in place and defers preserveCfi until settlement.
      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 20 });
      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
        'font-size: 20px !important;',
      );
      expect(mockRendition.display).not.toHaveBeenCalled();

      // Flush the final no-op relocation-report window -> settles generation and flushes reflow.
      onLocation.mockClear();
      await flushAnimationFrame();
      await previousPromise;
      expect(previousSettled).toBe(true);
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: firstCfi, href: 'first.xhtml' }),
        'restore',
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(firstCfi);

      // Start boundary -> viewport resize preserves active CFI and labels shifted CFI as 'restore'.
      onLocation.mockClear();
      mockRendition.resize.mockClear();
      mockRendition.display.mockClear();
      triggerResize(504, 720);
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(504, 720);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(firstCfi);

      mockRendition.location = { start: { cfi: firstResizedCfi } };
      relocated(makeLocation(firstResizedCfi, 'first.xhtml', 0));
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: firstResizedCfi, href: 'first.xhtml' }),
        'restore',
      );

      // Start boundary -> #291 appearance reflow replaces CSS in place, preserves CFI, and labels 'restore'.
      onLocation.mockClear();
      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 22, lineHeight: 1.8 });
      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
        'font-size: 22px !important;',
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(firstResizedCfi);

      mockRendition.location = { start: { cfi: firstReflowedCfi } };
      relocated(makeLocation(firstReflowedCfi, 'first.xhtml', 0));
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: firstReflowedCfi, href: 'first.xhtml' }),
        'restore',
      );

      // 2. Last-chapter end boundary (next() at lastCfi on second.xhtml):
      // Settles only after the final no-op relocation-report window, then preserves CFI and
      // 'restore' labeling across both viewport resize and #291 appearance reflow.
      mockRendition.location = { start: { cfi: lastCfi } };
      relocated(makeLocation(lastCfi, 'second.xhtml', 1));
      onLocation.mockClear();
      mockRendition.resize.mockClear();
      mockRendition.display.mockClear();

      mockRendition.next.mockImplementationOnce(async () => {
        window.requestAnimationFrame(() => {
          relocated(makeLocation(lastCfi, 'second.xhtml', 1));
        });
      });

      let nextSettled = false;
      const nextPromise = session.next().then(() => {
        nextSettled = true;
      });
      await flushMicrotasks();
      expect(mockRendition.next).toHaveBeenCalledTimes(1);
      expect(nextSettled).toBe(false);

      await flushAnimationFrame();
      await nextPromise;
      expect(nextSettled).toBe(true);
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: lastCfi, href: 'second.xhtml' }),
        'restore',
      );

      // End boundary -> viewport resize preserves active CFI and labels shifted CFI as 'restore'.
      onLocation.mockClear();
      mockRendition.resize.mockClear();
      mockRendition.display.mockClear();
      triggerResize(360, 640);
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(360, 640);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastCfi);

      mockRendition.location = { start: { cfi: lastResizedCfi } };
      relocated(makeLocation(lastResizedCfi, 'second.xhtml', 1));
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: lastResizedCfi, href: 'second.xhtml' }),
        'restore',
      );

      // End boundary -> #291 appearance reflow replaces CSS in place, preserves CFI, and labels 'restore'.
      onLocation.mockClear();
      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 24, paragraphSpacing: 0.9 });
      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
        'font-size: 24px !important;',
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastResizedCfi);

      mockRendition.location = { start: { cfi: lastReflowedCfi } };
      relocated(makeLocation(lastReflowedCfi, 'second.xhtml', 1));
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: lastReflowedCfi, href: 'second.xhtml' }),
        'restore',
      );

      // Silent end-boundary step without a relocated callback also settles after its window.
      onLocation.mockClear();
      mockRendition.resize.mockClear();
      mockRendition.display.mockClear();
      const silentNext = session.next();
      await Promise.resolve();
      await flushAnimationFrame();
      await silentNext;
      expect(onLocation).not.toHaveBeenCalled();

      triggerResize(480, 700);
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 700);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastReflowedCfi);

      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 26 });
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(lastReflowedCfi);

      session.destroy();
    } finally {
      frame.remove();
    }
  });

  it('does not clear a newer navigation generation when a superseded boundary step or stale same-CFI relocation settles', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const targetCfi = 'epubcfi(/6/4!/4/6/1:0)';
    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return nextRafId++;
    });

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

    const queuedRendition = mockRendition as typeof mockRendition & {
      q?: object;
      manager?: { rendered?: boolean };
    };
    queuedRendition.q = {};
    queuedRendition.manager = { rendered: true };

    mockRendition.prev.mockImplementationOnce(async () => {
      window.requestAnimationFrame(() => {
        relocated(makeLocation(firstCfi, 'first.xhtml', 0));
      });
    });
    mockRendition.display.mockImplementationOnce(async () => {
      window.requestAnimationFrame(() => {
        mockRendition.location = { start: { cfi: targetCfi } };
        relocated(makeLocation(targetCfi, 'second.xhtml', 1));
      });
    });

    const supersededBoundaryStep = session.previous();
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }

    // Supersede the pending boundary step with an explicit CFI jump whose display() resolves
    // before the animation frame emits both relocations.
    const jumpResult = await session.displayCfi(targetCfi);
    expect(jumpResult).toBe(true);

    for (const cb of rafCallbacks.splice(0)) {
      cb(16);
    }
    await supersededBoundaryStep;

    expect(onLocation.mock.calls).toEqual([
      [expect.objectContaining({ cfi: firstCfi, href: 'first.xhtml' }), 'restore'],
      [expect.objectContaining({ cfi: targetCfi, href: 'second.xhtml' }), 'navigation'],
    ]);

    session.destroy();
  });

  it('distinguishes changed-CFI resize restores from page-step completion before the actual step settles', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/10:0)';
    const resizedOriginCfi = 'epubcfi(/6/2!/4/2/8:0)';
    const secondCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const prePrevResizedCfi = 'epubcfi(/6/4!/4/2/3:0)';

    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write('<!doctype html><html><head></head><body><p>Reflow prose</p></body></html>');
    chapterDoc.close();
    mockRendition.getContents.mockReturnValue([{ document: chapterDoc }]);

    try {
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
      const displayed = mockRendition.on.mock.calls.find(([name]) => name === 'displayed')?.[1] as
        (() => void) | undefined;
      expect(typeof displayed).toBe('function');

      mockRendition.location = { start: { cfi: firstCfi } };
      relocated(makeLocation(firstCfi, 'first.xhtml', 0));
      onLocation.mockClear();
      mockRendition.display.mockClear();

      // 1. Mid-step viewport resize re-displays the pre-step passage at a CHANGED start CFI
      // before the actual step completes; it must report 'restore', keep navigation pending
      // (without prematurely flushing #291 reflowPending), retry next(), and report 'navigation'
      // only when the retried step settles on secondCfi.
      let resolveAbortedNext!: () => void;
      let resolveRetriedNext!: () => void;
      mockRendition.next
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveAbortedNext = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveRetriedNext = () => {
                mockRendition.location = { start: { cfi: secondCfi } };
                relocated(makeLocation(secondCfi, 'second.xhtml', 1));
                resolve();
              };
            }),
        );
      mockRendition.resize.mockImplementationOnce(() => {
        mockRendition.location = { start: { cfi: resizedOriginCfi } };
        relocated(makeLocation(resizedOriginCfi, 'first.xhtml', 0));
        resolveAbortedNext();
      });

      const stepNext = session.next();
      expect(mockRendition.next).toHaveBeenCalledTimes(1);

      // Queue a #291 appearance reflow while the page step is pending.
      session.applyAppearance({ ...defaultAppearance, fontSize: 20 });
      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(mockRendition.display).not.toHaveBeenCalled();

      // Trigger viewport resize that shifts firstCfi -> resizedOriginCfi before the step completes.
      triggerResize(412, 915);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: resizedOriginCfi, href: 'first.xhtml' }),
        'restore',
      );
      expect(mockRendition.display).not.toHaveBeenCalled();
      expect(mockRendition.next).toHaveBeenCalledTimes(2);

      // Now complete the retried page step -> classified as 'navigation' and flushes #291 reflow.
      onLocation.mockClear();
      resolveRetriedNext();
      await stepNext;

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: secondCfi, href: 'second.xhtml' }),
        'navigation',
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(secondCfi);

      // 2. A resize-driven display queued just before previous() whose changed-CFI relocation
      // arrives after previous() starts (before previous() emits its own step relocation) must
      // also report 'restore' without consuming the pending previous() step.
      onLocation.mockClear();
      mockRendition.display.mockClear();
      mockRendition.resize.mockClear();

      let finishQueuedResizeDisplay!: () => void;
      mockRendition.display.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishQueuedResizeDisplay = () => {
              displayed?.();
              resolve();
              queueMicrotask(() => {
                mockRendition.location = { start: { cfi: prePrevResizedCfi } };
                relocated(makeLocation(prePrevResizedCfi, 'second.xhtml', 1));
              });
            };
          }),
      );

      triggerResize(504, 720);
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(504, 720);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(secondCfi);

      let finishPreviousStep!: () => void;
      mockRendition.prev.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPreviousStep = () => {
              mockRendition.location = { start: { cfi: firstCfi } };
              relocated(makeLocation(firstCfi, 'first.xhtml', 0));
              resolve();
            };
          }),
      );

      const stepPrev = session.previous();
      expect(mockRendition.prev).toHaveBeenCalledTimes(1);

      // Deliver the queued resize display's changed-CFI relocation first.
      finishQueuedResizeDisplay();
      await Promise.resolve();
      await Promise.resolve();

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: prePrevResizedCfi, href: 'second.xhtml' }),
        'restore',
      );

      // Deliver the actual previous() step relocation next -> classified as 'navigation'.
      onLocation.mockClear();
      finishPreviousStep();
      await stepPrev;

      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: firstCfi, href: 'first.xhtml' }),
        'navigation',
      );

      // Subsequent #291 appearance reflow still preserves firstCfi cleanly.
      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(firstCfi);

      session.destroy();
    } finally {
      frame.remove();
    }
  });

  it('preserves navigation origin across EPUB.js queued onResized restores, dropped reportLocation frames, and no-op ResizeObserver callbacks', async () => {
    const firstCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const resizedFirstCfi = 'epubcfi(/6/2!/4/2/1:6)';
    const secondCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const thirdCfi = 'epubcfi(/6/6!/4/2/1:0)';

    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return nextRafId++;
    });

    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    };
    const flushAnimationFrames = async (maxFrames = 24): Promise<void> => {
      for (let frame = 0; frame < maxFrames; frame += 1) {
        await flushMicrotasks();
        if (rafCallbacks.length === 0) break;
        const pending = rafCallbacks.splice(0);
        for (const cb of pending) {
          cb(16 * (frame + 1));
        }
      }
      await flushMicrotasks();
    };

    // Minimal faithful model of EPUB.js Queue + Rendition.onResized + Rendition.reportLocation.
    const queueTasks: Array<{
      run: () => unknown;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    let queueRunning = false;
    const pumpQueue = (): void => {
      if (queueRunning) return;
      queueRunning = true;
      const stepQueue = () => {
        window.requestAnimationFrame(() => {
          const nextTask = queueTasks.shift();
          if (!nextTask) {
            queueRunning = false;
            return;
          }
          Promise.resolve()
            .then(() => nextTask.run())
            .then(
              (value) => {
                nextTask.resolve(value);
                stepQueue();
              },
              (error) => {
                nextTask.reject(error);
                stepQueue();
              },
            );
        });
      };
      stepQueue();
    };
    const enqueue = <T>(run: () => T | Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        queueTasks.push({
          run,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        pumpQueue();
      });

    let liveSection: { cfi: string; href: string; index: number } | null = {
      cfi: firstCfi,
      href: 'first.xhtml',
      index: 0,
    };
    let stageSize = { width: 412, height: 867 };

    const onLocation = vi.fn();
    const queuedRendition = mockRendition as typeof mockRendition & {
      q?: { enqueue: typeof enqueue };
      manager?: { rendered?: boolean };
      onResized?: (size: { width: number; height: number }, epubcfi?: string) => void;
      reportLocation?: () => Promise<void>;
    };

    let realRelocated!: (location: Location) => void;
    let realDisplayed: (() => void) | undefined;
    let realResized: ((size: { width: number; height: number }) => void) | undefined;
    mockRendition.on.mockImplementation((name: string, handler: (...args: unknown[]) => void) => {
      if (name === 'relocated') realRelocated = handler as (location: Location) => void;
      if (name === 'displayed') realDisplayed = handler as () => void;
      if (name === 'resized') {
        realResized = handler as (size: { width: number; height: number }) => void;
      }
    });

    queuedRendition.q = { enqueue };
    queuedRendition.manager = { rendered: true };
    queuedRendition.reportLocation = () =>
      enqueue(() => {
        window.requestAnimationFrame(() => {
          if (!liveSection) return;
          mockRendition.location = { start: { cfi: liveSection.cfi } };
          realRelocated(makeLocation(liveSection.cfi, liveSection.href, liveSection.index));
        });
      });
    queuedRendition.onResized = (size, epubcfi) => {
      realResized?.(size);
      const target = epubcfi ?? mockRendition.location?.start.cfi;
      if (target) {
        void mockRendition.display(target);
      }
    };

    mockRendition.display.mockImplementation((target?: string) =>
      enqueue(async () => {
        if (target === firstCfi && stageSize.height === 915) {
          liveSection = { cfi: resizedFirstCfi, href: 'first.xhtml', index: 0 };
        } else if (target) {
          liveSection = {
            cfi: target,
            href: target === secondCfi ? 'second.xhtml' : 'first.xhtml',
            index: target === secondCfi ? 1 : 0,
          };
        }
        const section = { href: liveSection?.href ?? 'first.xhtml' };
        realDisplayed?.();
        void queuedRendition.reportLocation!();
        return section;
      }),
    );
    mockRendition.resize.mockImplementation((width: number, height: number) => {
      if (stageSize.width === width && stageSize.height === height) {
        return;
      }
      stageSize = { width, height };
      liveSection = null;
      queuedRendition.onResized?.({ width, height });
    });

    const realQueueSession = new ReaderSession('book.epub');
    const openPromise = realQueueSession.open(
      createViewport(412, 867),
      firstCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    await flushAnimationFrames();
    await openPromise;
    await flushAnimationFrames();
    expect(mockRendition.location?.start.cfi).toBe(firstCfi);
    onLocation.mockClear();

    // 1. Dropped reportLocation RAF: Stage.onResize clears views right after _display emits
    // 'displayed' (so relocated never fires for the first resize), followed by a second resize
    // queued immediately before session.next().
    mockRendition.resize(412, 900);
    await flushAnimationFrames(1);
    mockRendition.resize(412, 915);

    mockRendition.next.mockImplementationOnce(() =>
      enqueue(async () => {
        liveSection = { cfi: secondCfi, href: 'second.xhtml', index: 1 };
      }).then(() => queuedRendition.reportLocation!()),
    );

    const nextPromise = realQueueSession.next();
    await flushAnimationFrames();
    await nextPromise;

    expect(onLocation.mock.calls).toEqual([
      [expect.objectContaining({ cfi: resizedFirstCfi, href: 'first.xhtml' }), 'restore'],
      [expect.objectContaining({ cfi: secondCfi, href: 'second.xhtml' }), 'navigation'],
    ]);

    // 2. Mid-step resize after manager.next resolves (before reportLocation's RAF fires) clears
    // views and queues onResized display(secondCfi); retry drains restore first, then steps.
    onLocation.mockClear();
    mockRendition.next
      .mockImplementationOnce(() =>
        enqueue(async () => {
          liveSection = { cfi: thirdCfi, href: 'second.xhtml', index: 1 };
        }).then(() => {
          const pendingReport = queuedRendition.reportLocation!();
          // Resize arrives before reportedLocationAfterRAF runs, clearing views and queuing restore.
          mockRendition.resize(412, 880);
          return pendingReport;
        }),
      )
      .mockImplementationOnce(() =>
        enqueue(async () => {
          liveSection = { cfi: thirdCfi, href: 'second.xhtml', index: 1 };
        }).then(() => queuedRendition.reportLocation!()),
      );

    const midStepResizePromise = realQueueSession.next();
    await flushAnimationFrames();
    await midStepResizePromise;

    expect(mockRendition.next).toHaveBeenCalledTimes(3);
    expect(onLocation.mock.calls).toEqual([
      [expect.objectContaining({ cfi: secondCfi, href: 'second.xhtml' }), 'restore'],
      [expect.objectContaining({ cfi: thirdCfi, href: 'second.xhtml' }), 'navigation'],
    ]);

    // 3. Redundant ResizeObserver callback matching the already-applied 412x880 stageSize during
    // a subsequent page turn must not misclassify the step as 'restore' or double-step.
    onLocation.mockClear();
    mockRendition.prev.mockImplementationOnce(() =>
      enqueue(async () => {
        liveSection = { cfi: secondCfi, href: 'second.xhtml', index: 1 };
        triggerResize(412, 880);
      }).then(() => queuedRendition.reportLocation!()),
    );

    const prevStepPromise = realQueueSession.previous();
    await flushAnimationFrames();
    await prevStepPromise;

    expect(mockRendition.prev).toHaveBeenCalledTimes(1);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: secondCfi, href: 'second.xhtml' }),
      'navigation',
    );

    delete queuedRendition.q;
    delete queuedRendition.onResized;
    delete queuedRendition.reportLocation;
    realQueueSession.destroy();
  });
});
