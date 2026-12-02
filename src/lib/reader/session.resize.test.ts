// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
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

  const defaultSections = [
    { href: 'first.xhtml', index: 0 },
    { href: 'second.xhtml', index: 1 },
    { href: 'third.xhtml', index: 2 },
  ];
  const rendition: {
    hooks: { content: { register: ReturnType<typeof vi.fn> } };
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    started: Promise<void>;
    location: { start: { cfi: string; href?: string } } | undefined;
    manager?: unknown;
    views?: (() => unknown[]) | undefined;
    themes: { register: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn> };
    annotations: { highlight: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
    display: ReturnType<typeof vi.fn<(target?: unknown) => Promise<void>>>;
    next: ReturnType<typeof vi.fn<() => Promise<void>>>;
    prev: ReturnType<typeof vi.fn<() => Promise<void>>>;
    getContents: ReturnType<typeof vi.fn<() => unknown[]>>;
    resize: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  } = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined,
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
      sections: [...defaultSections],
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of book.spine.sections) {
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
    mockBook.spine.sections = [
      { href: 'first.xhtml', index: 0 },
      { href: 'second.xhtml', index: 1 },
    ];
    mockRendition.display.mockImplementation(async () => {});
    mockRendition.next.mockImplementation(async () => {});
    mockRendition.prev.mockImplementation(async () => {});
    mockRendition.getContents.mockReturnValue([]);
    mockRendition.location = undefined;
    Reflect.deleteProperty(mockRendition as Record<string, unknown>, 'manager');
    Reflect.deleteProperty(mockRendition as Record<string, unknown>, 'views');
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

  it('bounds repeated resize-aborted navigation retries and lets a newer navigation supersede an old one', async () => {
    mockBook.spine.sections = [
      { href: 'first.xhtml', index: 0 },
      { href: 'second.xhtml', index: 1 },
      { href: 'third.xhtml', index: 2 },
    ];

    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const thirdCfi = 'epubcfi(/6/6!/4/2/1:0)';

    type ActiveTestView = {
      contents: { document: Document };
      displayed: boolean;
      section: { href: string; next?: () => { href: string } | undefined };
      display: (...args: unknown[]) => Promise<void>;
      destroy: () => void;
    };

    const activeViews: ActiveTestView[] = [];
    const attemptedTargets: string[] = [];
    const pendingAttemptResolvers = new Map<string, Array<() => void>>();
    let onAttemptStarted: ((target: string, countForTarget: number) => void) | null = null;
    let relocated: ((loc: Location) => void) | null = null;

    const makeSectionLocation = (cfi: string, href: string, index: number): Location =>
      ({
        start: {
          cfi,
          href,
          index,
          percentage: index / 3,
          displayed: { page: 1, total: 3 },
        },
      }) as Location;

    const manager = {
      rendered: true,
      views: activeViews,
      clear: vi.fn(() => {
        for (const view of activeViews.splice(0)) {
          view.displayed = false;
          view.destroy();
        }
      }),
      createView: vi.fn((section: ActiveTestView['section']) => {
        const doc = document.implementation.createHTMLDocument(section.href);
        const view: ActiveTestView = {
          contents: { document: doc },
          displayed: false,
          section,
          display: () =>
            new Promise<void>((resolve) => {
              const list = pendingAttemptResolvers.get(section.href) ?? [];
              list.push(() => {
                view.displayed = true;
                resolve();
              });
              pendingAttemptResolvers.set(section.href, list);
              const count = attemptedTargets.filter((item) => item === section.href).length;
              onAttemptStarted?.(section.href, count);
            }),
          destroy: () => {},
        };
        return view;
      }),
    };
    mockRendition.manager = manager;
    mockRendition.views = () => activeViews;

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
    relocated = getRelocatedListener();
    const contentHook = mockRendition.hooks.content.register.mock.calls[0]?.[0] as
      ((contents: Contents) => Promise<void>) | undefined;
    mockRendition.location = { start: { cfi: initialCfi, href: 'first.xhtml' } };
    relocated(makeSectionLocation(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();
    mockRendition.resize.mockClear();

    mockRendition.display.mockImplementation(async (rawTarget?: unknown) => {
      const target = typeof rawTarget === 'string' ? rawTarget : 'first.xhtml';
      if (target === initialCfi) {
        mockRendition.location = { start: { cfi: initialCfi, href: 'first.xhtml' } };
        relocated?.(makeSectionLocation(initialCfi, 'first.xhtml', 0));
        return;
      }
      attemptedTargets.push(target);
      manager.clear();
      const view = manager.createView({ href: target });
      activeViews.push(view);
      void contentHook?.(view.contents as unknown as Contents);
      await view.display();
      if (target === 'third.xhtml') {
        mockRendition.location = { start: { cfi: thirdCfi, href: 'third.xhtml' } };
        relocated?.(makeSectionLocation(thirdCfi, 'third.xhtml', 2));
      }
    });

    mockRendition.next.mockImplementation(async () => {
      attemptedTargets.push('second.xhtml');
      manager.clear();
      const view = manager.createView({ href: 'second.xhtml' });
      activeViews.push(view);
      void contentHook?.(view.contents as unknown as Contents);
      await view.display();
    });

    mockRendition.resize.mockImplementation(
      (_width?: unknown, _height?: unknown, epubcfi?: unknown) => {
        manager.clear();
        if (!epubcfi && mockRendition.location?.start.cfi === initialCfi) {
          relocated?.(makeSectionLocation(initialCfi, 'first.xhtml', 0));
        }
      },
    );

    const waitForAttempt = (expectedTarget: string, expectedCount: number) =>
      new Promise<void>((resolve) => {
        const currentCount = attemptedTargets.filter((item) => item === expectedTarget).length;
        if (currentCount >= expectedCount) {
          resolve();
          return;
        }
        onAttemptStarted = (target, count) => {
          if (target === expectedTarget && count >= expectedCount) {
            onAttemptStarted = null;
            resolve();
          }
        };
      });

    // 1. Sustained viewport changes aborting all display() attempts stop after MAX_RESIZE_ABORT_RETRIES (1 + 3 = 4 attempts).
    const firstAttemptReady = waitForAttempt('second.xhtml', 1);
    const sustainedNav = session.display('second.xhtml');
    await firstAttemptReady;

    for (const [index, width] of [400, 420, 440].entries()) {
      const nextAttemptReady = waitForAttempt('second.xhtml', index + 2);
      triggerResize(width, 640);
      expect(mockRendition.resize).toHaveBeenLastCalledWith(width, 640, 'second.xhtml');
      await nextAttemptReady;
    }
    expect(attemptedTargets).toEqual([
      'second.xhtml',
      'second.xhtml',
      'second.xhtml',
      'second.xhtml',
    ]);

    // 4th resize exhausts retries: resize falls back to 2-arg restore and navigation settles cleanly.
    triggerResize(460, 640);
    await expect(sustainedNav).resolves.toBeUndefined();
    expect(mockRendition.resize).toHaveBeenLastCalledWith(460, 640);
    expect(attemptedTargets).toHaveLength(4);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: initialCfi, href: 'first.xhtml' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    // Further sustained resizes do not trigger any additional retries, and reflow preserves initialCfi.
    triggerResize(480, 640);
    triggerResize(500, 640);
    await Promise.resolve();
    expect(attemptedTargets).toHaveLength(4);

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);

    // 2. Repeated resize aborts followed by a newer navigation superseding the old one.
    attemptedTargets.length = 0;
    pendingAttemptResolvers.clear();
    onLocation.mockClear();
    mockRendition.resize.mockClear();

    const staleAttempt1 = waitForAttempt('second.xhtml', 1);
    const supersededNav = session.display('second.xhtml');
    await staleAttempt1;

    const staleAttempt2 = waitForAttempt('second.xhtml', 2);
    triggerResize(520, 640);
    await staleAttempt2;

    const staleAttempt3 = waitForAttempt('second.xhtml', 3);
    triggerResize(540, 640);
    await staleAttempt3;

    // Supersede in-flight 'second.xhtml' retry with a newer navigation to 'third.xhtml'.
    const freshAttempt1 = waitForAttempt('third.xhtml', 1);
    const supersedingNav = session.display('third.xhtml');
    await expect(supersededNav).resolves.toBeUndefined();
    await freshAttempt1;
    expect(attemptedTargets.filter((item) => item === 'second.xhtml')).toHaveLength(3);

    // Trigger 2 resize aborts on 'third.xhtml' as well (4 total aborts across both navigations > retry cap 3).
    const freshAttempt2 = waitForAttempt('third.xhtml', 2);
    triggerResize(560, 640);
    expect(mockRendition.resize).toHaveBeenLastCalledWith(560, 640, 'third.xhtml');
    await freshAttempt2;

    const freshAttempt3 = waitForAttempt('third.xhtml', 3);
    triggerResize(580, 640);
    expect(mockRendition.resize).toHaveBeenLastCalledWith(580, 640, 'third.xhtml');
    await freshAttempt3;

    // Viewport stabilizes: resolve 'third.xhtml' attempt 3 and verify navigation lands cleanly.
    pendingAttemptResolvers.get('third.xhtml')?.at(-1)?.();
    await expect(supersedingNav).resolves.toBeUndefined();

    expect(attemptedTargets.filter((item) => item === 'second.xhtml')).toHaveLength(3);
    expect(attemptedTargets.filter((item) => item === 'third.xhtml')).toHaveLength(3);
    expect(
      onLocation.mock.calls.some(
        ([loc]) => (loc as { href?: string } | undefined)?.href === 'second.xhtml',
      ),
    ).toBe(false);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: thirdCfi, href: 'third.xhtml' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('navigation');

    // 3. Sustained resize aborts on next() page turns also bound retries at MAX_RESIZE_ABORT_RETRIES.
    mockRendition.location = { start: { cfi: initialCfi, href: 'first.xhtml' } };
    relocated(makeSectionLocation(initialCfi, 'first.xhtml', 0));
    attemptedTargets.length = 0;
    pendingAttemptResolvers.clear();
    onLocation.mockClear();

    const turnAttempt1 = waitForAttempt('second.xhtml', 1);
    const sustainedTurn = session.next();
    await turnAttempt1;

    for (const [index, width] of [600, 620, 640].entries()) {
      const nextTurnReady = waitForAttempt('second.xhtml', index + 2);
      triggerResize(width, 640);
      await nextTurnReady;
    }
    expect(attemptedTargets).toHaveLength(4);

    triggerResize(660, 640);
    await expect(sustainedTurn).resolves.toBeUndefined();
    expect(attemptedTargets).toHaveLength(4);
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    session.destroy();
  });
});
