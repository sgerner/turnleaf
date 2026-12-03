import { vi, type Mock } from 'vitest';

export interface MockTocItem {
  label: string;
  href: string;
  subitems?: MockTocItem[];
}

export interface MockSpineSection {
  href: string;
  index: number;
  document?: Document;
  contents?: Element;
  load?: () => Promise<unknown>;
  render?: () => Promise<string>;
  unload?: () => void;
  cfiFromRange?: (range: Range) => string;
}

type HookTask = (...args: unknown[]) => unknown;

export function createMockSpineContentHook() {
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

export const DEFAULT_MOCK_SPINE_SECTIONS: readonly MockSpineSection[] = [
  { href: 'first.xhtml', index: 0 },
  { href: 'second.xhtml', index: 1 },
];

export interface MockEpubHarnessOptions {
  createBook?: Mock<(...args: unknown[]) => unknown> | undefined;
  display?: ((target?: string) => Promise<void>) | undefined;
  getContents?: (() => unknown[]) | undefined;
  currentLocation?: (() => unknown) | undefined;
  spine?:
    | {
        sections?: readonly MockSpineSection[] | undefined;
        each?: ((visit: (section: MockSpineSection) => void) => void) | undefined;
      }
    | undefined;
}

export function createMockEpubHarness(options: MockEpubHarnessOptions = {}) {
  const initialSections: MockSpineSection[] = [
    ...(options.spine?.sections ?? DEFAULT_MOCK_SPINE_SECTIONS),
  ];
  let loadedContents: unknown[] = [];

  const defaultDisplay = options.display ?? (async () => {});
  const defaultGetContents = options.getContents ?? ((): unknown[] => loadedContents);
  const defaultCurrentLocation = options.currentLocation ?? ((): unknown => undefined);

  const rendition = {
    hooks: { content: { register: vi.fn() }, unloaded: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined as { start: { cfi: string } } | undefined,
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    getRange: vi.fn(),
    getContents: vi.fn(defaultGetContents),
    setContents(next: unknown[]) {
      loadedContents = next;
      rendition.getContents.mockImplementation(() => loadedContents);
    },
    display: vi.fn<(target?: string) => Promise<void>>(defaultDisplay),
    next: vi.fn(async () => {}),
    prev: vi.fn(async () => {}),
    currentLocation: vi.fn<() => unknown>(defaultCurrentLocation),
    resize: vi.fn(),
    destroy: vi.fn(),
  };

  const defaultSpineEach = (visit: (section: MockSpineSection) => void) => {
    if (options.spine?.each) {
      options.spine.each(visit);
      return;
    }
    for (const section of spine.sections) {
      visit(section);
    }
  };

  const spine = {
    hooks: { content: createMockSpineContentHook() },
    sections: [...initialSections],
    each: vi.fn(defaultSpineEach),
  };

  const book = {
    load: vi.fn(),
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    packaging: {
      navPath: '' as string | false,
      ncxPath: '' as string | false,
    } as {
      navPath: string | false;
      ncxPath: string | false;
      metadata?: { direction?: string | null };
    },
    spine,
    navigation: { toc: [] as MockTocItem[] },
  };

  const createBook = options.createBook ?? vi.fn<(...args: unknown[]) => unknown>();
  createBook.mockImplementation(() => book);

  function reset(): void {
    loadedContents = [];
    rendition.hooks.content.register.mockReset();
    rendition.hooks.unloaded.register.mockReset();
    rendition.on.mockReset();
    rendition.off.mockReset();
    rendition.started = Promise.resolve();
    rendition.location = undefined;
    rendition.themes = { register: vi.fn(), select: vi.fn() };
    rendition.annotations = { highlight: vi.fn(), remove: vi.fn() };
    rendition.getRange.mockReset();
    rendition.getContents.mockReset();
    rendition.getContents.mockImplementation(defaultGetContents);
    rendition.display.mockReset();
    rendition.display.mockImplementation(defaultDisplay);
    rendition.next = vi.fn(async () => {});
    rendition.prev = vi.fn(async () => {});
    if (
      typeof rendition.currentLocation === 'function' &&
      'mockReset' in rendition.currentLocation
    ) {
      rendition.currentLocation.mockReset();
      rendition.currentLocation.mockImplementation(defaultCurrentLocation);
    } else {
      rendition.currentLocation = vi.fn<() => unknown>(defaultCurrentLocation);
    }
    rendition.resize.mockReset();
    rendition.resize.mockImplementation(() => {});
    rendition.destroy.mockReset();
    delete (rendition as { views?: unknown }).views;

    spine.hooks = { content: createMockSpineContentHook() };
    spine.sections = [...initialSections];
    spine.each.mockReset();
    spine.each.mockImplementation(defaultSpineEach);

    book.load.mockReset();
    book.renderTo.mockReset();
    book.renderTo.mockImplementation(() => rendition);
    book.destroy.mockReset();
    book.packaging = { navPath: '', ncxPath: '' };
    book.navigation.toc = [];

    createBook.mockReset();
    createBook.mockImplementation(() => book);
  }

  return {
    book,
    rendition,
    defaultSpineSections: initialSections,
    createBook,
    reset,
  };
}

export function stubResizeObserver() {
  const callbacks: ResizeObserverCallback[] = [];
  const observe = vi.fn<(target: Element, options?: ResizeObserverOptions | undefined) => void>();
  const unobserve = vi.fn<(target: Element) => void>();
  const disconnect = vi.fn<() => void>();

  class MockResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(callback);
    }

    observe(target: Element, options?: ResizeObserverOptions): void {
      observe(target, options);
    }

    unobserve(target: Element): void {
      unobserve(target);
    }

    disconnect(): void {
      disconnect();
    }
  }

  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  return {
    callbacks,
    observe,
    unobserve,
    disconnect,
    trigger(width: number, height: number, index = 0): void {
      const observer = { observe, unobserve, disconnect } as ResizeObserver;
      callbacks[index]?.([{ contentRect: { width, height } } as ResizeObserverEntry], observer);
    },
  };
}
