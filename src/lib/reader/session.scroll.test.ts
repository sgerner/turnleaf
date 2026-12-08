// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance, type Appearance } from './appearance';

type Listener = (...args: unknown[]) => void;

interface MockSpineSection {
  index: number;
  href: string;
  linear?: string;
}

interface MockLocation {
  start: {
    cfi: string;
    href: string;
    index: number;
    displayed: { page: number; total: number };
  };
  end?: {
    cfi: string;
    href: string;
    index: number;
    displayed: { page: number; total: number };
  };
}

interface MockContentItem {
  sectionIndex: number;
  document: Document;
  window: Window & { frameElement?: HTMLElement | null };
  cfiFromRange: (range: Range) => string;
}

const mockHarness = vi.hoisted(() => {
  let latestRenderOptions: Record<string, unknown> | null = null;
  let latestRendition: MockRendition | null = null;
  let latestBook: MockBook | null = null;
  let initialOffsetDuringDisplay: number | undefined;
  let unarchiveBufferToDeliver: ArrayBuffer | null = null;

  class MockRendition {
    settings: Record<string, unknown>;
    manager: {
      settings: Record<string, unknown>;
      container: HTMLElement;
      stage: { container: HTMLElement };
      views: { length: number; _views: Array<{ displayed: boolean; contents: MockContentItem }> };
      isRendered: () => boolean;
      resize: ReturnType<typeof vi.fn>;
    };
    themes = {
      register: vi.fn(),
      select: vi.fn(),
      fontSize: vi.fn(),
      font: vi.fn(),
      override: vi.fn(),
      default: vi.fn(),
    };
    annotations = {
      add: vi.fn(),
      remove: vi.fn(),
      highlight: vi.fn(),
    };
    hooks = {
      content: { register: vi.fn() },
      render: { register: vi.fn() },
      unloaded: { register: vi.fn() },
    };
    started = Promise.resolve();
    location: MockLocation | undefined;
    private listeners = new Map<string, Set<Listener>>();
    private contentsList: MockContentItem[] = [];

    constructor(target: HTMLElement, options: Record<string, unknown>) {
      this.settings = { ...options };
      const container = document.createElement('div');
      container.className = 'epub-container';
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 400 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 4000 });
      container.getBoundingClientRect = () => new DOMRect(0, 0, 400, 800);
      container.scrollTo = ((arg?: ScrollToOptions | number, y?: number) => {
        if (typeof arg === 'object' && arg !== null) {
          if (typeof arg.top === 'number') container.scrollTop = arg.top;
          if (typeof arg.left === 'number') container.scrollLeft = arg.left;
        } else if (typeof y === 'number') {
          container.scrollTop = y;
        }
      }) as typeof container.scrollTo;
      target.appendChild(container);
      this.manager = {
        settings: { ...options },
        container,
        stage: { container },
        views: { length: 1, _views: [] },
        isRendered: () => true,
        resize: vi.fn(),
      };
    }

    on(event: string, listener: Listener): void {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(listener);
    }

    off(event: string, listener: Listener): void {
      this.listeners.get(event)?.delete(listener);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }

    setContents(items: MockContentItem[]): void {
      this.contentsList = items;
      this.manager.views = {
        length: items.length,
        _views: items.map((contents) => ({ displayed: true, contents })),
      };
    }

    getContents(): MockContentItem[] {
      return this.contentsList;
    }

    display = vi.fn(async () => {
      initialOffsetDuringDisplay = this.manager.settings.offset as number | undefined;
      if (!this.location) {
        this.location = {
          start: {
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            href: 'ch1.xhtml',
            index: 0,
            displayed: { page: 1, total: 5 },
          },
          end: {
            cfi: 'epubcfi(/6/2!/4/4/1:10)',
            href: 'ch1.xhtml',
            index: 0,
            displayed: { page: 1, total: 5 },
          },
        };
      }
      this.emit('relocated', this.location);
    });

    reportLocation = vi.fn(async () => {
      if (this.location) {
        this.emit('relocated', this.location);
      }
    });

    destroy = vi.fn();
  }

  class MockBook {
    spine = {
      spineItems: [
        { index: 0, href: 'ch1.xhtml', linear: 'yes' },
        { index: 1, href: 'ch2.xhtml', linear: 'yes' },
        { index: 2, href: 'ch3.xhtml', linear: 'yes' },
      ] as MockSpineSection[],
      hooks: {
        serialize: { register: vi.fn(), trigger: vi.fn(), list: () => [] as Array<() => void> },
        content: (() => {
          const registered: Array<(...args: unknown[]) => unknown> = [];
          return {
            register: vi.fn((fn: (...args: unknown[]) => unknown) => {
              registered.push(fn);
            }),
            trigger: vi.fn(),
            list: () => registered,
          };
        })(),
      },
      get: vi.fn(),
      each(fn: (section: MockSpineSection) => void): void {
        for (const item of this.spineItems) fn(item);
      },
    };
    navigation = { toc: [] };
    opened = Promise.resolve();
    ready = Promise.resolve();
    loaded = {
      navigation: Promise.resolve({ toc: [] }),
      spine: Promise.resolve(this.spine),
      resources: Promise.resolve(null),
    };
    on = vi.fn();
    off = vi.fn();
    destroy = vi.fn();

    constructor(public readonly source: string | ArrayBuffer) {
      if (typeof source === 'string' && unarchiveBufferToDeliver) {
        const delivered = unarchiveBufferToDeliver;
        queueMicrotask(() => {
          void this.unarchive(delivered);
        });
      }
    }

    unarchive = vi.fn(async (_input: unknown) => {});

    renderTo = vi.fn((target: HTMLElement, options: Record<string, unknown>) => {
      latestRenderOptions = options;
      latestRendition = new MockRendition(target, options);
      return latestRendition;
    });
  }

  return {
    createBook: (source: string | ArrayBuffer) => {
      latestBook = new MockBook(source);
      return latestBook;
    },
    getLatestRenderOptions: () => latestRenderOptions,
    getLatestRendition: () => latestRendition,
    getLatestBook: () => latestBook,
    getInitialOffsetDuringDisplay: () => initialOffsetDuringDisplay,
    setUnarchiveBuffer: (buffer: ArrayBuffer | null) => {
      unarchiveBufferToDeliver = buffer;
    },
    reset: () => {
      latestRenderOptions = null;
      latestRendition = null;
      latestBook = null;
      initialOffsetDuringDisplay = undefined;
      unarchiveBufferToDeliver = null;
    },
  };
});

vi.mock('epubjs', () => ({
  default: (source: string | ArrayBuffer) => mockHarness.createBook(source),
}));

import { ReaderSession, type ReaderLocation, type ReaderLocationOrigin } from './session';

const scrolledAppearance: Appearance = {
  ...defaultAppearance,
  flow: 'scrolled',
};

function makeViewport(): HTMLDivElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: 400 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: 800 });
  el.getBoundingClientRect = () => new DOMRect(0, 0, 400, 800);
  document.body.appendChild(el);
  return el;
}

describe('ReaderSession continuous scroll state, bucketing, seams, prefill, and archive buffer', () => {
  let viewport: HTMLDivElement;
  let session: ReaderSession | null = null;

  beforeEach(() => {
    mockHarness.reset();
    viewport = makeViewport();
  });

  afterEach(() => {
    session?.destroy();
    session = null;
    viewport.remove();
  });

  it('classifies scroll reportLocation and scrollContinuousBy relocations as page while keeping non-user reports as restore', async () => {
    const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    session = new ReaderSession('book.epub', 'Scroll Book');
    await session.open(
      viewport,
      null,
      null,
      null,
      scrolledAppearance,
      (location, origin) => {
        events.push({ location, origin });
      },
      vi.fn(),
    );

    const rendition = mockHarness.getLatestRendition()!;
    const container = rendition.manager.container;
    events.length = 0;

    // 1. User scrolls container, then epub.js invokes reportLocation()
    container.scrollTop = 320;
    container.dispatchEvent(new Event('scroll'));
    rendition.location = {
      start: {
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 2, total: 5 },
      },
      end: {
        cfi: 'epubcfi(/6/2!/4/8/1:10)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 2, total: 5 },
      },
    };
    await rendition.reportLocation();

    expect(events).toHaveLength(1);
    expect(events[0]?.origin).toBe('page');
    expect(events[0]?.location.cfi).toBe('epubcfi(/6/2!/4/6/1:0)');

    // 2. Programmatic next() in scrolled mode invokes scrollContinuousBy -> reportLocation() -> 'page'
    events.length = 0;
    rendition.location = {
      start: {
        cfi: 'epubcfi(/6/2!/4/10/1:0)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 3, total: 5 },
      },
      end: {
        cfi: 'epubcfi(/6/2!/4/12/1:10)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 3, total: 5 },
      },
    };
    await session.next();

    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 2000 });
    expect(events[0]?.origin).toBe('page');
    expect(events[0]?.location.cfi).toBe('epubcfi(/6/2!/4/10/1:0)');

    // 3. Non-user reportLocation (no scroll event) remains classified as 'restore'
    events.length = 0;
    rendition.location = {
      start: {
        cfi: 'epubcfi(/6/2!/4/14/1:0)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 4, total: 5 },
      },
    };
    await rendition.reportLocation();

    expect(events).toHaveLength(1);
    expect(events[0]?.origin).toBe('restore');
  });

  it('buckets links along the Y axis in scrolled flow and skips offscreen buckets on scroll ticks', async () => {
    session = new ReaderSession('book.epub', 'Vertical Links Book');
    await session.open(viewport, null, null, null, scrolledAppearance, vi.fn(), vi.fn());

    const rendition = mockHarness.getLatestRendition()!;
    const container = rendition.manager.container;
    const doc = document.implementation.createHTMLDocument('ch1');
    const links: HTMLAnchorElement[] = [];
    for (let i = 0; i < 6; i += 1) {
      const a = doc.createElement('a');
      a.href = `#n${i}`;
      a.textContent = `Note ${i}`;
      const top = i * 800 + 100;
      const rect = new DOMRect(20, top, 120, 24);
      a.getClientRects = () => [rect] as unknown as DOMRectList;
      a.getBoundingClientRect = () => rect;
      doc.body.appendChild(a);
      links.push(a);
    }

    const frame = document.createElement('iframe');
    let frameTop = 0;
    frame.getBoundingClientRect = () => new DOMRect(0, frameTop, 400, 4800);
    const contentItem: MockContentItem = {
      sectionIndex: 0,
      document: doc,
      window: { frameElement: frame } as unknown as Window & { frameElement?: HTMLElement | null },
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0)',
    };
    rendition.setContents([contentItem]);

    session.syncVisibleColumnLinks();
    expect(links[0]!.getAttribute('tabindex')).toBeNull();
    expect(links[2]!.getAttribute('tabindex')).toBe('-1');

    // Verify buckets were distributed across 6 distinct Y-axis buckets (not collapsed into bucket 0)
    const linkStates = (
      session as unknown as {
        contentLinkStates: Map<unknown, { buckets: Map<number, unknown[]>; bucketAxis: string }>;
      }
    ).contentLinkStates;
    const state = linkStates.get(contentItem)!;
    expect(state.bucketAxis).toBe('y');
    expect(state.buckets.size).toBe(6);

    // Scroll to bucket 2 (y = 1600..2400) and verify only bucket 2 is checked
    const rectCheckSpy = vi.spyOn(
      session as unknown as { areRectsVisibleInViewport: (...args: unknown[]) => boolean },
      'areRectsVisibleInViewport',
    );
    container.scrollTop = 1600;
    frameTop = -1600;
    session.syncVisibleColumnLinks();

    expect(rectCheckSpy).toHaveBeenCalledTimes(1);
    expect(links[0]!.getAttribute('tabindex')).toBe('-1');
    expect(links[2]!.getAttribute('tabindex')).toBeNull();
    expect(links[3]!.getAttribute('tabindex')).toBe('-1');
  });

  it('keeps both stacked chapters active across a seam and emits cross-spine endCfi', async () => {
    const events: ReaderLocation[] = [];
    session = new ReaderSession('book.epub', 'Seam Book');
    await session.open(
      viewport,
      null,
      null,
      null,
      scrolledAppearance,
      (location) => {
        events.push(location);
      },
      vi.fn(),
    );

    const rendition = mockHarness.getLatestRendition()!;
    const makeSectionContent = (
      sectionIndex: number,
      text: string,
      frameTop: number,
      paragraphTop: number,
    ): MockContentItem => {
      const doc = document.implementation.createHTMLDocument(`ch${sectionIndex + 1}`);
      const p = doc.createElement('p');
      p.textContent = text;
      const rect = new DOMRect(10, paragraphTop, 360, 100);
      p.getClientRects = () => [rect] as unknown as DOMRectList;
      p.getBoundingClientRect = () => rect;
      doc.body.appendChild(p);
      const frame = document.createElement('iframe');
      frame.getBoundingClientRect = () => new DOMRect(0, frameTop, 400, 400);
      return {
        sectionIndex,
        document: doc,
        window: { frameElement: frame } as unknown as Window & {
          frameElement?: HTMLElement | null;
        },
        cfiFromRange: () => `epubcfi(/6/${(sectionIndex + 1) * 2}!/4/2/1:0)`,
      };
    };

    const ch1 = makeSectionContent(0, 'Chapter one closing paragraph', 0, 240);
    const ch2 = makeSectionContent(1, 'Chapter two opening paragraph', 400, 40);
    const ch3 = makeSectionContent(2, 'Chapter three offscreen paragraph', 900, 40);
    rendition.setContents([ch1, ch2, ch3]);

    events.length = 0;
    rendition.manager.container.scrollTop = 200;
    rendition.manager.container.dispatchEvent(new Event('scroll'));
    rendition.location = {
      start: {
        cfi: 'epubcfi(/6/2!/4/8/1:0)',
        href: 'ch1.xhtml',
        index: 0,
        displayed: { page: 5, total: 5 },
      },
      end: {
        cfi: 'epubcfi(/6/4!/4/2/1:20)',
        href: 'ch2.xhtml',
        index: 1,
        displayed: { page: 1, total: 5 },
      },
    };
    await rendition.reportLocation();

    expect(events).toHaveLength(1);
    expect(events[0]?.endCfi).toBe('epubcfi(/6/4!/4/2/1:20)');

    const passages = session.getVisiblePassages();
    expect(passages.map((p) => p.text)).toEqual([
      'Chapter one closing paragraph',
      'Chapter two opening paragraph',
    ]);
  });

  it('passes zero initial prefill offset during scrolled startup and restores lookahead offset after open completes', async () => {
    session = new ReaderSession('book.epub', 'Prefill Book');
    await session.open(viewport, null, null, null, scrolledAppearance, vi.fn(), vi.fn());

    expect(mockHarness.getLatestRenderOptions()?.offset).toBe(0);
    expect(mockHarness.getInitialOffsetDuringDisplay()).toBe(0);
    expect(mockHarness.getLatestRendition()?.manager.settings.offset).toBe(500);
    expect(mockHarness.getLatestRendition()?.settings.offset).toBe(500);
  });

  it('passes zero prefill offset during mid-book paginated-to-scrolled swap and restores lookahead offset after display completes', async () => {
    session = new ReaderSession('book.epub', 'Prefill Book');
    await session.open(
      viewport,
      null,
      null,
      null,
      { ...defaultAppearance, flow: 'paginated' },
      vi.fn(),
      vi.fn(),
    );

    const paginatedRendition = mockHarness.getLatestRendition()!;
    session.applyAppearance(scrolledAppearance);

    const scrolledRendition = mockHarness.getLatestRendition()!;
    expect(scrolledRendition).not.toBe(paginatedRendition);
    const reportLocationSpy = vi.spyOn(scrolledRendition, 'reportLocation');

    await vi.waitFor(() => {
      expect(reportLocationSpy).toHaveBeenCalledTimes(1);
    });

    expect(mockHarness.getLatestRenderOptions()?.offset).toBe(0);
    expect(mockHarness.getInitialOffsetDuringDisplay()).toBe(0);
    expect(mockHarness.getLatestRendition()?.manager.settings.offset).toBe(500);
    expect(mockHarness.getLatestRendition()?.settings.offset).toBe(500);
  });
});
