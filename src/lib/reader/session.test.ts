// @vitest-environment jsdom

import type { Contents as EpubContents, Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { defaultAppearance, parseAppearance } from './appearance';
import { getCachedReaderFontCss, warmReaderFontAssets } from './fonts';
import { parseKavitaXPath, resolveContentXPath, toKavitaXPath } from './kavita-xpath';

const PAGE_WIDTH = 300;

const createBookMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    default: (...args: unknown[]) => createBookMock(...args),
  };
});

import epub, { Book, Contents, EpubCFI, Layout, Rendition } from 'epubjs';
import {
  createMockEpubHarness,
  createMockSpineContentHook,
  stubResizeObserver,
} from './fixtures/session-test-helpers';
import {
  measureClampedContentsTextWidth,
  normalizeEpubLanguageTag,
  ReaderSession,
  resolveReaderKeyboardAction,
  resolveReaderPaginationLayout,
  resolveReaderSwipeAction,
  sanitizeEpubDocument,
} from './session';

const testState = {
  sections: [] as Array<{ href: string; index: number; contents: EpubContents }>,
  activeSectionIndex: 0,
  displayedPage: 1,
  currentCfi: null as string | null,
};

const {
  book: mockBook,
  rendition: mockRendition,
  reset: resetMockEpubHarness,
} = createMockEpubHarness({
  createBook: createBookMock,
  getContents: () => {
    const active = testState.sections[testState.activeSectionIndex];
    return active ? [active.contents] : [];
  },
  display: async (target?: string) => {
    if (!target) {
      testState.activeSectionIndex = 0;
      testState.displayedPage = 1;
      testState.currentCfi = null;
      return;
    }
    if (target.startsWith('epubcfi(')) {
      const active = testState.sections[testState.activeSectionIndex];
      if (!active) throw new Error('No active section');
      const offset = await active.contents.locationOf(target);
      testState.displayedPage = Math.floor(offset.left / PAGE_WIDTH) + 1;
      testState.currentCfi = target;
      return;
    }
    const found = testState.sections.find((section) => section.href === target);
    if (!found) throw new Error(`Unknown section: ${target}`);
    testState.activeSectionIndex = found.index;
    testState.displayedPage = 1;
    testState.currentCfi = null;
  },
  spine: {
    each: (visit) => {
      for (const section of testState.sections) {
        visit({
          href: section.href,
          index: section.index,
          document: section.contents.document,
          contents: section.contents.document.documentElement,
          load: async () => section.contents.document.documentElement,
          cfiFromRange: (range: Range) => section.contents.cfiFromRange(range),
          unload: vi.fn(),
        } as unknown as Parameters<typeof visit>[0]);
      }
    },
  },
  currentLocation: () => {
    const section = testState.sections[testState.activeSectionIndex];
    if (!section) return null;
    const cfi =
      testState.currentCfi ??
      mockRendition.location?.start.cfi ??
      section.contents.cfiFromNode(section.contents.document.body);
    const position = {
      href: section.href,
      index: section.index,
      cfi,
      displayed: { page: testState.displayedPage, total: Math.max(testState.displayedPage, 1) },
    };
    return { start: position, end: position } as unknown as Location;
  },
});

const mockCurrentLocation = mockRendition.currentLocation;

function mockLocationForSection(sectionIndex: number, cfi: string): Location {
  const section = testState.sections[sectionIndex]!;
  const position = {
    href: section.href,
    index: section.index,
    cfi,
    displayed: { page: testState.displayedPage, total: Math.max(testState.displayedPage, 1) },
  };
  return { start: position, end: position } as unknown as Location;
}

function createSectionContents(
  xhtml: string,
  index: number,
  pagePositions: Record<string, number> = {},
): EpubContents {
  const doc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');
  Object.defineProperty(doc, 'defaultView', { value: window, configurable: true });
  for (const [selector, page] of Object.entries(pagePositions)) {
    const element = doc.querySelector(selector);
    if (!element) throw new Error(`Missing selector in test fixture: ${selector}`);
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect((page - 1) * PAGE_WIDTH, 0, PAGE_WIDTH, 400),
    );
  }
  const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  try {
    return new Contents(doc, doc.body, `/6/${(index + 1) * 2}[section-${index + 1}]`, index);
  } finally {
    rafSpy.mockRestore();
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface SimulatedSection {
  href: string;
  index: number;
  html: string;
  cfiTargets: Record<string, { unthemedPage: number; pageAt18: number; pageAt34: number }>;
  pagesAt16: number;
  pagesAt18: number;
  pagesAt34: number;
}

interface SimulatedContents {
  document: Document;
  window: Window;
  sectionIndex: number;
  cfiFromRange: (range: Range) => string;
  cfiFromNode: (node: Node) => string;
  range: (cfi: string) => Range | null;
  resizeCheck: Mock<() => void>;
}

function createSimulatedEpubHarness(sections: SimulatedSection[]) {
  const pageWidth = PAGE_WIDTH;
  const contentHooks: Array<(contents: EpubContents) => unknown> = [];
  const renderHooks: Array<(view: unknown) => unknown> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const currentThemeRules: Record<string, Record<string, Record<string, string>>> = {};
  let selectedTheme = 'default';
  let scrollLeft = 0;
  let scrollWidth = pageWidth;
  let containerEl: HTMLDivElement | null = null;

  const setScrollLeft = (next: number) => {
    scrollLeft = next;
    if (containerEl) {
      containerEl.scrollLeft = next;
      const targetContainer = containerEl;
      queueMicrotask(() => {
        targetContainer.dispatchEvent(new Event('scroll'));
      });
    }
  };

  // Non-iterable Views collection matching epub.js Views helper (only exposes forEach, not Symbol.iterator).
  const activeViews: Array<{
    section: SimulatedSection;
    displayed: boolean;
    width: () => number;
    destroy: () => void;
    expand: Mock<() => void>;
    contents?: SimulatedContents;
    pane?: { render: Mock<() => void> };
    locationOf: (target: string) => { left: number; top: number };
  }> = [];

  const viewsCollection = {
    forEach(callback: (view: (typeof activeViews)[number]) => void) {
      activeViews.forEach(callback);
    },
  };

  const injectTheme = (contents: Pick<SimulatedContents, 'document'>) => {
    const rules = currentThemeRules[selectedTheme];
    if (!rules) return;
    let style = contents.document.getElementById(
      `epubjs-inserted-css-${selectedTheme}`,
    ) as HTMLStyleElement | null;
    if (!style) {
      style = contents.document.createElement('style');
      style.id = `epubjs-inserted-css-${selectedTheme}`;
      contents.document.head.appendChild(style);
    }
    const fontSize = rules.body?.['font-size'] ?? '16px';
    style.dataset.fontSize = fontSize;
    contents.document.body.classList.add(selectedTheme);
  };

  // Match epub.js Rendition constructor: Themes.inject registers on hooks.content before ReaderSession.open.
  contentHooks.push(injectTheme);

  const measurePages = (doc: Document, section: SimulatedSection): number => {
    const themeStyle = doc.getElementById('epubjs-inserted-css-turnleaf');
    const fontSizeAttr =
      themeStyle?.dataset.fontSize ||
      themeStyle?.textContent?.match(/font-size:\s*([^;!]+)/)?.[1]?.trim() ||
      '';
    const hasLinkPending = doc.querySelector('link[rel="stylesheet"]') !== null;
    const sanitizedStyles = [...doc.querySelectorAll('style:not([id])')].some((node) =>
      (node.textContent ?? '').includes('--chapter-ready'),
    );
    const expectsExternalCss = section.html.includes('rel="stylesheet"');
    if (hasLinkPending || (expectsExternalCss && !sanitizedStyles)) {
      return section.pagesAt16;
    }
    if (fontSizeAttr.startsWith('34px')) return section.pagesAt34;
    if (fontSizeAttr.startsWith('18px')) return section.pagesAt18;
    return section.pagesAt16;
  };

  const emit = (event: string, ...args: unknown[]) => {
    for (const handler of listeners.get(event) ?? []) {
      handler(...args);
    }
  };

  const clearViews = () => {
    setScrollLeft(0);
    scrollWidth = pageWidth;
    for (const view of [...activeViews]) {
      view.destroy();
    }
    activeViews.length = 0;
  };

  const createView = vi.fn((section: SimulatedSection) => {
    let viewWidth = 0;
    let cachedSize = { width: 0, height: 0 };
    const pane = { render: vi.fn<() => void>() };
    const view: (typeof activeViews)[number] & {
      display: () => Promise<unknown>;
    } = {
      section,
      displayed: false,
      pane,
      width: () => viewWidth,
      locationOf: (target: string) => {
        const entry = section.cfiTargets[target];
        if (!entry || !view.contents) return { left: 0, top: 0 };
        const pages = measurePages(view.contents.document, section);
        const page =
          pages === section.pagesAt34
            ? entry.pageAt34
            : pages === section.pagesAt18
              ? entry.pageAt18
              : entry.unthemedPage;
        return { left: (page - 1) * pageWidth, top: 0 };
      },
      expand: vi.fn<() => void>(() => {
        if (!view.contents || !view.displayed) {
          if (view.contents) {
            viewWidth = measurePages(view.contents.document, section) * pageWidth;
            scrollWidth = viewWidth;
          }
          return;
        }
        const nextWidth = measurePages(view.contents.document, section) * pageWidth;
        if (nextWidth !== viewWidth) {
          viewWidth = nextWidth;
          scrollWidth = nextWidth;
          view.pane?.render();
        }
      }),
      destroy: vi.fn<() => void>(() => {
        if (!view.displayed) return;
        view.displayed = false;
        delete view.contents;
        delete view.pane;
      }),
      display: async () => {
        if (!view.displayed) {
          const doc = new DOMParser().parseFromString(section.html, 'application/xhtml+xml');
          const resizeCheck = vi.fn<() => void>(() => {
            if (!view.contents) return;
            const width = measurePages(view.contents.document, section) * pageWidth;
            if (width !== cachedSize.width) {
              cachedSize = { width, height: 400 };
              if (view.displayed) view.expand();
            }
          });
          view.contents = {
            document: doc,
            window: window as unknown as Window,
            sectionIndex: section.index,
            cfiFromRange: (range: Range) => {
              const startNode = range.startContainer;
              const element =
                startNode.nodeType === Node.ELEMENT_NODE
                  ? (startNode as Element)
                  : startNode.parentElement;
              return element?.closest('[data-cfi]')?.getAttribute('data-cfi') ?? '';
            },
            cfiFromNode: (node: Node) =>
              (node as Element)?.closest?.('[data-cfi]')?.getAttribute('data-cfi') ?? '',
            range: (cfi: string) => (cfi in section.cfiTargets ? doc.createRange() : null),
            resizeCheck,
          };

          // Initial unthemed render expands at 16px before afterDisplayed hooks run.
          view.expand();
          view.displayed = true;

          // Match epub.js Rendition.afterDisplayed: detached hooks.render -> hooks.content -> rendered chain.
          void Promise.all(renderHooks.map((hook) => hook(view))).then(async () => {
            if (view.contents) {
              await Promise.all(
                contentHooks.map((hook) => hook(view.contents as unknown as EpubContents)),
              );
            }
            if (view.displayed) {
              emit('rendered', section, view);
            }
          });
        }
        return view;
      },
    };
    return view;
  });

  const moveTo = (offset: { left: number; top: number }) => {
    let distX = Math.floor(offset.left / pageWidth) * pageWidth;
    if (distX + pageWidth > scrollWidth) {
      distX = scrollWidth - pageWidth;
    }
    setScrollLeft(Math.max(0, distX));
  };

  const manager = {
    layout: { delta: pageWidth },
    scrollTo: vi.fn((x: number) => {
      setScrollLeft(x);
    }),
    createView,
    clear: clearViews,
  };

  const reportRelocated = (section: SimulatedSection, requestedTarget?: string) => {
    const activeScrollLeft = containerEl ? containerEl.scrollLeft : scrollLeft;
    scrollLeft = activeScrollLeft;
    const total = Math.max(1, Math.round(scrollWidth / pageWidth));
    const page = Math.floor(activeScrollLeft / pageWidth) + 1;
    let resolvedCfi =
      page > 1
        ? `epubcfi(/6/${(section.index + 1) * 2}!/4/2/${page * 2}:0)`
        : `epubcfi(/6/${(section.index + 1) * 2}!/4/2/2:0)`;
    if (requestedTarget && section.cfiTargets[requestedTarget]) {
      const targetOffset =
        activeViews
          .find((item) => item.section.index === section.index)
          ?.locationOf(requestedTarget).left ?? 0;
      if (targetOffset === activeScrollLeft) {
        resolvedCfi = requestedTarget;
      } else {
        resolvedCfi = `clamped-page-${page}`;
      }
    }
    const location = {
      start: {
        cfi: resolvedCfi,
        href: section.href,
        index: section.index,
        percentage: (page - 1) / total,
        displayed: { page, total },
      },
    } as Location;
    rendition.location = location;
    emit('relocated', location);
  };

  const rendition = {
    manager,
    location: undefined as Location | undefined,
    hooks: {
      content: {
        register: vi.fn((fn: (contents: EpubContents) => unknown) => {
          contentHooks.push(fn);
        }),
      },
      render: {
        register: vi.fn((fn: (view: unknown) => unknown) => {
          renderHooks.push(fn);
        }),
      },
    },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(handler);
    }),
    started: Promise.resolve(),
    themes: {
      register: vi.fn((name: string, rules: Record<string, Record<string, string>>) => {
        currentThemeRules[name] = rules;
      }),
      select: vi.fn((name: string) => {
        selectedTheme = name;
        for (const view of activeViews) {
          if (view.displayed && view.contents) injectTheme(view.contents);
        }
      }),
    },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    getContents: vi.fn(() =>
      activeViews
        .filter((candidate) => candidate.displayed && Boolean(candidate.contents))
        .map((candidate) => candidate.contents!),
    ),
    views: vi.fn(() => viewsCollection),
    next: vi.fn(async () => {
      if (activeViews.length === 0) return;
      const lastView = activeViews[activeViews.length - 1]!;
      const left = scrollLeft + pageWidth + pageWidth;
      if (left <= scrollWidth) {
        setScrollLeft(scrollLeft + pageWidth);
        reportRelocated(lastView.section);
        return;
      }
      const nextSection = sections[lastView.section.index + 1];
      if (!nextSection) return;
      manager.clear();
      const view = manager.createView(nextSection);
      activeViews.push(view);
      try {
        await view.display();
      } catch {
        return;
      }
      if (!view.displayed) return;
      emit('displayed', nextSection, view);
      await Promise.resolve();
      reportRelocated(nextSection);
    }),
    prev: vi.fn(async () => {
      if (activeViews.length === 0) return;
      const firstView = activeViews[0]!;
      if (scrollLeft > 0) {
        setScrollLeft(Math.max(0, scrollLeft - pageWidth));
        reportRelocated(firstView.section);
        return;
      }
      const prevSection = sections[firstView.section.index - 1];
      if (!prevSection) return;
      manager.clear();
      const view = manager.createView(prevSection);
      activeViews.unshift(view);
      try {
        await view.display();
      } catch {
        return;
      }
      if (!view.displayed) return;
      setScrollLeft(Math.max(0, scrollWidth - pageWidth));
      emit('displayed', prevSection, view);
      await Promise.resolve();
      reportRelocated(prevSection);
    }),
    display: vi.fn(async (target?: string) => {
      const section =
        (target
          ? sections.find(
              (candidate) => candidate.href === target || target in candidate.cfiTargets,
            )
          : sections[0]) ?? null;
      if (!section) throw new Error('No Section Found');
      const isSectionHref = target === undefined || target === section.href;
      const existing = activeViews.find(
        (candidate) => candidate.displayed && candidate.section.index === section.index,
      );
      if (existing) {
        setScrollLeft(0);
        if (!isSectionHref && target) {
          moveTo(existing.locationOf(target));
        }
        emit('displayed', section);
        await Promise.resolve();
        reportRelocated(section, isSectionHref ? undefined : target);
        return;
      }
      manager.clear();
      const view = manager.createView(section);
      activeViews.push(view);
      await view.display();
      if (!isSectionHref && target) {
        moveTo(view.locationOf(target));
      }
      emit('displayed', section);
      await Promise.resolve();
      reportRelocated(section, isSectionHref ? undefined : target);
    }),
    resize: vi.fn((width?: number, height?: number) => {
      manager.clear();
      emit('resized', { width: width ?? pageWidth, height: height ?? 400 });
      if (rendition.location?.start?.cfi) {
        const cfiToRestore = rendition.location.start.cfi;
        queueMicrotask(() => {
          void rendition.display(cfiToRestore);
        });
      }
    }),
    destroy: vi.fn(() => {
      manager.clear();
    }),
  };
  Object.assign(rendition, {
    currentLocation: vi.fn(() => rendition.location ?? null),
  });

  const spineSections = sections.map((section) => {
    const spineSection = {
      href: section.href,
      index: section.index,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: async () => {
        spineSection.document = new DOMParser().parseFromString(
          section.html,
          'application/xhtml+xml',
        );
        spineSection.contents = spineSection.document.documentElement;
        return spineSection.document.documentElement;
      },
      unload: () => {
        spineSection.document = undefined;
        spineSection.contents = undefined;
      },
    };
    return spineSection;
  });

  const book = {
    renderTo: vi.fn((target?: HTMLElement) => {
      if (target) {
        containerEl = document.createElement('div');
        containerEl.className = 'epub-container';
        target.appendChild(containerEl);
      }
      return rendition;
    }),
    load: vi.fn(async () => undefined),
    destroy: vi.fn(),
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of spineSections) {
          visit(section);
        }
      }),
    },
    navigation: { toc: [] },
  };

  createBookMock.mockReturnValue(book);

  return {
    book,
    rendition,
    manager,
    activeViews,
    getScrollLeft: () => scrollLeft,
    getScrollWidth: () => scrollWidth,
  };
}
describe('Kavita EPUB locations', () => {
  it('adds the one-based Kavita spine fragment to an EPUB content path', () => {
    expect(toKavitaXPath('/html/body/section[1]/p[4]', 2)).toBe(
      '//body/DocFragment[3]/body/section[1]/p[4]',
    );
  });

  it('removes indexed HTML and body roots produced by EPUB documents', () => {
    expect(toKavitaXPath('/html[1]/body[1]/div[2]/p[3]', 0)).toBe(
      '//body/DocFragment[1]/body/div[2]/p[3]',
    );
  });

  it('maps a Kavita location back to a zero-based EPUB spine and content path', () => {
    expect(parseKavitaXPath('//body/DocFragment[3]/body/section[1]/p[4]')).toEqual({
      spineIndex: 2,
      contentXPath: '/html/body/section[1]/p[4]',
    });
  });

  it('accepts Kavita chapter-body locations with a trailing slash', () => {
    expect(parseKavitaXPath('//body/DocFragment[2]/body/')).toEqual({
      spineIndex: 1,
      contentXPath: '/html/body',
    });
  });

  it('rejects unscoped and invalid locations instead of opening the wrong chapter', () => {
    expect(parseKavitaXPath('/html/body/p[1]')).toBeNull();
    expect(parseKavitaXPath('//body/DocFragment[0]/body/p[1]')).toBeNull();
  });

  it('resolves Kavita paths through XHTML-style element names', () => {
    const document = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><section><p>one</p><p>two</p></section></body></html>',
      'application/xhtml+xml',
    );
    expect(resolveContentXPath(document, '/html/body/section[1]/p[2]')?.textContent).toBe('two');
    expect(resolveContentXPath(document, '/html/body')?.localName).toBe('body');
  });

  it('counts XPath indices among siblings of the requested tag', () => {
    const document = new DOMParser().parseFromString(
      '<html><body><p>first</p><h2>heading</h2><p>second</p></body></html>',
      'text/html',
    );
    expect(resolveContentXPath(document, '/html/body/p[2]')?.textContent).toBe('second');
    expect(resolveContentXPath(document, '/html/body/h2[1]')?.textContent).toBe('heading');
  });
});

describe('ReaderSession startup failures', () => {
  const open = (session: ReaderSession): Promise<boolean> =>
    session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

  it('reports a book open failure while the rendition is waiting and removes the listener', async () => {
    const on = vi.fn<(event: string, listener: (error: Error) => void) => void>();
    const off = vi.fn();
    createBookMock.mockReturnValueOnce({ ...mockBook, on, off });
    const originalStarted = mockRendition.started;
    mockRendition.started = new Promise<void>(() => {});
    const session = new ReaderSession('book.epub');
    try {
      const pending = open(session);
      const listener = on.mock.calls.find(([event]) => event === 'openFailed')?.[1];
      expect(listener).toBeDefined();
      listener!(new Error('The book could not be read.'));
      await expect(pending).rejects.toThrow('The book could not be read.');
      expect(off).toHaveBeenCalledExactlyOnceWith('openFailed', listener);
      expect(mockRendition.destroy).toHaveBeenCalled();
    } finally {
      mockRendition.started = originalStarted;
      session.destroy();
    }
  });

  it('preserves the original open failure when rendition cleanup also fails', async () => {
    const on = vi.fn<(event: string, listener: (error: Error) => void) => void>();
    createBookMock.mockReturnValueOnce({ ...mockBook, on });
    const originalStarted = mockRendition.started;
    mockRendition.started = new Promise<void>(() => {});
    vi.mocked(mockRendition.destroy).mockImplementationOnce(() => {
      throw new Error('Rendition did not attach');
    });
    const session = new ReaderSession('book.epub');
    try {
      const pending = open(session);
      on.mock.calls.find(([event]) => event === 'openFailed')?.[1](new Error('Book open failed'));
      await expect(pending).rejects.toThrow('Book open failed');
      expect(mockBook.destroy).toHaveBeenCalled();
    } finally {
      mockRendition.started = originalStarted;
      session.destroy();
    }
  });

  it('times out when EPUB.js never settles its startup queue', async () => {
    vi.useFakeTimers();
    const originalStarted = mockRendition.started;
    mockRendition.started = new Promise<void>(() => {});
    const session = new ReaderSession('book.epub');
    try {
      const rejected = expect(open(session)).rejects.toThrow('Opening this EPUB timed out.');
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      expect(mockRendition.destroy).toHaveBeenCalled();
    } finally {
      mockRendition.started = originalStarted;
      session.destroy();
      vi.useRealTimers();
    }
  });
});

describe('ReaderSession XPath restoration', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;
  let createdContents: EpubContents[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resetMockEpubHarness();
    testState.activeSectionIndex = 0;
    testState.displayedPage = 1;
    testState.currentCfi = null;
    mockCurrentLocation.mockReset().mockImplementation(() => {
      const section = testState.sections[testState.activeSectionIndex];
      if (!section) return null;
      const cfi =
        testState.currentCfi ??
        mockRendition.location?.start.cfi ??
        section.contents.cfiFromNode(section.contents.document.body);
      const position = {
        href: section.href,
        index: section.index,
        cfi,
        displayed: { page: testState.displayedPage, total: Math.max(testState.displayedPage, 1) },
      };
      return { start: position, end: position } as unknown as Location;
    });
    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      const container =
        this.startContainer.nodeType === Node.ELEMENT_NODE
          ? (this.startContainer as Element)
          : this.startContainer.parentElement;
      return container?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0);
    };

    const chapterOne = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <section id="main">
          <p id="opening">Page one opening</p>
          <p id="plain-p">Second page paragraph</p>
          <p id="styled-p"><em id="nested-em"><span>Third page emphasis</span></em></p>
          <blockquote id="quote-block">
            <p id="quote-p">Fourth page quote</p>
          </blockquote>
          <figure id="media-figure">
            <img src="map.png" alt="World map" />
          </figure>
          <hr id="scene-break" />
        </section>
        <section id="nested-section">
          <h2 id="section-heading">Seventh page section</h2>
        </section>
        <section id="ornament-section">
          <img src="ornament.png" alt="" />
        </section>
      </body></html>`,
      0,
      {
        '#opening': 1,
        '#plain-p': 2,
        '#nested-em span': 3,
        '#quote-p': 4,
        '#media-figure': 5,
        '#scene-break': 6,
        '#section-heading': 7,
        '#ornament-section': 8,
      },
    );

    const chapterTwo = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <figure id="hero-image"><img src="hero.png" alt="" /></figure>
        <p id="after-hero">Page two chapter body text</p>
      </body></html>`,
      1,
      {
        '#hero-image': 1,
        '#after-hero': 2,
      },
    );

    const chapterThree = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter three</p></body></html>`,
      2,
    );

    const chapterFour = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter four fallback</p></body></html>`,
      3,
    );

    createdContents = [chapterOne, chapterTwo, chapterThree, chapterFour];
    testState.sections = [
      { href: 'chapter-one.xhtml', index: 0, contents: chapterOne },
      { href: 'chapter-two.xhtml', index: 1, contents: chapterTwo },
      { href: 'chapter-three.xhtml', index: 2, contents: chapterThree },
      { href: 'chapter-four.xhtml', index: 3, contents: chapterFour },
    ];
  });

  afterEach(() => {
    for (const contents of createdContents) {
      contents.destroy();
    }
    createdContents = [];
    testState.sections = [];
    if (originalRangeRect) {
      Range.prototype.getBoundingClientRect = originalRangeRect;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
  });

  it.each([
    {
      label: '<p>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[2]',
      expectedPage: 2,
      expectedTextStep: true,
    },
    {
      label: '<p> wrapping <em>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[3]',
      expectedPage: 3,
      expectedTextStep: true,
    },
    {
      label: '<em>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[3]/em[1]',
      expectedPage: 3,
      expectedTextStep: true,
    },
    {
      label: '<blockquote>',
      xpath: '//body/DocFragment[1]/body/section[1]/blockquote[1]',
      expectedPage: 4,
      expectedTextStep: true,
    },
    {
      label: '<figure>',
      xpath: '//body/DocFragment[1]/body/section[1]/figure[1]',
      expectedPage: 5,
      expectedTextStep: false,
    },
    {
      label: '<hr>',
      xpath: '//body/DocFragment[1]/body/section[1]/hr[1]',
      expectedPage: 6,
      expectedTextStep: false,
    },
    {
      label: '<section> with nested text',
      xpath: '//body/DocFragment[1]/body/section[2]',
      expectedPage: 7,
      expectedTextStep: true,
    },
    {
      label: '<section> without text',
      xpath: '//body/DocFragment[1]/body/section[3]',
      expectedPage: 8,
      expectedTextStep: false,
    },
  ])(
    'restores multi-page chapters via displayServerLocation and Contents.locationOf for $label',
    async ({ xpath, expectedPage, expectedTextStep }) => {
      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      mockRendition.display.mockClear();

      const restored = await session.displayServerLocation(xpath);
      expect(restored).toBe(true);
      expect(mockRendition.display).toHaveBeenCalledTimes(2);
      expect(mockRendition.display).toHaveBeenNthCalledWith(1, 'chapter-one.xhtml');

      const cfi = mockRendition.display.mock.calls[1]?.[0] as string;
      expect(cfi).toMatch(/^epubcfi\(/);
      if (expectedTextStep) {
        expect(cfi).toMatch(/\/1:\d+\)$/);
      } else {
        expect(cfi).not.toContain('/1:0');
      }

      const chapterOneContents = testState.sections[0]!.contents;
      expect(chapterOneContents.range(cfi)).not.toBeNull();
      expect(await chapterOneContents.locationOf(cfi)).toEqual({
        left: (expectedPage - 1) * PAGE_WIDTH,
        top: 0,
      });
      expect(testState.displayedPage).toBe(expectedPage);

      session.destroy();
    },
  );

  it.each([
    ['missing live location', () => null],
    ['wrong live section', () => mockLocationForSection(1, 'epubcfi(/6/4!/4/2:0)')],
  ])(
    'rejects XPath restoration when the displayed section is %s',
    async (_label, getLiveLocation) => {
      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      mockRendition.display.mockClear();
      mockCurrentLocation.mockReturnValueOnce(getLiveLocation() as Location | null);

      await expect(
        session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[2]'),
      ).resolves.toBe(false);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-one.xhtml');
      session.destroy();
    },
  );

  it('rejects a displayed XPath CFI when the live page does not contain that CFI', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.display.mockClear();
    const laterCfi = testState.sections[0]!.contents.cfiFromNode(
      testState.sections[0]!.contents.document.querySelector('#quote-p')!,
    );
    mockCurrentLocation
      .mockReturnValueOnce(mockLocationForSection(0, testState.currentCfi ?? 'epubcfi(/6/2!/4/2)'))
      .mockReturnValueOnce(mockLocationForSection(0, laterCfi));

    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[2]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).toHaveBeenCalledTimes(2);
    session.destroy();
  });

  it('does not continue an XPath restore after a linked navigation supersedes it', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.display.mockClear();
    const pendingRestore = session.displayServerLocation(
      '//body/DocFragment[1]/body/section[1]/p[2]',
    );
    const activateContentLink = (
      session as unknown as {
        activateContentLink: (link: Element, contents: EpubContents, driveDisplay: boolean) => void;
      }
    ).activateContentLink;
    const link = testState.sections[0]!.contents.document.createElement('a');
    link.href = 'chapter-two.xhtml#after-hero';
    activateContentLink.call(session, link, testState.sections[0]!.contents, true);
    expect(session.hasPendingUserNavigation()).toBe(true);
    await expect(pendingRestore).resolves.toBe(false);
    session.destroy();
  });

  it('restores multi-page XPath targets during open without falling back to serverPercentage', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/figure[1]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(testState.activeSectionIndex).toBe(0);
    expect(testState.displayedPage).toBe(5);
    expect(mockRendition.display).not.toHaveBeenCalledWith('chapter-four.xhtml');
    session.destroy();
  });

  it('keeps /html/body chapter-root targets on page one without secondary CFI navigation', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[2]/body',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-two.xhtml');
    expect(testState.activeSectionIndex).toBe(1);
    expect(testState.displayedPage).toBe(1);

    mockRendition.display.mockClear();
    await expect(session.displayServerLocation('//body/DocFragment[2]/body/')).resolves.toBe(true);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-two.xhtml');
    expect(testState.displayedPage).toBe(1);

    session.destroy();
  });

  it('returns false for missing XPath nodes and falls back to serverPercentage during open', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/p[99]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(mockRendition.display).toHaveBeenLastCalledWith('chapter-four.xhtml');
    expect(testState.activeSectionIndex).toBe(3);

    mockRendition.display.mockClear();
    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[99]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).not.toHaveBeenCalled();

    session.destroy();
  });

  it('returns false when contents.range(cfi) resolves to null and falls back to serverPercentage', async () => {
    const chapterOneContents = testState.sections[0]!.contents;
    const rangeSpy = vi
      .spyOn(chapterOneContents, 'range')
      .mockReturnValue(null as unknown as Range);

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/p[2]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(rangeSpy).toHaveBeenCalledOnce();
    expect(mockRendition.display.mock.calls).toEqual([
      ['chapter-one.xhtml'],
      ['chapter-four.xhtml'],
    ]);
    expect(testState.activeSectionIndex).toBe(3);

    mockRendition.display.mockClear();
    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[2]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-one.xhtml');

    session.destroy();
  });

  it('rejects an out-of-range saved CFI offset and falls back to serverPercentage', async () => {
    const paragraph = testState.sections[0]!.contents.document.querySelector('#opening')!;
    const point = document.createRange();
    point.setStart(paragraph.firstChild!, 0);
    point.collapse(true);
    const validCfi = testState.sections[0]!.contents.cfiFromRange(point);
    const missingCfi = validCfi.replace(/:\d+\)$/, ':999)');
    const display = mockRendition.display.getMockImplementation();
    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;
    mockRendition.display.mockImplementation(async (target?: string) => {
      if (target === missingCfi) {
        await display?.();
        return;
      }
      await display?.(target);
    });

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        document.createElement('div'),
        missingCfi,
        null,
        0.85,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      expect(mockRendition.display.mock.calls).toEqual([['chapter-four.xhtml']]);
      expect(testState.activeSectionIndex).toBe(3);
    } finally {
      session.destroy();
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('displays a saved CFI when its spine path resolves in the chapter document', async () => {
    const validCfi = testState.sections[0]!.contents.cfiFromNode(
      testState.sections[0]!.contents.document.querySelector('#plain-p')!,
    );
    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;
    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        document.createElement('div'),
        validCfi,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(validCfi);
      expect(testState.activeSectionIndex).toBe(0);
    } finally {
      session.destroy();
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('rejects malformed and range saved CFIs before calling section.load', async () => {
    const installUnloadedSpine = () => {
      const spineRecords = testState.sections.map((entry) => {
        const record = {
          href: entry.href,
          index: entry.index,
          document: undefined as Document | undefined,
          contents: undefined as Element | undefined,
          load: vi.fn(async () => {
            record.document = entry.contents.document;
            record.contents = entry.contents.document.documentElement;
            return record.contents;
          }),
          cfiFromRange: (range: Range) => entry.contents.cfiFromRange(range),
          unload: vi.fn(() => {
            record.document = undefined;
            record.contents = undefined;
          }),
        };
        return record;
      });
      mockBook.spine.each.mockImplementation((visit) => {
        for (const record of spineRecords) {
          visit(record as unknown as Parameters<typeof visit>[0]);
        }
      });
      return spineRecords;
    };

    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;

    try {
      for (const badCfi of [
        'epubcfi(/6/2[section-1]!/2/2[main]/2[opening],/1:0,/1:4)',
        'epubcfi(/6/2[section-1]!bad)',
        '  epubcfi(/6/2[section-1]!/2/2[main]/4[plain-p])',
      ]) {
        testState.activeSectionIndex = -1;
        mockRendition.display.mockClear();
        const spineRecords = installUnloadedSpine();
        const session = new ReaderSession('book.epub');
        try {
          const restored = await session.open(
            document.createElement('div'),
            badCfi,
            null,
            0.85,
            defaultAppearance,
            vi.fn(),
            vi.fn(),
          );
          expect(restored).toBe(true);
          expect(spineRecords[0]!.load).not.toHaveBeenCalled();
          expect(spineRecords[0]!.unload).not.toHaveBeenCalled();
          expect(mockRendition.display.mock.calls).toEqual([['chapter-four.xhtml']]);
          expect(testState.activeSectionIndex).toBe(3);
        } finally {
          session.destroy();
        }
      }
    } finally {
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('unloads temporarily loaded sections on invalid saved CFIs while preserving preloaded sections', async () => {
    const paragraph = testState.sections[1]!.contents.document.querySelector('p')!;
    const point = document.createRange();
    point.setStart(paragraph.firstChild!, 0);
    point.collapse(true);
    const validChapterTwoCfi = testState.sections[1]!.contents.cfiFromRange(point);
    const staleOffsetCfi = validChapterTwoCfi.replace(/:\d+\)$/, ':999)');
    const missingIdCfi = 'epubcfi(/6/4[section-2]!/2/2[missing-anchor]/1:0)';

    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;

    try {
      for (const invalidCfi of [staleOffsetCfi, missingIdCfi]) {
        testState.activeSectionIndex = -1;
        mockRendition.display.mockClear();
        const unloadEvents: string[] = [];
        const spineRecords = testState.sections.map((entry) => {
          const record = {
            href: entry.href,
            index: entry.index,
            document: undefined as Document | undefined,
            contents: undefined as Element | undefined,
            load: vi.fn(async () => {
              record.document = entry.contents.document;
              record.contents = entry.contents.document.documentElement;
              return record.contents;
            }),
            cfiFromRange: (range: Range) => entry.contents.cfiFromRange(range),
            unload: vi.fn(() => {
              unloadEvents.push(`unload:${entry.href}`);
              record.document = undefined;
              record.contents = undefined;
            }),
          };
          return record;
        });
        mockBook.spine.each.mockImplementation((visit) => {
          for (const record of spineRecords) {
            visit(record as unknown as Parameters<typeof visit>[0]);
          }
        });
        const baseDisplay = mockRendition.display.getMockImplementation();
        mockRendition.display.mockImplementation(async (target?: string) => {
          unloadEvents.push(`display:${target ?? ''}`);
          await baseDisplay?.(target);
        });

        const session = new ReaderSession('book.epub');
        try {
          await session.open(
            document.createElement('div'),
            invalidCfi,
            null,
            0.85,
            defaultAppearance,
            vi.fn(),
            vi.fn(),
          );
          expect(spineRecords[1]!.load).toHaveBeenCalledOnce();
          expect(spineRecords[1]!.unload).toHaveBeenCalledOnce();
          expect(spineRecords[1]!.contents).toBeUndefined();
          expect(spineRecords[1]!.document).toBeUndefined();
          expect(unloadEvents).toEqual(['unload:chapter-two.xhtml', 'display:chapter-four.xhtml']);
        } finally {
          session.destroy();
        }
      }

      // Preloaded section (wasLoaded = true) is not unloaded when validation fails
      testState.activeSectionIndex = -1;
      mockRendition.display.mockClear();
      const preloadedUnload = vi.fn();
      mockBook.spine.each.mockImplementation((visit) => {
        for (const entry of testState.sections) {
          visit({
            href: entry.href,
            index: entry.index,
            document: entry.contents.document,
            contents: entry.contents.document.documentElement,
            load: vi.fn(async () => entry.contents.document.documentElement),
            cfiFromRange: (range: Range) => entry.contents.cfiFromRange(range),
            unload: entry.index === 1 ? preloadedUnload : vi.fn(),
          } as unknown as Parameters<typeof visit>[0]);
        }
      });
      const preloadedSession = new ReaderSession('book.epub');
      try {
        await preloadedSession.open(
          document.createElement('div'),
          staleOffsetCfi,
          null,
          0.85,
          defaultAppearance,
          vi.fn(),
          vi.fn(),
        );
        expect(preloadedUnload).not.toHaveBeenCalled();
      } finally {
        preloadedSession.destroy();
      }
    } finally {
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('unloads unrendered sections on superseded generations, destroyed sessions, and failed display fallbacks', async () => {
    const validChapterTwoCfi = testState.sections[1]!.contents.cfiFromNode(
      testState.sections[1]!.contents.document.querySelector('p')!,
    );
    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;

    const createSpineHarness = (onChapterTwoLoad?: () => Promise<void>) => {
      const events: string[] = [];
      const spineRecords = testState.sections.map((entry) => {
        const record = {
          href: entry.href,
          index: entry.index,
          document: undefined as Document | undefined,
          contents: undefined as Element | undefined,
          load: vi.fn(async () => {
            if (entry.index === 1 && onChapterTwoLoad) {
              await onChapterTwoLoad();
            }
            record.document = entry.contents.document;
            record.contents = entry.contents.document.documentElement;
            return record.contents;
          }),
          cfiFromRange: (range: Range) => entry.contents.cfiFromRange(range),
          unload: vi.fn(() => {
            events.push(`unload:${entry.href}`);
            record.document = undefined;
            record.contents = undefined;
          }),
        };
        return record;
      });
      mockBook.spine.each.mockImplementation((visit) => {
        for (const record of spineRecords) {
          visit(record as unknown as Parameters<typeof visit>[0]);
        }
      });
      return { spineRecords, events };
    };

    try {
      // 1. Superseded generation during validateSavedCfi (another section rendered -> unloads unrendered chapter-two)
      {
        testState.activeSectionIndex = -1;
        const loadGate = createDeferred<void>();
        const { spineRecords } = createSpineHarness(() => loadGate.promise);
        const session = new ReaderSession('book.epub');
        const openPromise = session.open(
          document.createElement('div'),
          validChapterTwoCfi,
          null,
          null,
          defaultAppearance,
          vi.fn(),
          vi.fn(),
        );
        await vi.waitFor(() => expect(spineRecords[1]!.load).toHaveBeenCalledOnce());
        const supersedePromise = session.displayServerPercentage(0.85);
        await vi.waitFor(() => expect(testState.activeSectionIndex).toBe(3));
        loadGate.resolve();
        await expect(openPromise).resolves.toBe(false);
        await expect(supersedePromise).resolves.toBe(true);
        expect(spineRecords[1]!.unload).toHaveBeenCalledOnce();
        expect(spineRecords[1]!.contents).toBeUndefined();
        session.destroy();
      }

      // 2. Superseded generation where concurrent navigation already rendered chapter-two -> skips unload
      {
        testState.activeSectionIndex = -1;
        const loadGate = createDeferred<void>();
        const { spineRecords } = createSpineHarness(() => loadGate.promise);
        const session = new ReaderSession('book.epub');
        const openPromise = session.open(
          document.createElement('div'),
          validChapterTwoCfi,
          null,
          null,
          defaultAppearance,
          vi.fn(),
          vi.fn(),
        );
        await vi.waitFor(() => expect(spineRecords[1]!.load).toHaveBeenCalledOnce());
        const supersedeSameChapter = session.displayServerLocation('//body/DocFragment[2]/body');
        await vi.waitFor(() => expect(testState.activeSectionIndex).toBe(1));
        loadGate.resolve();
        await expect(openPromise).resolves.toBe(false);
        await expect(supersedeSameChapter).resolves.toBe(true);
        expect(spineRecords[1]!.unload).not.toHaveBeenCalled();
        expect(spineRecords[1]!.contents).toBeDefined();
        session.destroy();
      }

      // 3. Destroyed session while displayAtGeneration is in flight after validateSavedCfi retained section
      {
        testState.activeSectionIndex = -1;
        const displayGate = createDeferred<void>();
        const { spineRecords } = createSpineHarness();
        mockRendition.display.mockImplementation(async (target?: string) => {
          if (target === validChapterTwoCfi) {
            await displayGate.promise;
          }
        });
        const session = new ReaderSession('book.epub');
        const openPromise = session.open(
          document.createElement('div'),
          validChapterTwoCfi,
          null,
          null,
          defaultAppearance,
          vi.fn(),
          vi.fn(),
        );
        await vi.waitFor(() =>
          expect(mockRendition.display).toHaveBeenCalledWith(validChapterTwoCfi),
        );
        expect(spineRecords[1]!.contents).toBeDefined();
        session.destroy();
        displayGate.resolve();
        await expect(openPromise).resolves.toBe(false);
        expect(spineRecords[1]!.unload).toHaveBeenCalled();
        expect(spineRecords[1]!.contents).toBeUndefined();
        expect(spineRecords[1]!.document).toBeUndefined();
      }

      // 4. Fallback open when displayAtGeneration aborts or throws after validateSavedCfi retained section
      for (const failureMode of ['abort', 'throw'] as const) {
        testState.activeSectionIndex = -1;
        const { spineRecords, events } = createSpineHarness();
        mockRendition.display.mockImplementation(async (target?: string) => {
          events.push(`display:${target ?? ''}`);
          if (target === validChapterTwoCfi) {
            if (failureMode === 'abort') {
              const abort = new Error('EPUB view destroyed before display completed.');
              abort.name = 'TurnleafViewDisplayAborted';
              throw abort;
            }
            throw new Error('Section display failed');
          }
          const found = testState.sections.find((section) => section.href === target);
          if (!found) throw new Error(`Unknown section: ${target}`);
          testState.activeSectionIndex = found.index;
          testState.displayedPage = 1;
          testState.currentCfi = null;
        });

        const session = new ReaderSession('book.epub');
        try {
          const restored = await session.open(
            document.createElement('div'),
            validChapterTwoCfi,
            null,
            0.85,
            defaultAppearance,
            vi.fn(),
            vi.fn(),
          );
          expect(restored).toBe(true);
          expect(testState.activeSectionIndex).toBe(3);
          expect(spineRecords[1]!.load).toHaveBeenCalledOnce();
          expect(spineRecords[1]!.unload).toHaveBeenCalledOnce();
          expect(spineRecords[1]!.contents).toBeUndefined();
          expect(events).toEqual([
            `display:${validChapterTwoCfi}`,
            'unload:chapter-two.xhtml',
            'display:chapter-four.xhtml',
          ]);
        } finally {
          session.destroy();
        }
      }
    } finally {
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('opens continuous vertical scroll mode, unlocks vertical scrolling, reports user scroll relocations as page origin, and scrolls on next/previous', async () => {
    const host = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 3000 });
    container.scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
      if (typeof options === 'object' && options !== null) {
        if (typeof options.top === 'number') container.scrollTop = options.top;
        if (typeof options.left === 'number') container.scrollLeft = options.left;
      } else if (typeof y === 'number') {
        container.scrollTop = y;
      }
    }) as typeof container.scrollTo;
    host.appendChild(container);
    document.body.appendChild(host);

    const reported: Array<{ cfi: string; origin: string }> = [];
    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        host,
        null,
        null,
        null,
        { ...defaultAppearance, flow: 'scrolled' },
        (loc, origin) => {
          reported.push({ cfi: loc.cfi, origin });
        },
        vi.fn(),
      );

      expect(mockBook.renderTo).toHaveBeenCalledWith(
        host,
        expect.objectContaining({
          manager: 'continuous',
          flow: 'scrolled',
          spread: 'none',
        }),
      );

      // User scrolls vertically in continuous mode: scrollTop is preserved (not snapped back to 0)
      container.scrollTop = 420;
      container.dispatchEvent(new Event('scroll'));
      expect(container.scrollTop).toBe(420);

      // Relocation triggered by user scrolling reports origin 'page' so progress & Kavita sync update
      const relocatedHandler = mockRendition.on.mock.calls.find(
        (call) => call[0] === 'relocated',
      )?.[1] as ((location: Location) => void) | undefined;
      expect(relocatedHandler).toBeDefined();

      const nextCfi = 'epubcfi(/6/2!/4/4/1:0)';
      relocatedHandler?.({
        start: {
          href: 'chapter-one.xhtml',
          index: 0,
          cfi: nextCfi,
          displayed: { page: 2, total: 5 },
        },
        end: {
          href: 'chapter-one.xhtml',
          index: 0,
          cfi: nextCfi,
          displayed: { page: 2, total: 5 },
        },
      } as unknown as Location);

      expect(reported.at(-1)).toEqual({ cfi: nextCfi, origin: 'page' });

      // next() and previous() scroll vertically instead of calling rendition.next()/prev()
      mockRendition.next.mockClear();
      mockRendition.prev.mockClear();
      await session.next();
      expect(mockRendition.next).not.toHaveBeenCalled();
      expect(container.scrollTop).toBe(420 + Math.round(600 * 0.85));

      await session.previous();
      expect(mockRendition.prev).not.toHaveBeenCalled();
      expect(container.scrollTop).toBe(420);
    } finally {
      session.destroy();
      host.remove();
    }
  });
});

describe('ReaderSession publisher formatting cascade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockEpubHarness();
    testState.sections = [];
    testState.activeSectionIndex = 0;
    testState.displayedPage = 1;
  });

  it('preserves .scene-break and .epigraph styles when publisherStyles is true and overrides cleanly on toggle', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const originalThemes = mockRendition.themes;
    document.documentElement.style.setProperty('--color-surface-50', 'rgb(248, 250, 252)');
    document.documentElement.style.setProperty('--color-surface-950', 'rgb(15, 23, 42)');
    document.documentElement.style.setProperty('--color-primary-700', 'rgb(29, 78, 216)');
    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style>
        .scene-break { text-align: center; margin: 1.5em 0; }
        .epigraph { text-align: right; margin: 1.5em 2em; }
        .epigraph p { margin-bottom: 0.25em; }
        a { color: rgb(255, 0, 0); text-decoration: underline; }
      </style></head><body>
        <p id="body-copy">Ordinary paragraph <a id="active-link" href="#epigraph-line"><span id="active-link-span" style="color: rgb(255, 0, 0);">Active</span></a> <a id="stripped-link"><span id="stripped-link-span" style="color: rgb(255, 0, 0);">Stripped</span></a></p>
        <p id="scene-break" class="scene-break">* * *</p>
        <blockquote class="epigraph"><p id="epigraph-line">Epigraph quote</p></blockquote>
      </body></html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;
      mockRendition.location = { start: { cfi: 'epubcfi(/6/2!/4/2:0)' } };
      mockRendition.display.mockClear();

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      mockRendition.display.mockClear();

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      expect(styleOf('body-copy').textAlign).toBe('start');
      expect(styleOf('body-copy').marginBottom).toBe('10.8px');
      expect(styleOf('active-link').color).toBe('rgb(24, 65, 181)');
      expect(styleOf('active-link-span').color).toBe('rgb(24, 65, 181)');
      expect(styleOf('stripped-link').color).toBe(styleOf('body-copy').color);
      expect(styleOf('stripped-link').textDecoration).toBe('none');
      expect(styleOf('scene-break').textAlign).toBe('center');
      expect(styleOf('scene-break').marginBottom).toBe('27px');
      expect(styleOf('epigraph-line').textAlign).toBe('right');
      expect(styleOf('epigraph-line').marginBottom).toBe('4.5px');

      session.applyAppearance({
        ...defaultAppearance,
        alignment: 'justify',
        publisherStyles: false,
      });

      expect(styleOf('body-copy').textAlign).toBe('justify');
      expect(styleOf('active-link-span').color).toBe('rgb(24, 65, 181)');
      expect(styleOf('stripped-link').color).toBe(styleOf('body-copy').color);
      expect(styleOf('stripped-link-span').color).toBe(styleOf('body-copy').color);
      expect(styleOf('scene-break').textAlign).toBe('justify');
      expect(styleOf('scene-break').marginBottom).toBe('10.8px');
      expect(styleOf('epigraph-line').textAlign).toBe('justify');
      expect(styleOf('epigraph-line').marginBottom).toBe('10.8px');
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2:0)');

      mockRendition.display.mockClear();
      session.applyAppearance({
        ...defaultAppearance,
        alignment: 'justify',
        publisherStyles: true,
      });

      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(styleOf('body-copy').textAlign).toBe('justify');
      expect(styleOf('scene-break').textAlign).toBe('center');
      expect(styleOf('scene-break').marginBottom).toBe('27px');
      expect(styleOf('epigraph-line').textAlign).toBe('right');
      expect(styleOf('epigraph-line').marginBottom).toBe('4.5px');
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2:0)');

      session.destroy();
    } finally {
      document.documentElement.style.removeProperty('--color-surface-50');
      document.documentElement.style.removeProperty('--color-surface-950');
      document.documentElement.style.removeProperty('--color-primary-700');
      mockRendition.themes = originalThemes;
      mockRendition.location = undefined;
      testState.sections = [];
      frame.remove();
    }
  });

  it('uses margin-block-end, bounds vertical media height, applies bundled prose fonts, and preserves publisher CJK and Arabic fonts under publisher preset', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const originalThemes = mockRendition.themes;
    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style>
        body { font-family: 'Shippori Mincho', serif; }
        .arabic-callout { font-family: 'Amiri', serif; }
      </style></head><body>
        <p id="jp-body">吾輩は猫である。</p>
        <p id="ar-callout" class="arabic-callout">بسم الله الرحمن الرحيم</p>
        <figure id="plate"><img id="plate-img" src="illustration.png" alt="Plate" /></figure>
      </body></html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      const insertedStyleEl = chapterDoc.getElementById(
        'epubjs-inserted-css-turnleaf',
      ) as HTMLStyleElement | null;
      const insertedCss = Array.from(insertedStyleEl?.sheet?.cssRules ?? [])
        .map((rule) => rule.cssText)
        .join('\n');
      expect(insertedCss).toContain('margin-block-end');
      expect(insertedCss).not.toContain('margin-bottom');
      expect(insertedCss).toContain('max-height: 100% !important');
      expect(insertedCss).toContain('Noto Serif CJK JP');
      expect(insertedCss).toContain('Noto Naskh Arabic');

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      expect(styleOf('jp-body').fontFamily).toContain('Literata Variable');
      expect(styleOf('ar-callout').fontFamily).toContain('Literata Variable');
      expect(styleOf('plate-img').maxHeight).toBe('100%');

      session.applyAppearance({
        ...defaultAppearance,
        fontFamily: 'publisher',
        publisherStyles: true,
      });

      expect(styleOf('jp-body').fontFamily).toContain('Shippori Mincho');
      expect(styleOf('ar-callout').fontFamily).toContain('Amiri');

      session.applyAppearance({
        ...defaultAppearance,
        fontFamily: 'sans',
        publisherStyles: false,
      });

      expect(styleOf('jp-body').fontFamily).toContain('Noto Sans CJK JP');
      expect(styleOf('jp-body').fontFamily).toContain('Noto Sans Arabic');
      expect(styleOf('ar-callout').fontFamily).toContain('Noto Sans Arabic');

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      frame.remove();
    }
  });

  it('applies live horizontal margins (8, 24, 56 px) to document.body via epub.js Layout and Contents', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const originalThemes = mockRendition.themes;
    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write('<!doctype html><html><head></head><body><p>Margin test</p></body></html>');
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        documentElement: chapterDoc.documentElement,
        content: chapterDoc.body,
        window: frame.contentWindow,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const layout = new Layout({
        layout: 'reflowable',
        spread: 'auto',
        minSpreadWidth: 800,
        evenSpreads: false,
      });
      layout.flow('paginated');

      const viewport = document.createElement('div');
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1024, 768));

      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      for (const margin of [8, 24, 56]) {
        const pagination = resolveReaderPaginationLayout(1024, 768, {
          fontSize: defaultAppearance.fontSize,
          margin,
        });
        session.applyAppearance({ ...defaultAppearance, margin });
        layout.spread('auto', pagination.minSpreadWidth);
        layout.calculate(pagination.stageWidth, pagination.stageHeight, pagination.gap);
        layout.format(contents);

        const bodyStyle = frame.contentWindow!.getComputedStyle(chapterDoc.body);
        expect(bodyStyle.paddingLeft).toBe(`${margin}px`);
        expect(bodyStyle.paddingRight).toBe(`${margin}px`);
        expect(bodyStyle.columnGap).toBe(`${margin * 2}px`);
      }

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      frame.remove();
    }
  });

  it('strips author !important color flags, preserves #epubjs-inserted-css-turnleaf, and enforces >= 4.5:1 dark contrast across all 23 themes', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { cssColorToHex, skeletonThemes } = await import('../themes/themes');
    const { sanitizeEpubDocument } = await import('./session');

    const parseHex = (hex: string): [number, number, number] => {
      const value = Number.parseInt(hex.slice(1), 16);
      return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    };
    const toLinear = (byte: number): number => {
      const s = byte / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex);
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const contrastRatio = (fgHex: string, bgHex: string): number => {
      const l1 = luminance(fgHex);
      const l2 = luminance(bgHex);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const parseRgba = (css: string): { hex: string; alpha: number } => {
      const normalized = css.trim().toLowerCase();
      if (!normalized || normalized === 'transparent') return { hex: '#000000', alpha: 0 };
      const rgbaMatch = normalized.match(
        /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/,
      );
      if (rgbaMatch) {
        const hex = cssColorToHex(`rgb(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]})`)!;
        return { hex, alpha: Number(rgbaMatch[4]) };
      }
      return { hex: cssColorToHex(normalized) ?? '#000000', alpha: 1 };
    };
    const compositeHex = (fgHex: string, alpha: number, bgHex: string): string => {
      const [fr, fg, fb] = parseHex(fgHex);
      const [br, bg, bb] = parseHex(bgHex);
      const byte = (v: number) =>
        Math.max(0, Math.min(255, Math.round(v)))
          .toString(16)
          .padStart(2, '0');
      return `#${byte(fr * alpha + br * (1 - alpha))}${byte(fg * alpha + bg * (1 - alpha))}${byte(fb * alpha + bb * (1 - alpha))}`;
    };

    const viewport = document.createElement('div');
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    const originalThemes = mockRendition.themes;
    const prevDatasetTheme = document.documentElement.dataset.theme;
    const rootStyle = document.documentElement.style;

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style id="author-style">
        h2 { color: #111111 !important; }
        .callout { background-color: #f4f4f4 !important; color: #222222 !important; border-color: rgb(12, 34, 56) !important; padding: 6px !important; }
        .dark-callout { background-color: #111827 !important; color: #f9fafb !important; }
        .grad-callout { background-image: linear-gradient(135deg, #fef3c7, #fde68a) !important; }
        blockquote { border-left: 4px solid #1f2937 !important; background-image: linear-gradient(180deg, #f9fafb, #e5e7eb) !important; }
        pre { border: 1px solid #111827 !important; column-rule: 1px solid #111827 !important; }
        table, td, th { border: 1px solid #222222 !important; }
        td, th { background: #efefef !important; color: #1a1a1a !important; }
        hr { border-top: 1px solid #18181b !important; }
        svg { color: #111111 !important; }
        a, a span { color: #002244 !important; background-color: #111827 !important; background-image: linear-gradient(90deg, #111827, #1f2937) !important; text-decoration: none; }
      </style></head><body data-turnleaf-style="color: red">
        <h2 id="chapter-heading">Chapter Heading</h2>
        <div id="callout-box" class="callout"><p id="callout-copy">Callout body</p></div>
        <div id="dark-callout" class="dark-callout" style="padding: 12px;"><p id="dark-callout-copy">Dark callout body</p><a id="dark-callout-link" href="#fn2"><span id="dark-callout-link-span">Footnote 2</span></a></div>
        <div id="grad-callout" class="grad-callout" style="padding: 8px; background-image: linear-gradient(135deg, #fef3c7, #fde68a) !important;"><p id="grad-callout-copy">Gradient callout</p></div>
        <p><span id="inline-styled" style="color: #101010 !important; background: #fafafa !important; font-weight: 700 !important;">Inline span</span></p>
        <blockquote id="quote-callout" style="background-color: #f4f4f4 !important;"><p id="quote-copy">Quote text</p></blockquote>
        <aside id="aside-callout"><p>Aside note</p></aside>
        <pre id="code-callout">const x = 1;</pre>
        <hr id="chapter-rule" />
        <table id="chapter-table"><thead><tr><th id="table-head">Heading</th></tr></thead><tbody><tr><td id="table-cell">Cell</td></tr></tbody></table>
        <p><a id="chapter-link" href="#fn1"><span id="link-span" style="color: #001122 !important;">Footnote 1</span></a></p>
        <svg id="diagram" viewBox="0 0 10 10"><text id="diagram-label" x="1" y="5">Axis</text><text id="diagram-accent-label" x="1" y="9" fill="#38bdf8">Unit</text><rect id="diagram-rect" width="10" height="10" style="color: rgb(200, 10, 20) !important; background-color: rgb(10, 200, 30) !important;" fill="#ff0000" /></svg>
        <img id="chapter-img" src="diagram.png" alt="Diagram" style="background-color: rgb(240, 240, 240);" />
      </body></html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const applyThemeCssVars = (theme: string) => {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of [
          '--color-surface-50',
          '--color-surface-400',
          '--color-surface-600',
          '--color-surface-950',
          '--color-primary-300',
          '--color-primary-400',
          '--color-primary-600',
          '--color-primary-700',
          '--color-primary-200',
          '--color-primary-800',
        ]) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }
      };

      applyThemeCssVars('fennec');
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      // Sanitize after theme injection (matching epub.js hook order) to verify #epubjs-inserted-css-turnleaf survives intact.
      await sanitizeEpubDocument(chapterDoc);

      const authorCss = chapterDoc.getElementById('author-style')!.textContent ?? '';
      expect(authorCss).not.toMatch(
        /(?:^|[;{]\s*)(?:color|background(?:-(?:color|image))?|border(?:-[a-z-]+)?|(?:-webkit-)?column-rule(?:-color)?)\s*:[^;{}]*!important/i,
      );
      expect(authorCss).toContain('border-color: rgb(12, 34, 56)');
      expect(authorCss).toContain('padding: 6px !important');
      expect(chapterDoc.body.hasAttribute('data-turnleaf-style')).toBe(false);
      expect(chapterDoc.getElementById('inline-styled')!.getAttribute('style')).toContain(
        'font-weight: 700 !important',
      );
      expect(chapterDoc.getElementById('inline-styled')!.getAttribute('style')).not.toMatch(
        /(?:color|background(?:-image)?)\s*:[^;]*!important/i,
      );

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      // Light mode across all 23 themes normalizes opaque/gradient surfaces to <= 0.14 alpha tints and clamps text/links.
      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: true });

        const lightViewportBgHex = cssColorToHex(
          viewport.style.backgroundColor || viewport.style.background,
        )!;
        expect(cssColorToHex(styleOf('chapter-heading').color)).toBe('#111111');
        expect(chapterDoc.getElementById('dark-callout')!.getAttribute('style')).toContain(
          'padding: 12px;',
        );

        for (const surfaceId of [
          'callout-box',
          'dark-callout',
          'grad-callout',
          'inline-styled',
          'quote-callout',
          'table-head',
          'table-cell',
        ]) {
          const surfaceTint = parseRgba(styleOf(surfaceId).backgroundColor);
          expect(
            surfaceTint.alpha,
            `${theme} light ${surfaceId} alpha <= 0.14`,
          ).toBeLessThanOrEqual(0.14);
          expect(styleOf(surfaceId).backgroundImage).toBe('none');
        }

        const darkCalloutTint = parseRgba(styleOf('dark-callout').backgroundColor);
        expect(darkCalloutTint.alpha, `${theme} light dark-callout tint`).toBeGreaterThan(0);
        const normalizedDarkCalloutBg = compositeHex(
          darkCalloutTint.hex,
          darkCalloutTint.alpha,
          lightViewportBgHex,
        );
        expect(
          contrastRatio(
            cssColorToHex(styleOf('dark-callout-copy').color)!,
            normalizedDarkCalloutBg,
          ),
          `${theme} light normalized #111827 callout text contrast`,
        ).toBeGreaterThanOrEqual(4.6);

        for (const linkId of [
          'chapter-link',
          'link-span',
          'dark-callout-link',
          'dark-callout-link-span',
        ]) {
          expect(parseRgba(styleOf(linkId).backgroundColor).alpha).toBe(0);
          expect(styleOf(linkId).backgroundImage).toBe('none');
          const linkFg = cssColorToHex(styleOf(linkId).color)!;
          expect(
            contrastRatio(linkFg, lightViewportBgHex),
            `${theme} light ${linkId} page contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(linkFg, normalizedDarkCalloutBg),
            `${theme} light ${linkId} callout contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Media and SVG descendants keep author colors/fills untouched without data-turnleaf-* mutations.
        expect(cssColorToHex(styleOf('diagram-rect').color)).toBe('#c80a14');
        expect(cssColorToHex(styleOf('diagram-rect').backgroundColor)).toBe('#0ac81e');
        expect(cssColorToHex(styleOf('chapter-img').backgroundColor)).toBe('#f0f0f0');
        expect(
          chapterDoc.getElementById('diagram-rect')!.hasAttribute('data-turnleaf-style-state'),
        ).toBe(false);
        expect(
          chapterDoc.getElementById('chapter-img')!.hasAttribute('data-turnleaf-style-state'),
        ).toBe(false);
      }

      applyThemeCssVars('fennec');
      session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: true });
      const lightBgHex = cssColorToHex(
        viewport.style.backgroundColor || viewport.style.background,
      )!;

      // Light mode with publisherStyles: false restores data-turnleaf-* state and resets descendant colors.
      session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: false });
      expect(chapterDoc.querySelectorAll('[data-turnleaf-style-state]')).toHaveLength(0);
      expect(chapterDoc.querySelectorAll('[data-turnleaf-style]')).toHaveLength(0);
      expect(parseRgba(styleOf('callout-box').backgroundColor).alpha).toBe(0);
      expect(parseRgba(styleOf('dark-callout').backgroundColor).alpha).toBe(0);
      expect(parseRgba(styleOf('inline-styled').backgroundColor).alpha).toBe(0);
      expect(
        contrastRatio(cssColorToHex(styleOf('callout-copy').color)!, lightBgHex),
      ).toBeGreaterThanOrEqual(4.5);

      // Dark mode across all 23 themes guarantees >= 4.5:1 contrast for text, callouts, links, and SVG text, plus >= 3:1 borders without getComputedStyle walks.
      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        const chapterGetComputedStyleSpy = vi.spyOn(frame.contentWindow!, 'getComputedStyle');
        session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: true });
        expect(chapterGetComputedStyleSpy).not.toHaveBeenCalled();
        chapterGetComputedStyleSpy.mockRestore();

        const viewportBgHex = cssColorToHex(
          viewport.style.backgroundColor || viewport.style.background,
        )!;
        expect(viewportBgHex).toMatch(/^#[0-9a-f]{6}$/);
        expect(
          parseRgba(
            frame.contentWindow!.getComputedStyle(chapterDoc.documentElement).backgroundColor,
          ).alpha,
        ).toBe(0);
        expect(
          parseRgba(frame.contentWindow!.getComputedStyle(chapterDoc.body).backgroundColor).alpha,
        ).toBe(0);

        for (const id of [
          'chapter-heading',
          'callout-copy',
          'grad-callout-copy',
          'inline-styled',
          'table-cell',
        ]) {
          const elBg = parseRgba(styleOf(id).backgroundColor);
          expect(elBg.alpha, `${theme} ${id} background should be transparent`).toBe(0);
          expect(styleOf(id).backgroundImage, `${theme} ${id} backgroundImage`).toBe('none');
          const fgHex = cssColorToHex(styleOf(id).color)!;
          expect(
            contrastRatio(fgHex, viewportBgHex),
            `${theme} ${id} contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        for (const boxId of ['callout-box', 'dark-callout', 'grad-callout']) {
          expect(parseRgba(styleOf(boxId).backgroundColor).alpha).toBe(0);
          expect(styleOf(boxId).backgroundImage, `${theme} ${boxId} backgroundImage`).toBe('none');
        }

        let sampleCompositedCalloutBg = viewportBgHex;
        for (const calloutId of ['quote-callout', 'aside-callout', 'code-callout', 'table-head']) {
          const tint = parseRgba(styleOf(calloutId).backgroundColor);
          expect(tint.alpha, `${theme} ${calloutId} tint alpha`).toBeGreaterThan(0);
          expect(tint.alpha, `${theme} ${calloutId} tint stays translucent`).toBeLessThan(0.25);
          expect(styleOf(calloutId).backgroundImage, `${theme} ${calloutId} backgroundImage`).toBe(
            'none',
          );
          const compositedCalloutBg = compositeHex(tint.hex, tint.alpha, viewportBgHex);
          sampleCompositedCalloutBg = compositedCalloutBg;
          const fgHex = cssColorToHex(styleOf(calloutId).color)!;
          expect(
            contrastRatio(fgHex, compositedCalloutBg),
            `${theme} ${calloutId} text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        for (const borderId of [
          'chapter-table',
          'table-head',
          'table-cell',
          'chapter-rule',
          'quote-callout',
          'code-callout',
        ]) {
          const computed = styleOf(borderId);
          const rawBorder =
            computed.borderLeftColor || computed.borderTopColor || computed.borderColor;
          const borderHex = cssColorToHex(rawBorder)!;
          expect(
            contrastRatio(borderHex, viewportBgHex),
            `${theme} ${borderId} border page contrast`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            contrastRatio(borderHex, sampleCompositedCalloutBg),
            `${theme} ${borderId} border callout contrast`,
          ).toBeGreaterThanOrEqual(3);
        }

        const linkHex = cssColorToHex(styleOf('chapter-link').color)!;
        const linkSpanHex = cssColorToHex(styleOf('link-span').color)!;
        expect(linkSpanHex).toBe(linkHex);
        expect(contrastRatio(linkHex, viewportBgHex), `${theme} dark link`).toBeGreaterThanOrEqual(
          4.5,
        );
        if (theme === 'eink') {
          expect(
            styleOf('chapter-link').textDecorationLine || styleOf('chapter-link').textDecoration,
          ).toContain('underline');
        }

        // Root dark SVG color and unstyled <text> fills reach >= 4.5:1 while child SVG overrides stay intact.
        const svgColorHex = cssColorToHex(styleOf('diagram').color)!;
        expect(
          contrastRatio(svgColorHex, viewportBgHex),
          `${theme} root svg dark color contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(styleOf('diagram-label').fill.toLowerCase()).toBe('currentcolor');
        expect(cssColorToHex(styleOf('diagram-label').color)).toBe(svgColorHex);
        expect(styleOf('diagram-accent-label').fill.toLowerCase()).not.toBe('currentcolor');
        expect(chapterDoc.getElementById('diagram-accent-label')!.getAttribute('fill')).toBe(
          '#38bdf8',
        );

        // Media and SVG descendants remain untouched by color resets.
        expect(cssColorToHex(styleOf('diagram-rect').color)).toBe('#c80a14');
        expect(cssColorToHex(styleOf('diagram-rect').backgroundColor)).toBe('#0ac81e');
        expect(cssColorToHex(styleOf('chapter-img').backgroundColor)).toBe('#f0f0f0');
      }

      // Dark mode with publisherStyles: false clears translucent tints on blockquote, aside, pre, and th.
      session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: false });
      for (const calloutId of ['quote-callout', 'aside-callout', 'code-callout', 'table-head']) {
        expect(parseRgba(styleOf(calloutId).backgroundColor).alpha).toBe(0);
      }

      // Switching back to light mode re-applies translucent surface tints, and destroy() restores inline styles.
      session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: true });
      expect(chapterDoc.getElementById('dark-callout')!.getAttribute('style')).toContain(
        'padding: 12px;',
      );
      session.destroy();
      expect(chapterDoc.querySelectorAll('[data-turnleaf-style-state]')).toHaveLength(0);
      expect(chapterDoc.querySelectorAll('[data-turnleaf-style]')).toHaveLength(0);
      expect(chapterDoc.getElementById('dark-callout')!.getAttribute('style')).toBe(
        'padding: 12px;',
      );
      expect(chapterDoc.getElementById('callout-box')!.hasAttribute('style')).toBe(false);
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      for (const token of [
        '--color-surface-50',
        '--color-surface-400',
        '--color-surface-600',
        '--color-surface-950',
        '--color-primary-300',
        '--color-primary-400',
        '--color-primary-600',
        '--color-primary-700',
        '--color-primary-200',
        '--color-primary-800',
      ]) {
        rootStyle.removeProperty(token);
      }
      if (prevDatasetTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevDatasetTheme;
      }
      viewport.remove();
    }
  });

  it('backs dark-mode img and dark-stroke svg diagrams across all 23 themes, preserves figcaption text, and serializes currentColor SVGs on extraction', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { cssColorToHex, skeletonThemes } = await import('../themes/themes');
    const { contrastRatio, parseCssColor } = await import('./color-contrast');

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const originalThemes = mockRendition.themes;
    const prevDatasetTheme = document.documentElement.dataset.theme;
    const rootStyle = document.documentElement.style;
    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      createdBlobs.push(obj as Blob);
      return `blob:diagram-${createdBlobs.length}`;
    });

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style>
        figure { background-color: #ffffff; padding: 8px; }
        .axis-stroke { stroke: #1e293b; fill: none; }
        .theme-stroke { stroke: currentColor; fill: none; }
      </style></head><body>
        <figure id="raster-fig">
          <img id="raster-diagram" src="charts/gearbox.png" alt="Gearbox diagram" width="640" height="480" />
          <figcaption id="raster-caption">Figure 1.1: Gearbox cross-section.</figcaption>
        </figure>
        <figure id="dark-svg-fig">
          <svg id="dark-svg" viewBox="0 0 200 120">
            <title>Pressure curve</title>
            <path id="dark-svg-path" stroke="#111827" fill="none" d="M10 100 L190 20" />
          </svg>
          <figcaption id="dark-svg-caption">Figure 1.2: Pressure curve.</figcaption>
        </figure>
        <figure id="css-dark-svg-fig">
          <svg id="css-dark-svg" viewBox="0 0 200 120">
            <title>Velocity profile</title>
            <path id="css-dark-svg-path" class="axis-stroke" d="M10 60 L190 60" />
          </svg>
        </figure>
        <figure id="current-color-svg-fig">
          <svg id="current-color-svg" viewBox="0 0 200 120" stroke="currentColor" fill="none">
            <title>Theme-adaptive waveform</title>
            <style>.inner-label { fill: currentColor; }</style>
            <path id="current-color-path" style="stroke: currentColor;" d="M10 60 Q100 10 190 60" />
            <text id="current-color-text" class="inner-label" fill="currentColor" x="20" y="30">f(t)</text>
          </svg>
          <figcaption id="current-color-caption">Figure 1.3: Adaptive waveform.</figcaption>
        </figure>
      </body></html>`);
      chapterDoc.close();
      Object.defineProperty(chapterDoc, 'baseURI', {
        value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
        configurable: true,
      });

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        window: frame.contentWindow,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const applyThemeCssVars = (theme: string) => {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of [
          '--color-surface-50',
          '--color-surface-950',
          '--color-primary-300',
          '--color-primary-400',
          '--color-primary-600',
          '--color-primary-700',
          '--color-primary-200',
          '--color-primary-800',
        ]) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }
      };

      const onIllustration = vi.fn();
      applyThemeCssVars('fennec');
      const session = new ReaderSession('book.epub');
      await session.open(
        viewport,
        null,
        null,
        null,
        { ...defaultAppearance, mode: 'dark', publisherStyles: true },
        vi.fn(),
        vi.fn(),
        undefined,
        undefined,
        onIllustration,
      );

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);
      const darkInk: [number, number, number] = [17, 24, 39];

      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: true });

        const darkPageBg = parseCssColor(
          viewport.style.backgroundColor || viewport.style.background,
        )!;
        const imgPlate = parseCssColor(styleOf('raster-diagram').backgroundColor);
        const svgPlate = parseCssColor(styleOf('dark-svg').backgroundColor);
        const cssSvgPlate = parseCssColor(styleOf('css-dark-svg').backgroundColor);
        expect(imgPlate, `${theme} img light plate`).not.toBeNull();
        expect(svgPlate, `${theme} dark-stroke svg light plate`).not.toBeNull();
        expect(cssSvgPlate, `${theme} css dark-stroke svg light plate`).not.toBeNull();

        expect(
          contrastRatio(darkInk, imgPlate!),
          `${theme} dark-ink on img plate`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(darkInk, svgPlate!),
          `${theme} dark-ink on svg plate`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(darkInk, cssSvgPlate!),
          `${theme} dark-ink on css svg plate`,
        ).toBeGreaterThanOrEqual(3);
        if (theme === 'eink') {
          expect(cssColorToHex(styleOf('raster-diagram').backgroundColor)).toBe('#ffffff');
          expect(cssColorToHex(styleOf('dark-svg').backgroundColor)).toBe('#ffffff');
        }

        // Pure currentColor SVG stays transparent on the dark backdrop
        const currentColorBg = styleOf('current-color-svg').backgroundColor.trim().toLowerCase();
        expect(
          currentColorBg === 'transparent' || currentColorBg === 'rgba(0, 0, 0, 0)',
          `${theme} pure currentColor svg background: ${currentColorBg}`,
        ).toBe(true);

        // Figcaption stays on the dark page surface with >= 4.5:1 light text contrast
        for (const captionId of ['raster-caption', 'dark-svg-caption', 'current-color-caption']) {
          const capBg = styleOf(captionId).backgroundColor.trim().toLowerCase();
          expect(capBg === 'transparent' || capBg === 'rgba(0, 0, 0, 0)').toBe(true);
          const capFg = parseCssColor(styleOf(captionId).color)!;
          expect(
            contrastRatio(capFg, darkPageBg),
            `${theme} ${captionId} text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      // Extract illustrations in dark mode
      applyThemeCssVars('fennec');
      session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: true });
      const darkPageBg = parseCssColor(
        viewport.style.backgroundColor || viewport.style.background,
      )!;

      const clickCall = (mockRendition.on as Mock).mock.calls.find(([event]) => event === 'click');
      const clickListener = clickCall?.[1] as
        ((event: Partial<MouseEvent>, c: Contents) => void) | undefined;
      expect(clickListener).toBeTypeOf('function');

      // 1) Raster <img> gets preferLightSurface: true
      clickListener!(
        { target: chapterDoc.getElementById('raster-diagram')!, clientX: 180, clientY: 200 },
        contents,
      );
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(1));
      expect(onIllustration.mock.calls[0]?.[0]).toMatchObject({
        src: 'http://localhost/epub/OEBPS/charts/gearbox.png',
        caption: 'Figure 1.1: Gearbox cross-section.',
        preferLightSurface: true,
      });

      // 2) Dark-stroke <svg> gets preferLightSurface: true without baking background-color into serialized SVG
      clickListener!(
        { target: chapterDoc.getElementById('dark-svg-path')!, clientX: 180, clientY: 320 },
        contents,
      );
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(2));
      expect(onIllustration.mock.calls[1]?.[0]).toMatchObject({
        src: 'blob:diagram-1',
        alt: 'Pressure curve',
        caption: 'Figure 1.2: Pressure curve.',
        preferLightSurface: true,
      });
      const darkSvgText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(createdBlobs[0]!);
      });
      expect(darkSvgText).not.toContain('background-color');

      // 3) Pure currentColor <svg> resolves currentColor to light computed hex and keeps preferLightSurface: false
      clickListener!(
        { target: chapterDoc.getElementById('current-color-path')!, clientX: 180, clientY: 460 },
        contents,
      );
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(3));
      expect(onIllustration.mock.calls[2]?.[0]).toMatchObject({
        src: 'blob:diagram-2',
        alt: 'Theme-adaptive waveform',
        caption: 'Figure 1.3: Adaptive waveform.',
        preferLightSurface: false,
      });
      const currentColorSvgText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(createdBlobs[1]!);
      });
      expect(currentColorSvgText.toLowerCase()).not.toContain('currentcolor');
      const serializedSvgDoc = new DOMParser().parseFromString(
        currentColorSvgText,
        'image/svg+xml',
      );
      const serializedStroke = serializedSvgDoc.documentElement.getAttribute('stroke') ?? '';
      const serializedStrokeRgb = parseCssColor(serializedStroke);
      expect(serializedStrokeRgb).not.toBeNull();
      expect(contrastRatio(serializedStrokeRgb!, darkPageBg)).toBeGreaterThanOrEqual(3);

      // Switching back to light mode and destroying restores clean inline styles
      session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: true });
      expect(chapterDoc.getElementById('dark-svg')!.hasAttribute('style')).toBe(false);
      expect(chapterDoc.getElementById('css-dark-svg')!.hasAttribute('style')).toBe(false);
      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      for (const token of [
        '--color-surface-50',
        '--color-surface-950',
        '--color-primary-300',
        '--color-primary-400',
        '--color-primary-600',
        '--color-primary-700',
        '--color-primary-200',
        '--color-primary-800',
      ]) {
        rootStyle.removeProperty(token);
      }
      if (prevDatasetTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevDatasetTheme;
      }
      viewport.remove();
    }
  });

  it('mounts post-theme SVG highlights as mode-aware underlays with >= 4.5:1 contrast across all 23 themes', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { cssColorToHex, skeletonThemes } = await import('../themes/themes');

    const parseHex = (hex: string): [number, number, number] => {
      const value = Number.parseInt(hex.slice(1), 16);
      return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    };
    const toLinear = (byte: number): number => {
      const s = byte / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex);
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const contrastRatio = (fgHex: string, bgHex: string): number => {
      const l1 = luminance(fgHex);
      const l2 = luminance(bgHex);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const compositeHex = (fgHex: string, alpha: number, bgHex: string): string => {
      const [fr, fg, fb] = parseHex(fgHex);
      const [br, bg, bb] = parseHex(bgHex);
      const byte = (v: number) =>
        Math.max(0, Math.min(255, Math.round(v)))
          .toString(16)
          .padStart(2, '0');
      return `#${byte(fr * alpha + br * (1 - alpha))}${byte(fg * alpha + bg * (1 - alpha))}${byte(fb * alpha + bb * (1 - alpha))}`;
    };

    const viewport = document.createElement('div');
    const epubContainer = document.createElement('div');
    epubContainer.className = 'epub-container';
    const realRendition = new Rendition(new Book(), {});
    const IframeViewClass = (
      realRendition as unknown as {
        requireView: (name: string) => new (section: { index: number }) => {
          element: HTMLElement;
          iframe: HTMLIFrameElement;
          contents: Contents;
          index: number;
          displayed: boolean;
        };
      }
    ).requireView('iframe');
    const view = new IframeViewClass({ index: 0 });
    view.displayed = true;
    const epubView = view.element;
    const frame = document.createElement('iframe');
    view.iframe = frame;
    epubView.appendChild(frame);
    epubContainer.appendChild(epubView);
    viewport.appendChild(epubContainer);
    document.body.appendChild(viewport);
    vi.spyOn(epubView, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    const originalThemes = mockRendition.themes;
    const prevDatasetTheme = document.documentElement.dataset.theme;
    const rootStyle = document.documentElement.style;

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style>
        .shaded-callout { background-color: #111827; color: #f8fafc; }
      </style></head><body>
        <p id="hl-para">Highlighted reading passage with <a id="hl-link" href="#note">inline link</a>.</p>
        <div id="hl-callout" class="shaded-callout"><p id="hl-callout-para">Highlighted callout with <a id="hl-callout-link" href="#callout-note">callout link</a>.</p></div>
      </body></html>`);
      chapterDoc.close();

      const hlPara = chapterDoc.getElementById('hl-para')!;
      const hlRange = chapterDoc.createRange();
      hlRange.selectNodeContents(hlPara);
      const highlightBox = new DOMRect(16, 24, 240, 22);
      hlRange.getClientRects = () => [highlightBox] as unknown as DOMRectList;
      hlRange.getBoundingClientRect = () => highlightBox;

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        range: () => hlRange,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      view.contents = contents;
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];
      (mockRendition as { views?: () => unknown[] }).views = () => [view];

      const realThemes = realRendition.themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const applyThemeCssVars = (theme: string) => {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of [
          '--color-surface-50',
          '--color-surface-950',
          '--color-primary-300',
          '--color-primary-400',
          '--color-primary-600',
          '--color-primary-700',
          '--color-primary-200',
          '--color-primary-800',
        ]) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }
      };

      applyThemeCssVars('fennec');
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      // Spine pos 0 -> /6/2!... matches view.index === 0 in ReaderSession SVG underlays.
      const cfi = 'epubcfi(/6/2[section-1]!/4/2/1:0,/1:0,/1:28)';
      session.updateHighlights([{ cfi }]);
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();

      const svgEl = epubView.querySelector<SVGSVGElement>('svg.turnleaf-highlight-layer')!;
      expect(svgEl).not.toBeNull();
      expect(svgEl.getAttribute('aria-hidden')).toBe('true');
      expect(svgEl.getAttribute('pointer-events')).toBe('none');
      expect(svgEl.style.zIndex).toBe('0');
      expect(frame.style.position).toBe('relative');
      expect(frame.style.zIndex).toBe('1');
      expect(frame.style.backgroundColor).toBe('transparent');

      // Verify taps perform zero marks-pane hit-testing reads on the non-interactive SVG underlay.
      const initialGroup = epubView.querySelector('g.turnleaf-highlight')!;
      const markBoundsSpy = vi.spyOn(initialGroup, 'getBoundingClientRect');
      chapterDoc.dispatchEvent(
        new MouseEvent('click', { clientX: 40, clientY: 30, bubbles: true }),
      );
      expect(markBoundsSpy).not.toHaveBeenCalled();

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        for (const mode of ['light', 'dark'] as const) {
          session.applyAppearance({ ...defaultAppearance, mode, publisherStyles: true });
          const group = epubView.querySelector('g.turnleaf-highlight')!;
          const fill = group.getAttribute('fill')!;
          const stroke = group.getAttribute('stroke')!;
          const opacity = Number(group.getAttribute('fill-opacity'));
          expect(group.getAttribute('mix-blend-mode')).toBe('normal');

          if (theme === 'eink') {
            const [fr, fg, fb] = parseHex(fill);
            const [sr, sg, sb] = parseHex(stroke);
            expect(fr).toBe(fg);
            expect(fg).toBe(fb);
            expect(sr).toBe(sg);
            expect(sg).toBe(sb);
          }

          const viewportBgHex = cssColorToHex(
            viewport.style.backgroundColor || viewport.style.background,
          )!;
          expect(
            contrastRatio(stroke, viewportBgHex),
            `${theme} ${mode} highlight stroke contrast`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            contrastRatio(fill, viewportBgHex),
            `${theme} ${mode} highlight fill contrast`,
          ).toBeGreaterThanOrEqual(3);
          // Underlay compositing: highlight SVG paints over viewport background, untinted text paints on top.
          const highlightBgHex = compositeHex(fill, opacity, viewportBgHex);
          const textHex = cssColorToHex(styleOf('hl-para').color)!;
          const linkHex = cssColorToHex(styleOf('hl-link').color)!;

          expect(
            contrastRatio(textHex, highlightBgHex),
            `${theme} ${mode} highlighted text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(linkHex, highlightBgHex),
            `${theme} ${mode} highlighted link contrast`,
          ).toBeGreaterThanOrEqual(4.5);

          if (mode === 'light') {
            const calloutCss = styleOf('hl-callout').backgroundColor.trim().toLowerCase();
            const rgbaMatch = calloutCss.match(
              /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/,
            );
            const tintHex = rgbaMatch
              ? cssColorToHex(`rgb(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]})`)!
              : cssColorToHex(calloutCss)!;
            const tintAlpha = rgbaMatch
              ? Number(rgbaMatch[4])
              : calloutCss === 'transparent'
                ? 0
                : 1;
            expect(tintAlpha, `${theme} light callout underlay alpha`).toBeLessThanOrEqual(0.14);

            const calloutBgHex = compositeHex(tintHex, tintAlpha, viewportBgHex);
            const calloutHighlightBgHex = compositeHex(tintHex, tintAlpha, highlightBgHex);
            const calloutStrokeHex = compositeHex(tintHex, tintAlpha, stroke);
            const calloutTextHex = cssColorToHex(styleOf('hl-callout-para').color)!;
            const calloutLinkHex = cssColorToHex(styleOf('hl-callout-link').color)!;

            expect(
              contrastRatio(calloutStrokeHex, calloutBgHex),
              `${theme} light callout highlight stroke outer contrast`,
            ).toBeGreaterThanOrEqual(3);
            expect(
              contrastRatio(calloutStrokeHex, calloutHighlightBgHex),
              `${theme} light callout highlight stroke inner contrast`,
            ).toBeGreaterThanOrEqual(3);
            expect(
              contrastRatio(calloutTextHex, calloutHighlightBgHex),
              `${theme} light highlighted callout text contrast`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(calloutLinkHex, calloutHighlightBgHex),
              `${theme} light highlighted callout link contrast`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }

      session.destroy();
    } finally {
      delete (mockRendition as { views?: () => unknown[] }).views;
      mockRendition.themes = originalThemes;
      testState.sections = [];
      for (const token of [
        '--color-surface-50',
        '--color-surface-950',
        '--color-primary-300',
        '--color-primary-400',
        '--color-primary-600',
        '--color-primary-700',
        '--color-primary-200',
        '--color-primary-800',
      ]) {
        rootStyle.removeProperty(token);
      }
      if (prevDatasetTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevDatasetTheme;
      }
      viewport.remove();
    }
  });

  it('styles pre and table elements in place without inserting DOM wrappers that shift XPath indices', async () => {
    const originalThemes = mockRendition.themes;
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html>
        <html>
          <head>
            <style>
              pre { white-space: pre; }
              pre code { white-space: pre; }
              table { display: table; }
            </style>
          </head>
          <body>
            <p id="intro">Opening paragraph.</p>
            <pre id="code-block"><code id="code-inner">const line = "very-long-inline-token";</code></pre>
            <table id="wide-table"><tbody><tr><td>A</td><td>B</td><td>C</td></tr></tbody></table>
            <p id="follow-up">Paragraph after table.</p>
          </body>
        </html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        window: frame.contentWindow!,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      await prepare?.(contents);

      const preStyle = frame.contentWindow!.getComputedStyle(
        chapterDoc.getElementById('code-block')!,
      );
      const codeStyle = frame.contentWindow!.getComputedStyle(
        chapterDoc.getElementById('code-inner')!,
      );
      const tableStyle = frame.contentWindow!.getComputedStyle(
        chapterDoc.getElementById('wide-table')!,
      );

      expect(preStyle.whiteSpace).toBe('pre-wrap');
      expect(preStyle.overflowWrap).toBe('anywhere');
      expect(codeStyle.whiteSpace).toBe('pre-wrap');
      expect(tableStyle.display).toBe('block');
      expect(tableStyle.overflowX).toBe('auto');

      expect([...chapterDoc.body.children].map((child) => child.localName)).toEqual([
        'p',
        'pre',
        'table',
        'p',
      ]);
      const kavitaXPath = toKavitaXPath('/body/p[2]', 0);
      expect(kavitaXPath).toBe('//body/DocFragment[1]/body/p[2]');
      const parsed = parseKavitaXPath(kavitaXPath!);
      expect(parsed).not.toBeNull();
      expect(resolveContentXPath(chapterDoc, parsed!.contentXPath)).toBe(
        chapterDoc.getElementById('follow-up'),
      );

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      frame.remove();
    }
  });

  it('clamps Contents.textWidth across horizontally scrollable tables while keeping multi-column prose width', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const doc = frame.contentDocument!;
      doc.open();
      doc.write(
        '<!doctype html><html><body>' +
          '<p id="p1">Short intro</p>' +
          '<table id="t1" style="display: block; overflow-x: auto;"><tbody><tr><td id="cell-wide">Wide cell</td></tr></tbody></table>' +
          '</body></html>',
      );
      doc.close();
      const p1 = doc.getElementById('p1')!;
      const t1 = doc.getElementById('t1')!;
      const cellWide = doc.getElementById('cell-wide')!;

      vi.spyOn(t1, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 350, 120));
      vi.spyOn(cellWide, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 980, 120));
      vi.spyOn(doc, 'createRange').mockImplementation(() => {
        let startNode: Node | null = null;
        let endNode: Node | null = null;
        return {
          selectNodeContents(node: Node) {
            startNode = node.firstChild;
            endNode = node.lastChild;
          },
          setStartBefore(node: Node) {
            startNode = node;
          },
          setEndAfter(node: Node) {
            endNode = node;
          },
          getBoundingClientRect() {
            if (startNode && (startNode as Element).id === 'p2') {
              return new DOMRect(410, 0, 350, 30);
            }
            if (startNode === p1 && endNode === p1) {
              return new DOMRect(20, 0, 350, 30);
            }
            // Unclamped selectNodeContents(body) would include cellWide (width 980)
            return new DOMRect(20, 0, 980, 160);
          },
        } as unknown as Range;
      });

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: doc,
        content: doc.body,
        window: frame.contentWindow!,
      });

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      await prepare?.(contents);

      expect(measureClampedContentsTextWidth(contents)).toBe(350);
      expect(contents.textWidth()).toBe(350);

      const p2 = doc.createElement('p');
      p2.id = 'p2';
      p2.textContent = 'Second column prose';
      doc.body.appendChild(p2);

      expect(contents.textWidth()).toBe(740);
      session.destroy();
    } finally {
      frame.remove();
    }
  });

  it('caches discovered clip containers per document and skips full-DOM rescans on repeated calls', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const doc = frame.contentDocument!;
      const win = frame.contentWindow!;
      doc.open();
      doc.write(
        '<!doctype html><html><body>' +
          '<p id="p1">Short intro</p>' +
          '<table id="t1" style="display: block; overflow-x: auto;"><tbody><tr><td id="cell-wide">Wide cell</td></tr></tbody></table>' +
          '</body></html>',
      );
      doc.close();
      const p1 = doc.getElementById('p1')!;
      const t1 = doc.getElementById('t1')!;

      vi.spyOn(t1, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 350, 120));
      vi.spyOn(doc, 'createRange').mockImplementation(() => {
        let startNode: Node | null = null;
        let endNode: Node | null = null;
        return {
          selectNodeContents(node: Node) {
            startNode = node.firstChild;
            endNode = node.lastChild;
          },
          setStartBefore(node: Node) {
            startNode = node;
          },
          setEndAfter(node: Node) {
            endNode = node;
          },
          getBoundingClientRect() {
            if (startNode === p1 && endNode === p1) {
              return new DOMRect(20, 0, 350, 30);
            }
            return new DOMRect(20, 0, 980, 160);
          },
        } as unknown as Range;
      });

      const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
      const gcsSpy = vi.spyOn(win, 'getComputedStyle');
      const contents = { document: doc, content: doc.body, window: win };

      expect(measureClampedContentsTextWidth(contents)).toBe(350);
      expect(qsaSpy).toHaveBeenCalledTimes(1);
      const descendantCallsAfterFirst = gcsSpy.mock.calls.filter(([el]) => el !== doc.body).length;
      expect(descendantCallsAfterFirst).toBeGreaterThan(0);

      qsaSpy.mockClear();
      gcsSpy.mockClear();

      expect(measureClampedContentsTextWidth(contents)).toBe(350);
      expect(measureClampedContentsTextWidth(contents)).toBe(350);
      expect(qsaSpy).not.toHaveBeenCalled();
      expect(gcsSpy.mock.calls.filter(([el]) => el !== doc.body)).toHaveLength(0);
    } finally {
      frame.remove();
    }
  });

  it('invalidates the clip-container cache when a new clip container is appended or style/class changes overflow-x', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const doc = frame.contentDocument!;
      const win = frame.contentWindow!;
      doc.open();
      doc.write(
        '<!doctype html><html><body>' +
          '<p id="p1">Intro</p>' +
          '<div id="box"><span id="wide-inner">Wide</span></div>' +
          '</body></html>',
      );
      doc.close();
      const p1 = doc.getElementById('p1')!;
      const box = doc.getElementById('box')!;

      const origGetComputedStyle = win.getComputedStyle.bind(win);
      const gcsSpy = vi.spyOn(win, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const base = origGetComputedStyle(el, pseudo);
        if (el.classList?.contains('force-clip')) {
          return { overflowX: 'auto' } as CSSStyleDeclaration;
        }
        return base;
      });
      vi.spyOn(box, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 320, 80));
      vi.spyOn(doc, 'createRange').mockImplementation(() => {
        let startNode: Node | null = null;
        let endNode: Node | null = null;
        return {
          selectNodeContents(node: Node) {
            startNode = node.firstChild;
            endNode = node.lastChild;
          },
          setStartBefore(node: Node) {
            startNode = node;
          },
          setEndAfter(node: Node) {
            endNode = node;
          },
          getBoundingClientRect() {
            if (startNode === p1 && endNode === p1) {
              return new DOMRect(20, 0, 320, 30);
            }
            if (startNode === box && endNode === box) {
              return new DOMRect(20, 40, 940, 80);
            }
            return new DOMRect(20, 0, 940, 140);
          },
        } as unknown as Range;
      });

      const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
      const contents = { document: doc, content: doc.body, window: win };

      // Initially no clip container -> full unclamped width 940
      expect(measureClampedContentsTextWidth(contents)).toBe(940);
      expect(qsaSpy).toHaveBeenCalledTimes(1);

      // Mutating style on descendant invalidates cache and clamps to box width 320
      box.style.overflowX = 'auto';
      expect(measureClampedContentsTextWidth(contents)).toBe(320);
      expect(qsaSpy).toHaveBeenCalledTimes(2);

      // Removing inline overflow-x invalidates and restores 940
      box.style.overflowX = '';
      expect(measureClampedContentsTextWidth(contents)).toBe(940);
      expect(qsaSpy).toHaveBeenCalledTimes(3);

      // Mutating class attribute invalidates cache and clamps via class rule
      box.classList.add('force-clip');
      expect(measureClampedContentsTextWidth(contents)).toBe(320);
      expect(qsaSpy).toHaveBeenCalledTimes(4);

      // Appending a new clip container to doc.body invalidates cache
      const appended = doc.createElement('div');
      appended.id = 'appended-clip';
      appended.style.overflowX = 'scroll';
      vi.spyOn(appended, 'getBoundingClientRect').mockReturnValue(new DOMRect(420, 0, 300, 50));
      doc.body.appendChild(appended);

      expect(measureClampedContentsTextWidth(contents)).toBe(700);
      expect(qsaSpy).toHaveBeenCalledTimes(5);
      expect(gcsSpy).toHaveBeenCalled();
    } finally {
      frame.remove();
    }
  });

  it('preserves the clip-container cache across internal theme CSS updates and invalidates on publisherStyles toggle or author stylesheet mutations', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const doc = frame.contentDocument!;
      const win = frame.contentWindow!;
      doc.open();
      doc.write(
        '<!doctype html><html><head>' +
          '<style id="author-style">.box { overflow-x: auto; }</style>' +
          '</head><body>' +
          '<p id="p1">Chapter text</p>' +
          '<div id="box" style="overflow-x: auto;">Wide box</div>' +
          '</body></html>',
      );
      doc.close();
      const p1 = doc.getElementById('p1')!;
      const box = doc.getElementById('box')!;

      vi.spyOn(box, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 350, 80));
      vi.spyOn(doc, 'createRange').mockImplementation(() => {
        let startNode: Node | null = null;
        let endNode: Node | null = null;
        return {
          selectNodeContents(node: Node) {
            startNode = node.firstChild;
            endNode = node.lastChild;
          },
          setStartBefore(node: Node) {
            startNode = node;
          },
          setEndAfter(node: Node) {
            endNode = node;
          },
          getBoundingClientRect() {
            if (startNode === p1 && endNode === p1) {
              return new DOMRect(20, 0, 350, 30);
            }
            return new DOMRect(20, 0, 900, 140);
          },
        } as unknown as Range;
      });

      const contents = Object.assign(Object.create(Contents.prototype) as Record<string, unknown>, {
        document: doc,
        content: doc.body,
        window: win,
        expand: vi.fn(),
        destroy: vi.fn(),
      }) as unknown as Contents;
      mockRendition.getContents.mockReturnValue([contents]);

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        { ...defaultAppearance, publisherStyles: true, fontSize: 18 },
        vi.fn(),
        vi.fn(),
      );
      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      await prepare?.(contents);

      const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
      const gcsSpy = vi.spyOn(win, 'getComputedStyle');

      // First measurement after prepareContents populates cache
      expect(contents.textWidth()).toBe(350);
      expect(qsaSpy).toHaveBeenCalledTimes(1);

      qsaSpy.mockClear();
      gcsSpy.mockClear();

      // Updating fontSize only updates internal theme CSS and preserves the clip cache
      session.applyAppearance({ ...defaultAppearance, publisherStyles: true, fontSize: 22 });
      expect(contents.textWidth()).toBe(350);
      expect(qsaSpy).not.toHaveBeenCalled();
      expect(gcsSpy.mock.calls.filter(([el]) => el !== doc.body)).toHaveLength(0);

      // Toggling publisherStyles off invalidates the cache and removes inline overflow-x
      session.applyAppearance({ ...defaultAppearance, publisherStyles: false, fontSize: 22 });
      qsaSpy.mockClear();
      expect(contents.textWidth()).toBe(900);
      expect(qsaSpy).toHaveBeenCalledTimes(1);

      // Toggling publisherStyles back on invalidates and restores clamping
      session.applyAppearance({ ...defaultAppearance, publisherStyles: true, fontSize: 22 });
      qsaSpy.mockClear();
      expect(contents.textWidth()).toBe(350);
      expect(qsaSpy).toHaveBeenCalledTimes(1);

      // Mutating an author stylesheet via CSSOM invalidates via stylesheet meta hash
      qsaSpy.mockClear();
      const authorStyle = doc.getElementById('author-style') as HTMLStyleElement;
      authorStyle.sheet?.insertRule('p { color: red; }', 0);
      expect(contents.textWidth()).toBe(350);
      expect(qsaSpy).toHaveBeenCalledTimes(1);

      // Destroying contents cleans up the cached observer entry
      (contents as unknown as { destroy: () => void }).destroy();
      session.destroy();
    } finally {
      mockRendition.getContents.mockReturnValue([]);
      frame.remove();
    }
  });

  it('falls back to a fresh uncached scan when MutationObserver is unavailable', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    vi.stubGlobal('MutationObserver', undefined);
    try {
      const doc = frame.contentDocument!;
      const win = frame.contentWindow!;
      doc.open();
      doc.write('<!doctype html><html><body><p id="p1">Fallback prose</p></body></html>');
      doc.close();
      vi.spyOn(doc, 'createRange').mockReturnValue({
        selectNodeContents: vi.fn(),
        getBoundingClientRect: () => new DOMRect(0, 0, 420, 40),
      } as unknown as Range);

      const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
      const contents = { document: doc, content: doc.body, window: win };

      expect(measureClampedContentsTextWidth(contents)).toBe(420);
      expect(measureClampedContentsTextWidth(contents)).toBe(420);
      expect(qsaSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      frame.remove();
    }
  });
});

describe('ReaderSession vertical layout and RTL vertical alignment', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;

  afterEach(() => {
    if (originalRangeRect) {
      Range.prototype.getBoundingClientRect = originalRangeRect;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
    testState.sections = [];
  });

  it('keeps layout.delta equal to viewport height, formats vertical columns with layout.height, and aligns CFI and Kavita XPath jumps to exact viewport-height multiples without RTL horizontal drift', async () => {
    const VIEWPORT_WIDTH = 390;
    const VIEWPORT_HEIGHT = 844;

    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      const container =
        this.startContainer.nodeType === Node.ELEMENT_NODE
          ? (this.startContainer as Element)
          : this.startContainer.parentElement;
      return container?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0);
    };

    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>
        body { writing-mode: vertical-rl; }
      </style></head><body>
        <section id="main">
          <p id="p1">第一ページの段落</p>
          <p id="p2">第二ページの段落</p>
          <p id="p3">第三ページの段落</p>
        </section>
      </body></html>`,
      'application/xhtml+xml',
    );
    Object.defineProperty(doc, 'defaultView', { value: window, configurable: true });
    for (const [selector, pageIndex] of [
      ['#p1', 0],
      ['#p2', 1],
      ['#p3', 2],
    ] as const) {
      const element = doc.querySelector(selector)!;
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(120, pageIndex * VIEWPORT_HEIGHT + 36, 40, 600),
      );
    }

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    const contents = new Contents(doc, doc.body, '/6/2[chapter-1]', 0);
    rafSpy.mockRestore();
    const columnsSpy = vi.spyOn(contents, 'columns');

    testState.activeSectionIndex = 0;
    testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

    const layout = new Layout({
      layout: 'reflowable',
      spread: 'none',
      minSpreadWidth: 800,
      evenSpreads: false,
    }) as unknown as Omit<Layout, 'format'> & {
      delta: number;
      width: number;
      height: number;
      divisor: number;
      props: { delta?: number };
      gap: number;
      _flow?: string;
      format: (contents: Contents, section?: unknown, axis?: string) => unknown;
    };
    layout.flow('paginated');

    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollHeight', {
      value: VIEWPORT_HEIGHT * 3,
      configurable: true,
    });
    Object.defineProperty(container, 'scrollWidth', {
      value: VIEWPORT_WIDTH,
      configurable: true,
    });

    const scrollPositions: Array<{ x: number; y: number }> = [];
    const manager = {
      isPaginated: true,
      writingMode: 'vertical-rl',
      layout,
      container,
      settings: {
        axis: 'vertical',
        direction: 'rtl',
        gap: 0,
        offset: 0,
      },
      views: {
        find: vi.fn(() => undefined),
        forEach: vi.fn((cb: (view: unknown) => void) =>
          cb({
            contents,
            displayed: true,
            settings: { axis: 'vertical', flow: 'paginated' },
            expand: vi.fn(),
          }),
        ),
      },
      updateLayout() {
        layout.calculate(VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 32);
      },
      scrollTo: vi.fn((x: number, y: number) => {
        container.scrollLeft = x;
        container.scrollTop = y;
        scrollPositions.push({ x, y });
      }),
      moveTo(offset: { left: number; top: number }) {
        // Replicates unpatched epubjs DefaultViewManager.prototype.moveTo bug:
        const distX =
          Math.floor(offset.left / layout.delta) * layout.delta + layout.delta - VIEWPORT_WIDTH;
        const distY = Math.floor(offset.top / layout.delta) * layout.delta;
        manager.scrollTo(distX, distY);
      },
    };

    const originalMockDisplay = mockRendition.display.getMockImplementation();
    mockBook.packaging = { navPath: '', ncxPath: '', metadata: { direction: 'rtl' } };
    (mockRendition as typeof mockRendition & { manager?: unknown }).manager = manager;

    mockRendition.display.mockImplementation(async (target?: string) => {
      if (!target || target === 'chapter-one.xhtml') {
        testState.activeSectionIndex = 0;
        testState.displayedPage = 1;
        testState.currentCfi = null;
        manager.updateLayout();
        layout.format(contents, undefined, 'vertical');
        manager.scrollTo(0, 0);
        return;
      }
      if (target.startsWith('epubcfi(')) {
        manager.updateLayout();
        const offset = await contents.locationOf(target);
        manager.moveTo(offset);
        testState.displayedPage = Math.floor(container.scrollTop / VIEWPORT_HEIGHT) + 1;
        testState.currentCfi = target;
      }
    });

    try {
      const session = new ReaderSession('vertical-rtl.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      expect(doc.documentElement.getAttribute('style')).toContain('writing-mode: vertical-rl');
      expect((contents as unknown as { writingMode: () => string }).writingMode()).toBe(
        'vertical-rl',
      );
      expect(columnsSpy).toHaveBeenCalledWith(
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
        VIEWPORT_HEIGHT - layout.gap,
        layout.gap,
        'rtl',
      );
      expect(layout.delta).toBe(VIEWPORT_HEIGHT);

      manager.updateLayout();
      expect(layout.delta).toBe(VIEWPORT_HEIGHT);

      scrollPositions.length = 0;
      const p2Range = doc.createRange();
      p2Range.selectNodeContents(doc.getElementById('p2')!);
      const p2Cfi = contents.cfiFromRange(p2Range);
      await expect(session.displayCfi(p2Cfi)).resolves.toBe(true);
      expect(scrollPositions.at(-1)).toEqual({ x: 0, y: VIEWPORT_HEIGHT });

      scrollPositions.length = 0;
      await expect(
        session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[3]'),
      ).resolves.toBe(true);
      expect(scrollPositions.at(-1)).toEqual({ x: 0, y: VIEWPORT_HEIGHT * 2 });
      expect((scrollPositions.at(-1)?.y ?? 0) % VIEWPORT_HEIGHT).toBe(0);

      session.destroy();
    } finally {
      contents.destroy();
      mockBook.packaging = { navPath: '', ncxPath: '' };
      delete (mockRendition as typeof mockRendition & { manager?: unknown }).manager;
      if (originalMockDisplay) mockRendition.display.mockImplementation(originalMockDisplay);
    }
  });
});

describe('ReaderSession styled iframe expansion before CFI positioning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockEpubHarness();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetMockEpubHarness();
  });

  it.each([
    { fontSize: 18, expectedPageIndex: 6, expectedPageCount: 8, expectedScrollLeft: 1800 },
    { fontSize: 34, expectedPageIndex: 15, expectedPageCount: 18, expectedScrollLeft: 4500 },
  ])(
    'expands unloaded chapters after theme injection and async stylesheet sanitization on open at $fontSize px',
    async ({ fontSize, expectedPageIndex, expectedPageCount, expectedScrollLeft }) => {
      const targetCfi = 'epubcfi(/6/2!/4/2/18:0)';
      const cssDeferred = createDeferred<Response>();
      vi.stubGlobal(
        'fetch',
        vi.fn(() => cssDeferred.promise),
      );

      const harness = createSimulatedEpubHarness([
        {
          href: 'chapter-1.xhtml',
          index: 0,
          html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter.css" /></head><body><p>Deep chapter text</p></body></html>',
          pagesAt16: 4,
          pagesAt18: 8,
          pagesAt34: 18,
          cfiTargets: {
            [targetCfi]: { unthemedPage: 4, pageAt18: 7, pageAt34: 16 },
          },
        },
      ]);

      const appearance = parseAppearance(JSON.stringify({ ...defaultAppearance, fontSize }));
      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');

      const openPromise = session.open(
        document.createElement('div'),
        targetCfi,
        null,
        null,
        appearance,
        onLocation,
        vi.fn(),
      );

      await Promise.resolve();
      expect(onLocation).not.toHaveBeenCalled();

      cssDeferred.resolve(
        new Response(':root { --chapter-ready: 1; }', {
          status: 200,
          headers: { 'content-type': 'text/css' },
        }),
      );
      await openPromise;

      const renderedView = harness.activeViews[0];
      expect(renderedView?.contents?.resizeCheck).toHaveBeenCalled();
      expect(renderedView?.pane?.render).toHaveBeenCalled();
      expect(harness.getScrollWidth()).toBe(expectedPageCount * 300);
      expect(harness.getScrollLeft()).toBe(expectedScrollLeft);
      expect(onLocation).toHaveBeenCalledOnce();
      expect(onLocation).toHaveBeenCalledWith(
        expect.objectContaining({
          cfi: targetCfi,
          pageIndex: expectedPageIndex,
          pageCount: expectedPageCount,
        }),
        'restore',
      );

      session.destroy();
    },
  );

  it.each([
    { fontSize: 18, expectedPageIndex: 7, expectedPageCount: 9, expectedScrollLeft: 2100 },
    { fontSize: 34, expectedPageIndex: 16, expectedPageCount: 20, expectedScrollLeft: 4800 },
  ])(
    'expands unloaded target chapters on displayCfi jumps at $fontSize px and emits one navigation relocation',
    async ({ fontSize, expectedPageIndex, expectedPageCount, expectedScrollLeft }) => {
      const jumpCfi = 'epubcfi(/6/4!/4/2/24:0)';
      const stylesheetGate = createDeferred<Response>();
      vi.stubGlobal(
        'fetch',
        vi.fn(() => stylesheetGate.promise),
      );

      const harness = createSimulatedEpubHarness([
        {
          href: 'chapter-1.xhtml',
          index: 0,
          html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
          pagesAt16: 1,
          pagesAt18: 2,
          pagesAt34: 4,
          cfiTargets: {},
        },
        {
          href: 'chapter-2.xhtml',
          index: 1,
          html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Chapter two</p></body></html>',
          pagesAt16: 3,
          pagesAt18: 9,
          pagesAt34: 20,
          cfiTargets: {
            [jumpCfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
          },
        },
      ]);

      const appearance = parseAppearance(JSON.stringify({ ...defaultAppearance, fontSize }));
      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');

      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        appearance,
        onLocation,
        vi.fn(),
      );
      onLocation.mockClear();

      const jumpPromise = session.displayCfi(jumpCfi);
      await Promise.resolve();
      expect(onLocation).not.toHaveBeenCalled();

      stylesheetGate.resolve(
        new Response(':root { --chapter-ready: 1; }', {
          status: 200,
          headers: { 'content-type': 'text/css' },
        }),
      );
      await expect(jumpPromise).resolves.toBe(true);

      expect(harness.getScrollWidth()).toBe(expectedPageCount * 300);
      expect(harness.getScrollLeft()).toBe(expectedScrollLeft);
      expect(onLocation).toHaveBeenCalledOnce();
      expect(onLocation).toHaveBeenCalledWith(
        expect.objectContaining({
          cfi: jumpCfi,
          href: 'chapter-2.xhtml',
          spineIndex: 1,
          pageIndex: expectedPageIndex,
          pageCount: expectedPageCount,
        }),
        'jump',
        { cfi: 'epubcfi(/6/2!/4/2/2:0)', href: 'chapter-1.xhtml' },
      );

      session.destroy();
    },
  );

  it('expands only active rendered views via non-iterable Views.forEach before preserveCfi reflows on appearance changes', async () => {
    const targetCfi = 'epubcfi(/6/2!/4/2/12:0)';
    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Reflowable chapter</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 6,
        pagesAt34: 14,
        cfiTargets: {
          [targetCfi]: { unthemedPage: 3, pageAt18: 5, pageAt34: 12 },
        },
      },
    ]);

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      targetCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    const unrenderedExpand = vi.fn<() => void>();
    const unrenderedResizeCheck = vi.fn<() => void>();
    harness.activeViews.push({
      section: harness.activeViews[0]!.section,
      displayed: false,
      width: () => 0,
      destroy: vi.fn(),
      expand: unrenderedExpand,
      contents: {
        document: document.implementation.createHTMLDocument('unrendered'),
        window: window as unknown as Window,
        sectionIndex: 1,
        cfiFromRange: () => '',
        cfiFromNode: () => '',
        range: () => null,
        resizeCheck: unrenderedResizeCheck,
      },
      pane: { render: vi.fn<() => void>() },
      locationOf: () => ({ left: 0, top: 0 }),
    });

    const activeView = harness.activeViews[0]!;
    activeView.contents!.resizeCheck.mockClear();
    activeView.expand.mockClear();
    activeView.pane!.render.mockClear();
    onLocation.mockClear();

    session.applyAppearance({ ...defaultAppearance, fontSize: 34 });
    await vi.waitFor(() => expect(onLocation).toHaveBeenCalledOnce());

    expect(harness.rendition.views).toHaveBeenCalled();
    expect(activeView.contents!.resizeCheck).toHaveBeenCalled();
    expect(activeView.expand).toHaveBeenCalled();
    expect(activeView.pane!.render).toHaveBeenCalled();
    expect(unrenderedResizeCheck).not.toHaveBeenCalled();
    expect(unrenderedExpand).not.toHaveBeenCalled();
    expect(harness.getScrollWidth()).toBe(14 * 300);
    expect(harness.getScrollLeft()).toBe(11 * 300);
    expect(onLocation).toHaveBeenCalledWith(
      expect.objectContaining({
        cfi: targetCfi,
        pageIndex: 11,
        pageCount: 14,
      }),
      'restore',
    );

    onLocation.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 18 });
    await vi.waitFor(() => expect(onLocation).toHaveBeenCalledOnce());

    expect(harness.getScrollWidth()).toBe(6 * 300);
    expect(harness.getScrollLeft()).toBe(4 * 300);
    expect(onLocation).toHaveBeenCalledWith(
      expect.objectContaining({
        cfi: targetCfi,
        pageIndex: 4,
        pageCount: 6,
      }),
      'restore',
    );

    session.destroy();
  });

  it('retries an in-flight displayCfi at the new viewport size during a resize and suppresses stale onResized restores', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const inFlightJumpCfi = 'epubcfi(/6/4!/4/2/24:0)';
    const chapter2Css = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => chapter2Css.promise),
    );

    const resizeObserver = stubResizeObserver();

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [initialCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 20,
        cfiTargets: {
          [inFlightJumpCfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
        },
      },
    ]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    expect(harness.rendition.location?.start.cfi).toBe(initialCfi);
    onLocation.mockClear();

    const jumpPromise = session.displayCfi(inFlightJumpCfi);
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    const abortedJumpView = harness.activeViews[0]!;
    abortedJumpView.expand.mockClear();

    // Trigger a viewport resize while displayCfi(inFlightJumpCfi) is still awaiting stylesheet sanitization.
    resizeObserver.trigger(420, 900);

    expect(harness.rendition.resize).toHaveBeenCalledExactlyOnceWith(420, 900);
    expect(abortedJumpView.displayed).toBe(false);
    await vi.waitFor(() => {
      expect(harness.activeViews[0]?.section.index).toBe(1);
      expect(harness.activeViews[0]).not.toBe(abortedJumpView);
    });

    // Resolve the stylesheet so the retried chapter-2 view finishes at the new viewport size.
    chapter2Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    await expect(jumpPromise).resolves.toBe(true);

    expect(abortedJumpView.expand).not.toHaveBeenCalled();
    expect(harness.rendition.location?.start.cfi).toBe(inFlightJumpCfi);
    expect(harness.getScrollLeft()).toBe(7 * 300);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: inFlightJumpCfi,
        href: 'chapter-2.xhtml',
        pageIndex: 7,
        pageCount: 9,
      }),
      'jump',
      { cfi: initialCfi, href: 'chapter-1.xhtml' },
    );

    session.destroy();
    expect(harness.rendition.off).toHaveBeenCalledWith('displayed', expect.any(Function));
  });

  it('retries an in-flight display before iframe onload when manager.clear runs during a resize and restores start.cfi if a resized jump fails', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const inFlightJumpCfi = 'epubcfi(/6/4!/4/2/24:0)';

    const resizeObserver = stubResizeObserver();

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [initialCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 20,
        cfiTargets: {
          [inFlightJumpCfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
        },
      },
    ]);

    // First attempt at chapter-2 hangs before onload (view.displayed === false); retry after resize succeeds.
    const baseCreateView = harness.manager.createView;
    let chapter2Attempts = 0;
    let hangPendingInvalidJump = false;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      if (hangPendingInvalidJump || (section.index === 1 && chapter2Attempts === 0)) {
        if (!hangPendingInvalidJump) chapter2Attempts += 1;
        hangPendingInvalidJump = false;
        view.display = () => new Promise(() => {});
      }
      return view;
    });

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    onLocation.mockClear();

    const jumpPromise = session.displayCfi(inFlightJumpCfi);
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    expect(harness.activeViews[0]?.displayed).toBe(false);

    resizeObserver.trigger(420, 900);

    await expect(jumpPromise).resolves.toBe(true);
    expect(harness.rendition.location?.start.cfi).toBe(inFlightJumpCfi);
    expect(harness.getScrollLeft()).toBe(7 * 300);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: inFlightJumpCfi,
        href: 'chapter-2.xhtml',
        pageIndex: 7,
        pageCount: 9,
      }),
      'jump',
      { cfi: initialCfi, href: 'chapter-1.xhtml' },
    );

    // If a subsequent jump is aborted by a resize and then fails on retry (missing CFI), snapshot start.cfi is restored as 'restore'.
    onLocation.mockClear();
    let missingAttempts = 0;
    const baseDisplay = harness.rendition.display;
    harness.rendition.display = vi.fn(async (target?: string) => {
      if (target === 'epubcfi(/6/99!/4/2:0)' && missingAttempts === 0) {
        missingAttempts += 1;
        hangPendingInvalidJump = true;
        harness.manager.clear();
        const pendingView = harness.manager.createView({
          href: 'chapter-1.xhtml',
          index: 0,
          html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
          pagesAt16: 2,
          pagesAt18: 6,
          pagesAt34: 12,
          cfiTargets: {},
        });
        harness.activeViews.push(pendingView);
        await pendingView.display();
        return;
      }
      return baseDisplay(target);
    });

    const failedJump = session.displayCfi('epubcfi(/6/99!/4/2:0)');
    await vi.waitFor(() => expect(missingAttempts).toBe(1));
    resizeObserver.trigger(430, 910);

    await expect(failedJump).resolves.toBe(false);
    expect(harness.rendition.location?.start.cfi).toBe(inFlightJumpCfi);
    expect(harness.getScrollLeft()).toBe(7 * 300);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: inFlightJumpCfi,
        href: 'chapter-2.xhtml',
        pageIndex: 7,
        pageCount: 9,
      }),
      'restore',
    );

    session.destroy();
  });

  it('retries displayXPath and display(href) across viewport resizes while settling superseded display calls cleanly', async () => {
    const xpathPassageCfi = 'epubcfi(/6/4!/4/2/4/1:0)';
    const chapter2CssAttempt1 = createDeferred<Response>();
    const chapter2CssAttempt2 = createDeferred<Response>();
    let cssCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        cssCalls += 1;
        return cssCalls === 1 ? chapter2CssAttempt1.promise : chapter2CssAttempt2.promise;
      }),
    );

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 5,
        pagesAt34: 10,
        cfiTargets: {},
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: `<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Intro</p><p data-cfi="${xpathPassageCfi}">Target XPath passage</p></body></html>`,
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 18,
        cfiTargets: {
          [xpathPassageCfi]: { unthemedPage: 3, pageAt18: 7, pageAt34: 15 },
        },
      },
      {
        href: 'chapter-3.xhtml',
        index: 2,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Percentage fallback chapter</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 4,
        pagesAt34: 8,
        cfiTargets: {},
      },
    ]);

    const baseCreateView = harness.manager.createView;
    let hangChapter3 = false;
    let hangChapter1Once = false;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      if (section.index === 2 && hangChapter3) {
        view.display = () => new Promise(() => {});
      } else if (section.index === 0 && hangChapter1Once) {
        hangChapter1Once = false;
        view.display = () => new Promise(() => {});
      }
      return view;
    });

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 390, 740),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      viewport,
      null,
      '//body/DocFragment[2]/body/p[2]',
      0.9,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    // Resize while displayXPath's initial section.href load is awaiting stylesheet sanitization.
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 780 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    chapter2CssAttempt1.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    chapter2CssAttempt2.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));

    await openPromise;
    expect(harness.rendition.display).not.toHaveBeenCalledWith('chapter-3.xhtml');
    expect(harness.rendition.location?.start.cfi).toBe(xpathPassageCfi);
    expect(harness.getScrollLeft()).toBe(6 * 300);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: xpathPassageCfi,
        href: 'chapter-2.xhtml',
        pageIndex: 6,
        pageCount: 9,
      }),
      'restore',
    );

    // Superseded display(href) settles cleanly without throwing TurnleafViewDisplayAborted, and active display(href) retries across resize.
    onLocation.mockClear();
    hangChapter3 = true;
    hangChapter1Once = true;

    const supersededJump = session.display('chapter-3.xhtml');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(2));
    hangChapter3 = false;

    const replacementJump = session.display('chapter-1.xhtml');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(0));
    await expect(supersededJump).resolves.toBeUndefined();

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 800 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await expect(replacementJump).resolves.toBeUndefined();
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        href: 'chapter-1.xhtml',
        pageIndex: 0,
        pageCount: 5,
      }),
      'jump',
      { cfi: xpathPassageCfi, href: 'chapter-2.xhtml' },
    );

    session.destroy();
  });

  it('retries resize-aborted spine-boundary next and previous turns and restores start.cfi before turning when resize cleared views', async () => {
    const chapter1LastPageCfi = 'epubcfi(/6/2!/4/2/12:0)';
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [chapter1LastPageCfi]: { unthemedPage: 2, pageAt18: 6, pageAt34: 12 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 4,
        pagesAt34: 8,
        cfiTargets: {},
      },
    ]);

    const baseCreateView = harness.manager.createView;
    let hangNextOnce = false;
    let hangPrevOnce = false;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      if (section.index === 1 && hangNextOnce) {
        hangNextOnce = false;
        view.display = () => new Promise(() => {});
      } else if (section.index === 0 && hangPrevOnce) {
        hangPrevOnce = false;
        view.display = () => new Promise(() => {});
      }
      return view;
    });

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 390, 740),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      chapter1LastPageCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    expect(harness.getScrollLeft()).toBe(5 * 300);
    onLocation.mockClear();

    hangNextOnce = true;
    hangPrevOnce = true;

    // 1. Spine-boundary next() aborted by resize retries chapter-2.xhtml on page 1.
    const nextPromise = session.next();
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 780 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await expect(nextPromise).resolves.toBeUndefined();
    expect(harness.getScrollLeft()).toBe(0);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        href: 'chapter-2.xhtml',
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 4,
      }),
      'page',
    );

    // 2. Spine-boundary previous() aborted by resize retries chapter-1.xhtml and scrolls to the final column on displayed before relocated runs.
    onLocation.mockClear();
    const prevPromise = session.previous();
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(0));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 800 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await expect(prevPromise).resolves.toBeUndefined();
    expect(harness.getScrollLeft()).toBe(5 * 300);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        href: 'chapter-1.xhtml',
        spineIndex: 0,
        pageIndex: 5,
        pageCount: 6,
      }),
      'page',
    );

    // 3. If a resize cleared manager.views before a queued previous() runs, ReaderSession restores start.cfi as 'restore' before turning.
    onLocation.mockClear();
    harness.manager.clear();
    await expect(session.previous()).resolves.toBeUndefined();
    expect(onLocation.mock.calls.map(([, origin]) => origin)).toEqual(['restore', 'page']);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        href: 'chapter-1.xhtml',
        spineIndex: 0,
        pageIndex: 4,
        pageCount: 6,
      }),
      'page',
    );

    session.destroy();
  });

  it('exits resize-retry loops immediately without hanging on newer locationGeneration or session.destroy()', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const firstJumpCfi = 'epubcfi(/6/4!/4/2/24:0)';
    const secondJumpCfi = 'epubcfi(/6/6!/4/2/8:0)';

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: { [initialCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 } },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 18,
        cfiTargets: { [firstJumpCfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 16 } },
      },
      {
        href: 'chapter-3.xhtml',
        index: 2,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter three</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 5,
        pagesAt34: 10,
        cfiTargets: { [secondJumpCfi]: { unthemedPage: 2, pageAt18: 4, pageAt34: 8 } },
      },
    ]);

    const baseCreateView = harness.manager.createView;
    let hangSection2 = true;
    let hangSection3 = false;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      if ((section.index === 1 && hangSection2) || (section.index === 2 && hangSection3)) {
        view.display = () => new Promise(() => {});
      }
      return view;
    });

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 390, 740),
    );

    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, vi.fn(), vi.fn());

    // Start firstJumpCfi, trigger a resize so it enters its retry iteration (still hung), then supersede with secondJumpCfi.
    const firstJump = session.displayCfi(firstJumpCfi);
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 780 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));

    const secondJump = session.displayCfi(secondJumpCfi);
    await expect(firstJump).resolves.toBe(false);
    await expect(secondJump).resolves.toBe(true);
    expect(harness.rendition.location?.start.cfi).toBe(secondJumpCfi);

    // Start another jump that enters a hung retry on resize, then call session.destroy() and confirm immediate exit.
    hangSection2 = true;
    hangSection3 = true;
    const destroyedRetryJump = session.displayCfi(firstJumpCfi);
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 390, height: 810 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));

    session.destroy();
    await expect(destroyedRetryJump).resolves.toBe(false);
  });

  it('aborts an in-flight initial open display during a viewport resize and restores the target CFI', async () => {
    const targetCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const cssDeferred = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => cssDeferred.promise),
    );

    const resizeObserver = stubResizeObserver();

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter.css" /></head><body><p>Styled chapter</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [targetCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
        },
      },
    ]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      viewport,
      targetCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    await vi.waitFor(() => expect(harness.activeViews).toHaveLength(1));
    const abortedInitialView = harness.activeViews[0]!;
    abortedInitialView.expand.mockClear();

    resizeObserver.trigger(411, 914);

    expect(harness.rendition.resize).toHaveBeenCalledExactlyOnceWith(411, 914);
    expect(abortedInitialView.displayed).toBe(false);

    cssDeferred.resolve(new Response('body { --chapter-ready: 1; }', { status: 200 }));
    await openPromise;

    expect(abortedInitialView.expand).not.toHaveBeenCalled();
    expect(harness.rendition.location?.start.cfi).toBe(targetCfi);
    expect(harness.getScrollLeft()).toBe(1200);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: targetCfi,
        pageIndex: 4,
        pageCount: 6,
      }),
      'restore',
    );

    session.destroy();
  });

  it('cancels stale restore operations when superseded by user navigation before open finishes', async () => {
    const staleRestoreCfi = 'epubcfi(/6/2!/4/2/18:0)';
    const freshNavCfi = 'epubcfi(/6/4!/4/2/24:0)';
    const chapter1Css = createDeferred<Response>();
    const chapter2Css = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const href = String(input);
        return href.includes('chapter-1.css') ? chapter1Css.promise : chapter2Css.promise;
      }),
    );

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-1.css" /></head><body><p>Stale chapter</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [staleRestoreCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Fresh chapter</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 8,
        pagesAt34: 16,
        cfiTargets: {
          [freshNavCfi]: { unthemedPage: 3, pageAt18: 7, pageAt34: 14 },
        },
      },
    ]);

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      document.createElement('div'),
      'epubcfi(/6/99!/4/2:0)',
      '//body/DocFragment[2]/body/p[1]',
      0.5,
      { ...defaultAppearance, fontSize: 34 },
      onLocation,
      vi.fn(),
    );

    await Promise.resolve();
    const navPromise = session.displayCfi(freshNavCfi);
    await vi.waitFor(() => expect(harness.activeViews).toHaveLength(1));

    chapter2Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    chapter1Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));

    await expect(navPromise).resolves.toBe(true);
    await expect(openPromise).resolves.toBe(false);

    expect(harness.getScrollLeft()).toBe(13 * 300);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: freshNavCfi,
        href: 'chapter-2.xhtml',
        pageIndex: 13,
        pageCount: 16,
      }),
      'jump',
    );

    session.destroy();
  });

  it('releases pending view readiness waits when clearing the initial view aborts EPUB open', async () => {
    const neverSettledFetch = new Promise<Response>(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(() => neverSettledFetch),
    );

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/slow.css" /></head><body><p>Slow chapter</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 5,
        pagesAt34: 10,
        cfiTargets: {},
      },
    ]);

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );

    await vi.waitFor(() => expect(harness.activeViews).toHaveLength(1));
    const pendingView = harness.activeViews[0]!;
    pendingView.expand.mockClear();

    harness.manager.clear();
    await expect(openPromise).rejects.toThrow('EPUB startup display did not complete.');
    expect(pendingView.expand).not.toHaveBeenCalled();
    expect(onLocation).not.toHaveBeenCalled();

    session.destroy();
  });

  it('preserves pre-jump returnTarget across resize-retried displayCfi and clears pending jump/link state on failed retry or resize-aborted link click', async () => {
    const initialCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const shiftedResizedCfi = 'epubcfi(/6/2!/4/2/10:0)';
    const inFlightJumpCfi = 'epubcfi(/6/4!/4/2/24:0)';
    const missingJumpCfi = 'epubcfi(/6/99!/4/2/1:0)';
    const chapter2Css = createDeferred<Response>();
    let fetchChapter2Css = () => chapter2Css.promise;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => fetchChapter2Css()),
    );

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [initialCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
          [shiftedResizedCfi]: { unthemedPage: 2, pageAt18: 4, pageAt34: 9 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 20,
        cfiTargets: {
          [inFlightJumpCfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
        },
      },
    ]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    onLocation.mockClear();

    // 1. Resize-retried displayCfi preserves pre-jump returnTarget when retry succeeds
    const retriedJumpPromise = session.displayCfi(inFlightJumpCfi, 'jump');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 460, height: 900 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    chapter2Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    await expect(retriedJumpPromise).resolves.toBe(true);
    expect(session.wasLastDisplayAborted()).toBe(false);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: inFlightJumpCfi, href: 'chapter-2.xhtml' }),
      'jump',
      { cfi: initialCfi, href: 'chapter-1.xhtml' },
    );

    // Return to initialCfi before testing failed resized jump and aborted link click
    await expect(session.displayCfi(initialCfi, 'return')).resolves.toBe(true);
    onLocation.mockClear();

    // 2. Resized displayCfi that fails on retry clears pending jump state and restores snapshot as 'restore'
    const baseDisplay = harness.rendition.display;
    let hangMissingOnce = true;
    const hungChapter2Css = createDeferred<Response>();
    fetchChapter2Css = () => hungChapter2Css.promise;
    harness.rendition.display = vi.fn(async (target?: string) => {
      if (target === missingJumpCfi && hangMissingOnce) {
        hangMissingOnce = false;
        return baseDisplay('chapter-2.xhtml');
      }
      return baseDisplay(target);
    });

    const failedJumpPromise = session.displayCfi(missingJumpCfi, 'jump');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 440, height: 880 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    await expect(failedJumpPromise).resolves.toBe(false);
    expect(session.wasLastDisplayAborted()).toBe(false);
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);

    // 3. Aborted internal EPUB link click whose post-resize relocation resolves to a shifted CFI
    const originalResize = harness.rendition.resize;
    onLocation.mockClear();
    const clickListener = harness.rendition.on.mock.calls.find(
      ([name]) => name === 'click',
    )?.[1] as ((event: unknown, contents: unknown) => void) | undefined;
    const anchor = document.createElement('a');
    anchor.setAttribute('href', 'chapter-2.xhtml');
    clickListener?.(
      { target: anchor, clientX: 50 },
      { window: { getSelection: () => ({ isCollapsed: true }) } },
    );
    void harness.rendition.display('chapter-2.xhtml');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));

    harness.rendition.resize = vi.fn(() => {
      harness.rendition.location = {
        ...harness.rendition.location!,
        start: {
          ...harness.rendition.location!.start,
          cfi: shiftedResizedCfi,
          href: 'chapter-1.xhtml',
          index: 0,
          percentage: 0,
          displayed: { page: 4, total: 6 },
        },
      };
      originalResize();
    });

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 411, height: 842 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    await vi.waitFor(() => expect(onLocation).toHaveBeenCalledOnce());
    expect(onLocation.mock.calls[0]?.[1]).toBe('restore');
    expect(onLocation.mock.calls[0]).toHaveLength(2);

    hungChapter2Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    session.destroy();
  });

  it('keeps wasLastDisplayAborted false when a newer display supersedes an in-flight previous turn or displayCfi', async () => {
    const chapter1StartCfi = 'epubcfi(/6/2!/4/2/2:0)';
    const chapter1JumpCfi = 'epubcfi(/6/2!/4/2/8:0)';
    const chapter2StartCfi = 'epubcfi(/6/4!/4/2/2:0)';
    let chapter1Css = createDeferred<Response>();
    let chapter2Css = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('chapter-1.css')) return chapter1Css.promise;
        return chapter2Css.promise;
      }),
    );

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-1.css" /></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 4,
        pagesAt34: 8,
        cfiTargets: {
          [chapter1StartCfi]: { unthemedPage: 1, pageAt18: 1, pageAt34: 1 },
          [chapter1JumpCfi]: { unthemedPage: 2, pageAt18: 3, pageAt34: 6 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 4,
        pagesAt34: 8,
        cfiTargets: {
          [chapter2StartCfi]: { unthemedPage: 1, pageAt18: 1, pageAt34: 1 },
        },
      },
    ]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    chapter1Css.resolve(new Response(':root { --c1: 1; }', { status: 200 }));
    const session = new ReaderSession('book.epub');
    await session.open(viewport, chapter1StartCfi, null, null, defaultAppearance, vi.fn(), vi.fn());

    // 1. In-flight previous() rejecting with AbortError after display('chapter-2.xhtml') starts
    let rejectAbortedPrev!: (reason?: unknown) => void;
    const abortedPrevPromise = new Promise<void>((_, reject) => {
      rejectAbortedPrev = reject;
    });
    const basePrev = harness.rendition.prev;
    harness.rendition.prev = vi.fn(() => abortedPrevPromise);
    chapter2Css = createDeferred<Response>();

    const prevPromise = session.previous();
    const prevSettled = prevPromise.catch((error: unknown) => error);
    const jumpAfterPrevPromise = session.display('chapter-2.xhtml', 'jump');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(1));
    rejectAbortedPrev(new DOMException('The operation was aborted.', 'AbortError'));
    await expect(prevSettled).resolves.toBeInstanceOf(DOMException);
    chapter2Css.resolve(new Response(':root { --c2: 1; }', { status: 200 }));
    await expect(jumpAfterPrevPromise).resolves.toBeUndefined();
    expect(session.wasLastDisplayAborted()).toBe(false);
    harness.rendition.prev = basePrev;

    // 2. In-flight displayCfi() superseded by display('chapter-2.xhtml')
    chapter1Css = createDeferred<Response>();
    chapter2Css = createDeferred<Response>();
    harness.manager.clear();
    const staleDisplayCfiPromise = session.displayCfi(chapter1JumpCfi, 'jump');
    await vi.waitFor(() => expect(harness.activeViews[0]?.section.index).toBe(0));
    const supersedingDisplayPromise = session.display('chapter-2.xhtml', 'jump');
    await expect(staleDisplayCfiPromise).resolves.toBe(false);
    chapter1Css.resolve(new Response(':root { --c1: 2; }', { status: 200 }));
    chapter2Css.resolve(new Response(':root { --c2: 2; }', { status: 200 }));
    await expect(supersedingDisplayPromise).resolves.toBeUndefined();
    expect(session.wasLastDisplayAborted()).toBe(false);

    session.destroy();
  });

  it('injects uncached bundled @font-face CSS and awaits document.fonts.load before expanding initial views', async () => {
    const targetCfi = 'epubcfi(/6/2!/4/2/16:0)';
    await warmReaderFontAssets('accessible');
    const fetchStarted = createDeferred<void>();
    const fontDeferred = createDeferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchStarted.resolve();
        await fontDeferred.promise;
        return new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        });
      }),
    );
    expect(getCachedReaderFontCss('accessible')).toBeNull();
    let blobCount = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobCount += 1;
      return `blob:http://localhost/cold-font-${blobCount}`;
    });

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Bundled font chapter</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [targetCfi]: { unthemedPage: 2, pageAt18: 5, pageAt34: 10 },
        },
      },
    ]);

    const baseCreateView = harness.manager.createView;
    let decodeSettled = false;
    let expandSawInjectedFont = false;
    let expandSawDecodedFont = false;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      const baseDisplay = view.display;
      view.display = async () => {
        const result = await baseDisplay();
        view.expand.mockClear();
        expandSawInjectedFont = false;
        expandSawDecodedFont = false;
        if (view.contents) {
          Object.defineProperty(view.contents.document, 'fonts', {
            value: {
              load: vi.fn(async () => {
                await Promise.resolve();
                decodeSettled = true;
                return [];
              }),
            },
            configurable: true,
          });
        }
        return result;
      };
      const baseExpand = view.expand;
      view.expand = vi.fn(() => {
        expandSawInjectedFont = Boolean(
          view.contents?.document.querySelector('style[data-turnleaf-fonts]'),
        );
        expandSawDecodedFont = decodeSettled;
        baseExpand();
      });
      return view;
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      document.createElement('div'),
      targetCfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'accessible' },
      onLocation,
      vi.fn(),
    );

    await fetchStarted.promise;
    expect(harness.activeViews).toHaveLength(1);
    expect(harness.activeViews[0]?.expand).not.toHaveBeenCalled();

    fontDeferred.resolve();
    await openPromise;

    expect(expandSawInjectedFont).toBe(true);
    expect(expandSawDecodedFont).toBe(true);
    expect(harness.getScrollLeft()).toBe(1200);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: targetCfi,
        pageIndex: 4,
        pageCount: 6,
      }),
      'restore',
    );

    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('does not fall back to Chapter 1 when a resize aborts initial open after rendition.location is populated', async () => {
    const savedChapter2Cfi = 'epubcfi(/6/4!/4/2/24:0)';
    const chapter2Css = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => chapter2Css.promise),
    );

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 1,
        pagesAt18: 2,
        pagesAt34: 4,
        cfiTargets: {},
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/chapter-2.css" /></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 20,
        cfiTargets: {
          [savedChapter2Cfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
        },
      },
    ]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 411, 842),
    );

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const openPromise = session.open(
      viewport,
      savedChapter2Cfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'publisher' },
      onLocation,
      vi.fn(),
    );

    await vi.waitFor(() => expect(harness.activeViews).toHaveLength(1));
    harness.rendition.location = {
      start: {
        cfi: savedChapter2Cfi,
        href: 'chapter-2.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 8, total: 9 },
      },
    } as Location;

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 411, height: 914 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    chapter2Css.resolve(new Response(':root { --chapter-ready: 1; }', { status: 200 }));
    await openPromise;
    await vi.waitFor(() => expect(onLocation).toHaveBeenCalledOnce());

    expect(harness.rendition.display).not.toHaveBeenCalledWith();
    expect(harness.rendition.location?.start.cfi).toBe(savedChapter2Cfi);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: savedChapter2Cfi,
        href: 'chapter-2.xhtml',
      }),
      'restore',
    );

    session.destroy();
  });

  it('re-displays the saved CFI when ResizeObserver clears views after display resolves before rendition.location is set', async () => {
    const savedChapter2Cfi = 'epubcfi(/6/4!/4/2/24:0)';
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter one</p></body></html>',
        pagesAt16: 1,
        pagesAt18: 2,
        pagesAt34: 4,
        cfiTargets: {},
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 9,
        pagesAt34: 20,
        cfiTargets: {
          [savedChapter2Cfi]: { unthemedPage: 3, pageAt18: 8, pageAt34: 17 },
        },
      },
    ]);

    const baseDisplay = harness.rendition.display;
    let clearedBeforeRafOnce = false;
    harness.rendition.display = vi.fn(async (target?: string) => {
      await baseDisplay(target);
      if (!clearedBeforeRafOnce) {
        clearedBeforeRafOnce = true;
        // Simulate epub.js where display() resolved before reportLocation()'s RAF set rendition.location,
        // and ResizeObserver cleared active views while activeInitialDisplay was still true.
        harness.rendition.location = undefined;
        resizeCallbacks[0]?.(
          [{ contentRect: { width: 411, height: 914 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      }
    });

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 411, 842));

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      savedChapter2Cfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'publisher' },
      onLocation,
      vi.fn(),
    );

    expect(harness.rendition.display).toHaveBeenNthCalledWith(1, savedChapter2Cfi);
    expect(harness.rendition.display).toHaveBeenNthCalledWith(2, savedChapter2Cfi);
    expect(harness.activeViews).toHaveLength(1);
    expect(harness.rendition.location?.start.cfi).toBe(savedChapter2Cfi);

    session.destroy();
  });

  it('preserves mid-chapter CFI across late font decode when reflow clamps scrollLeft, and discards it on a user turn', async () => {
    const midChapterCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const nextPageCfi = 'epubcfi(/6/2!/4/2/20:0)';
    const chapter2Cfi = 'epubcfi(/6/4!/4/2/1:0)';

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), {
            status: 200,
            headers: { 'content-type': 'font/woff2' },
          }),
      ),
    );
    let blobCount = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobCount += 1;
      return `blob:http://localhost/simulated-late-font-${blobCount}`;
    });

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Mid-chapter reading anchor</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [midChapterCfi]: { unthemedPage: 3, pageAt18: 5, pageAt34: 10 },
          [nextPageCfi]: { unthemedPage: 3, pageAt18: 6, pageAt34: 11 },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Chapter two</p></body></html>',
        pagesAt16: 2,
        pagesAt18: 4,
        pagesAt34: 8,
        cfiTargets: {
          [chapter2Cfi]: { unthemedPage: 1, pageAt18: 1, pageAt34: 1 },
        },
      },
    ]);

    const fontsLoad = vi.fn<() => Promise<unknown>>(() => Promise.resolve([]));
    const baseCreateView = harness.manager.createView;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      const baseDisplay = view.display;
      view.display = async () => {
        const result = await baseDisplay();
        if (view.contents) {
          Object.defineProperty(view.contents.document, 'fonts', {
            value: { load: fontsLoad },
            configurable: true,
          });
        }
        return result;
      };
      return view;
    });

    const viewport = document.createElement('div');
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      midChapterCfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'book', fontSize: 34 },
      onLocation,
      vi.fn(),
    );

    expect(harness.getScrollLeft()).toBe(2700);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: midChapterCfi, pageIndex: 9, pageCount: 12 }),
      'restore',
    );
    onLocation.mockClear();
    harness.rendition.display.mockClear();

    // 1. Late font decode mid-chapter: CSS shrink + scroll clamp shifts visible location before decode settles.
    const lateMidChapterDecode = createDeferred<unknown[]>();
    fontsLoad.mockImplementationOnce(() => lateMidChapterDecode.promise);

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 18 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('18px "OpenDyslexic"');
    });

    // Simulate browser clamping scrollLeft from 2700 -> 1500 when columns shrink to 6 pages (1800px)
    // and emitting an intermediate relocated event for the clamped anchor before font decode resolves.
    const container = viewport.querySelector<HTMLElement>('.epub-container')!;
    container.scrollLeft = 1500;
    const clampedLocation = {
      start: {
        cfi: 'clamped-page-6',
        href: 'chapter-1.xhtml',
        index: 0,
        percentage: 5 / 6,
        displayed: { page: 6, total: 6 },
      },
    } as Location;
    harness.rendition.location = clampedLocation;
    const relocatedListeners = harness.rendition.on.mock.calls
      .filter(([event]) => event === 'relocated')
      .map(([, fn]) => fn);
    for (const listener of relocatedListeners) {
      listener(clampedLocation);
    }
    onLocation.mockClear();

    lateMidChapterDecode.resolve([]);
    await vi.waitFor(() => {
      expect(harness.rendition.display).toHaveBeenCalledExactlyOnceWith(midChapterCfi);
    });
    expect(harness.getScrollLeft()).toBe(1200);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: midChapterCfi, pageIndex: 4, pageCount: 6 }),
      'restore',
    );

    // 2. Late font decode during a user turn: discard pre-turn CFI so navigation is not reverted.
    onLocation.mockClear();
    harness.rendition.display.mockClear();

    const lateTurnDecode = createDeferred<unknown[]>();
    fontsLoad.mockImplementationOnce(() => lateTurnDecode.promise);

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'sans', fontSize: 18 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('18px "Inter Variable"');
    });

    const jumpPromise = session.displayCfi(nextPageCfi);
    await expect(jumpPromise).resolves.toBe(true);
    expect(harness.getScrollLeft()).toBe(1500);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: nextPageCfi, pageIndex: 5, pageCount: 6 }),
      'jump',
      { cfi: midChapterCfi, href: 'chapter-1.xhtml' },
    );

    harness.rendition.display.mockClear();
    onLocation.mockClear();

    lateTurnDecode.resolve([]);
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.rendition.display).not.toHaveBeenCalled();
    expect(harness.getScrollLeft()).toBe(1500);
    expect(onLocation).not.toHaveBeenCalled();

    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('captures pre-reflow mid-chapter CFI across deferred cold-start font decode and discards it if superseded by navigation', async () => {
    const midChapterCfi = 'epubcfi(/6/2!/4/2/16:0)';
    const nextPageCfi = 'epubcfi(/6/2!/4/2/20:0)';

    let fontFetchGate = createDeferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await fontFetchGate.promise;
        return new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        });
      }),
    );
    let blobCount = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobCount += 1;
      return `blob:http://localhost/deferred-cold-font-${blobCount}`;
    });

    const harness = createSimulatedEpubHarness([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Deferred cold-start font chapter</p></body></html>',
        pagesAt16: 3,
        pagesAt18: 6,
        pagesAt34: 12,
        cfiTargets: {
          [midChapterCfi]: { unthemedPage: 3, pageAt18: 5, pageAt34: 10 },
          [nextPageCfi]: { unthemedPage: 3, pageAt18: 6, pageAt34: 11 },
        },
      },
    ]);

    const lateDecode = createDeferred<unknown[]>();
    const baseCreateView = harness.manager.createView;
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      const baseDisplay = view.display;
      view.display = async () => {
        const result = await baseDisplay();
        if (view.contents) {
          Object.defineProperty(view.contents.document, 'fonts', {
            value: { load: vi.fn(() => lateDecode.promise) },
            configurable: true,
          });
        }
        return result;
      };
      return view;
    });

    const viewport = document.createElement('div');
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');

    // Exceed the 150ms initial font budget so prepareContents falls back to finishDeferredDocumentFontLoad.
    await session.open(
      viewport,
      midChapterCfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 18 },
      onLocation,
      vi.fn(),
    );

    expect(harness.getScrollLeft()).toBe(1200);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: midChapterCfi, pageIndex: 4, pageCount: 6 }),
      'restore',
    );
    harness.rendition.display.mockClear();
    onLocation.mockClear();

    // Font CSS arrives after open() positioned mid-chapter; simulate decode reflow shifting live anchor before decode finishes.
    fontFetchGate.resolve();
    await vi.waitFor(() => {
      expect(
        harness.activeViews[0]?.contents?.document.querySelector('style[data-turnleaf-fonts]'),
      ).not.toBeNull();
    });

    const container = viewport.querySelector<HTMLElement>('.epub-container')!;
    container.scrollLeft = 600;
    const drifted = {
      start: {
        cfi: 'clamped-page-3',
        href: 'chapter-1.xhtml',
        index: 0,
        percentage: 2 / 6,
        displayed: { page: 3, total: 6 },
      },
    } as Location;
    harness.rendition.location = drifted;
    for (const [, listener] of harness.rendition.on.mock.calls.filter(
      ([event]) => event === 'relocated',
    )) {
      listener(drifted);
    }
    onLocation.mockClear();

    lateDecode.resolve([]);
    await vi.waitFor(() => {
      expect(harness.rendition.display).toHaveBeenCalledExactlyOnceWith(midChapterCfi);
    });
    expect(harness.getScrollLeft()).toBe(1200);
    session.destroy();

    // Verify a user turn during deferred cold-start font decode discards the pre-turn CFI.
    fontFetchGate = createDeferred<void>();
    const lateDecodeDuringTurn = createDeferred<unknown[]>();
    harness.manager.createView = vi.fn((section) => {
      const view = baseCreateView(section);
      const baseDisplay = view.display;
      view.display = async () => {
        const result = await baseDisplay();
        if (view.contents) {
          Object.defineProperty(view.contents.document, 'fonts', {
            value: { load: vi.fn(() => lateDecodeDuringTurn.promise) },
            configurable: true,
          });
        }
        return result;
      };
      return view;
    });

    const viewport2 = document.createElement('div');
    const onLocation2 = vi.fn();
    const session2 = new ReaderSession('book.epub');
    // Use an uncached preset ('accessible' with fresh URL failure/retry or fresh decode timeout):
    // 'dyslexic' CSS is now cached, so prepareContents hits the 25ms..150ms decode timeout path directly!
    await session2.open(
      viewport2,
      midChapterCfi,
      null,
      null,
      { ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 18 },
      onLocation2,
      vi.fn(),
    );
    onLocation2.mockClear();
    harness.rendition.display.mockClear();

    await expect(session2.displayCfi(nextPageCfi)).resolves.toBe(true);
    expect(onLocation2).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: nextPageCfi, pageIndex: 5, pageCount: 6 }),
      'jump',
      { cfi: midChapterCfi, href: 'chapter-1.xhtml' },
    );
    harness.rendition.display.mockClear();
    onLocation2.mockClear();

    lateDecodeDuringTurn.resolve([]);
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.rendition.display).not.toHaveBeenCalled();
    expect(harness.getScrollLeft()).toBe(1500);
    expect(onLocation2).not.toHaveBeenCalled();

    createObjectUrlSpy.mockRestore();
    session2.destroy();
  });
});

describe('ReaderSession real epub.js delayed vertical display superseding', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetMockEpubHarness();
    if (originalRangeRect) {
      Range.prototype.getBoundingClientRect = originalRangeRect;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
  });

  function installRealEpubDomGeometry(size: { width: number; height: number }): {
    viewport: HTMLDivElement;
    setSize: (width: number, height: number) => void;
    patchDocumentRealm: (doc: Document) => void;
    cleanup: () => void;
  } {
    let currentWidth = size.width;
    let currentHeight = size.height;

    const viewport = document.createElement('div');
    document.body.appendChild(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, currentWidth, currentHeight),
    );

    const resolveContainerLength = (el: HTMLElement, axis: 'width' | 'height'): number => {
      const raw = axis === 'width' ? el.style.width : el.style.height;
      const inline = Number.parseFloat(raw);
      if (Number.isFinite(inline) && inline > 0 && !raw.endsWith('%')) {
        return inline;
      }
      return axis === 'width' ? currentWidth : currentHeight;
    };

    const elementPageRect = (el: Element): DOMRect | null => {
      const target = el.hasAttribute('data-page') ? el : el.closest('[data-page]');
      const pageAttr = target?.getAttribute('data-page') ?? null;
      if (pageAttr === null) return null;
      const pageIdx = Number.parseInt(pageAttr, 10);
      const isVertical = el.ownerDocument.documentElement.style.writingMode.startsWith('vertical');
      if (isVertical) {
        return new DOMRect(20, pageIdx * currentHeight + 24, currentWidth - 40, 120);
      }
      const frameContainer =
        el.ownerDocument.defaultView?.frameElement?.parentElement?.parentElement;
      const isRtlHorizontal =
        el.ownerDocument.documentElement.style.direction === 'rtl' ||
        el.ownerDocument.body?.style.direction === 'rtl' ||
        el.ownerDocument.documentElement.dir === 'rtl' ||
        frameContainer?.dir === 'rtl' ||
        frameContainer?.style.direction === 'rtl';
      const horizontalPageIdx = isRtlHorizontal ? 2 - pageIdx : pageIdx;
      return new DOMRect(horizontalPageIdx * currentWidth + 24, 20, 120, 40);
    };

    const patchDocumentRealm = (doc: Document): void => {
      const win = doc.defaultView as
        | (Window & {
            Element?: typeof Element;
            Range?: typeof Range;
            scrollTo?: typeof window.scrollTo;
            requestAnimationFrame?: typeof window.requestAnimationFrame;
          })
        | null;
      if (!win) return;
      win.scrollTo = () => {};
      win.requestAnimationFrame = (cb: FrameRequestCallback) => {
        queueMicrotask(() => {
          if (doc.defaultView) cb(0);
        });
        return 0;
      };
      if (win.Element) {
        const baseRect = win.Element.prototype.getBoundingClientRect;
        win.Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
          return elementPageRect(this) ?? baseRect.call(this);
        };
      }
      if (win.Range) {
        const computeRangeRect = function (this: Range): DOMRect {
          const container =
            this.startContainer.nodeType === 1
              ? (this.startContainer as Element)
              : this.startContainer.parentElement;
          return (
            (container ? elementPageRect(container) : null) ??
            container?.getBoundingClientRect() ??
            new DOMRect(0, 0, 10, 10)
          );
        };
        win.Range.prototype.getBoundingClientRect = computeRangeRect;
        win.Range.prototype.getClientRects = function (this: Range): DOMRectList {
          return [computeRangeRect.call(this)] as unknown as DOMRectList;
        };
      }
    };

    const clientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container') || this === viewport) {
          return resolveContainerLength(this, 'width');
        }
        return Number.parseFloat(this.style.width) || 0;
      });
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container') || this === viewport) {
          return resolveContainerLength(this, 'height');
        }
        return Number.parseFloat(this.style.height) || 0;
      });
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container') || this === viewport) {
          return resolveContainerLength(this, 'width');
        }
        return Number.parseFloat(this.style.width) || 0;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container') || this === viewport) {
          return resolveContainerLength(this, 'height');
        }
        return Number.parseFloat(this.style.height) || 0;
      });
    const scrollWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container')) {
          const viewEl = this.querySelector<HTMLElement>('.epub-view');
          const viewWidth = viewEl ? Number.parseFloat(viewEl.style.width) || 0 : 0;
          return Math.max(resolveContainerLength(this, 'width'), viewWidth);
        }
        const doc = this.ownerDocument;
        if (doc !== document) {
          return doc.documentElement.style.writingMode.startsWith('vertical')
            ? currentWidth
            : currentWidth * 3;
        }
        return 0;
      });
    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('epub-container')) {
          const viewEl = this.querySelector<HTMLElement>('.epub-view');
          const viewHeight = viewEl ? Number.parseFloat(viewEl.style.height) || 0 : 0;
          return Math.max(resolveContainerLength(this, 'height'), viewHeight);
        }
        const doc = this.ownerDocument;
        if (doc !== document) {
          return doc.documentElement.style.writingMode.startsWith('vertical')
            ? currentHeight * 3
            : currentHeight;
        }
        return 0;
      });

    const originalElemRect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this === viewport) {
        return new DOMRect(0, 0, currentWidth, currentHeight);
      }
      if (this instanceof HTMLElement && this.classList.contains('epub-container')) {
        return new DOMRect(
          0,
          0,
          resolveContainerLength(this, 'width'),
          resolveContainerLength(this, 'height'),
        );
      }
      if (this instanceof HTMLElement && this.classList.contains('epub-view')) {
        const container = this.parentElement;
        const scrollLeft = container?.scrollLeft ?? 0;
        const scrollTop = container?.scrollTop ?? 0;
        const w = Number.parseFloat(this.style.width) || currentWidth;
        const h = Number.parseFloat(this.style.height) || currentHeight;
        const containerWidth = container
          ? resolveContainerLength(container, 'width')
          : currentWidth;
        const isRtlContainer = container?.dir === 'rtl' || container?.style.direction === 'rtl';
        const left = isRtlContainer ? containerWidth - w - scrollLeft : -scrollLeft;
        return new DOMRect(left, -scrollTop, w, h);
      }
      const pageRect = elementPageRect(this);
      if (pageRect) return pageRect;
      return originalElemRect.call(this);
    });

    const scrollToStub = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    const rangeRectFor = (range: Range): DOMRect => {
      const container =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      return container?.getBoundingClientRect() ?? new DOMRect(0, 0, 10, 10);
    };

    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      return rangeRectFor(this);
    };

    const originalCreateRange = Document.prototype.createRange;
    const createRangeSpy = vi.spyOn(Document.prototype, 'createRange').mockImplementation(function (
      this: Document,
    ) {
      const range = originalCreateRange.call(this);
      if (typeof range.getBoundingClientRect !== 'function') {
        Object.defineProperty(range, 'getBoundingClientRect', {
          value: () => rangeRectFor(range),
          configurable: true,
        });
      }
      if (typeof range.getClientRects !== 'function') {
        Object.defineProperty(range, 'getClientRects', {
          value: () => [rangeRectFor(range)] as unknown as DOMRectList,
          configurable: true,
        });
      }
      return range;
    });

    const originalColumns = Contents.prototype.columns;
    vi.spyOn(Contents.prototype, 'columns').mockImplementation(function (
      this: Contents,
      ...args: Parameters<typeof originalColumns>
    ) {
      if (this.window) this.window.scrollTo = () => {};
      return originalColumns.apply(this, args);
    });
    vi.spyOn(Contents.prototype, 'textWidth').mockImplementation(function (this: Contents) {
      return this.document.documentElement.style.writingMode.startsWith('vertical')
        ? currentWidth
        : currentWidth * 3;
    });
    vi.spyOn(Contents.prototype, 'textHeight').mockImplementation(function (this: Contents) {
      return this.document.documentElement.style.writingMode.startsWith('vertical')
        ? currentHeight * 3
        : currentHeight;
    });

    return {
      viewport,
      setSize: (width: number, height: number) => {
        currentWidth = width;
        currentHeight = height;
      },
      patchDocumentRealm,
      cleanup: () => {
        viewport.remove();
        scrollToStub.mockRestore();
        createRangeSpy.mockRestore();
        clientWidthSpy.mockRestore();
        clientHeightSpy.mockRestore();
        offsetWidthSpy.mockRestore();
        offsetHeightSpy.mockRestore();
        scrollWidthSpy.mockRestore();
        scrollHeightSpy.mockRestore();
      },
    };
  }

  function createRealMixedAxisBook(options?: {
    patchDocumentRealm?: (doc: Document) => void;
    onRenderTo?: (rendition: Rendition) => void;
  }): Book {
    const files: Record<string, { type: DOMParserSupportedType; body: string }> = {
      'http://localhost/book/content.opf': {
        type: 'text/xml',
        body: `<?xml version="1.0" encoding="utf-8"?>
          <package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:identifier id="bookid">urn:uuid:12345</dc:identifier>
              <dc:title>Mixed Axis Test</dc:title>
              <dc:language>ja</dc:language>
            </metadata>
            <manifest>
              <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />
              <item id="ch-vertical" href="vertical.xhtml" media-type="application/xhtml+xml" />
              <item id="ch-horizontal" href="horizontal.xhtml" media-type="application/xhtml+xml" />
              <item id="ch-vertical-css" href="vertical-linked.xhtml" media-type="application/xhtml+xml" />
            </manifest>
            <spine page-progression-direction="rtl">
              <itemref idref="ch-vertical" />
              <itemref idref="ch-horizontal" />
              <itemref idref="ch-vertical-css" />
            </spine>
          </package>`,
      },
      'http://localhost/book/nav.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
          <body><nav epub:type="toc"><ol>
            <li><a href="vertical.xhtml">Vertical</a></li>
            <li><a href="horizontal.xhtml">Horizontal</a></li>
            <li><a href="vertical-linked.xhtml">Vertical Linked</a></li>
          </ol></nav></body></html>`,
      },
      'http://localhost/book/vertical.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { writing-mode: vertical-rl; }</style></head>
          <body>
            <section id="sec">
              <p id="v1" data-page="0">第一ページ</p>
              <p id="v2" data-page="1">第二ページ</p>
              <p id="v3" data-page="2">第三ページ</p>
            </section>
          </body></html>`,
      },
      'http://localhost/book/horizontal.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { writing-mode: horizontal-tb; }</style></head>
          <body>
            <section id="sec">
              <p id="h1" data-page="0">Horizontal page one</p>
              <p id="h2" data-page="1">Horizontal page two</p>
              <p id="h3" data-page="2">Horizontal page three</p>
            </section>
          </body></html>`,
      },
      'http://localhost/book/vertical-linked.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head>
            <base href="http://localhost/book/" />
            <link rel="stylesheet" href="styles/vertical.css" />
          </head>
          <body>
            <section id="sec">
              <p id="vl1" data-page="0">遅延縦書き一</p>
              <p id="vl2" data-page="1">遅延縦書き二</p>
            </section>
          </body></html>`,
      },
    };

    const book = new Book('http://localhost/book/content.opf', {
      requestMethod: async (url: string) => {
        const entry = files[url];
        if (!entry) throw new Error(`Unexpected EPUB request: ${url}`);
        return new DOMParser().parseFromString(entry.body, entry.type);
      },
    } as Record<string, unknown>);

    const originalRenderTo = book.renderTo.bind(book);
    book.renderTo = ((element: Element | string, renderOptions?: Record<string, unknown>) => {
      const mergedOptions = { ...renderOptions, method: 'write' } as Parameters<
        typeof originalRenderTo
      >[1];
      const rendition =
        typeof element === 'string'
          ? originalRenderTo(element, mergedOptions)
          : originalRenderTo(element, mergedOptions);
      if (options?.patchDocumentRealm) {
        rendition.hooks.render.register((view: { document?: Document }) => {
          if (view?.document) options.patchDocumentRealm!(view.document);
        });
        rendition.hooks.content.register((contents: Contents) => {
          if (contents?.document) options.patchDocumentRealm!(contents.document);
        });
      }
      const rq = (rendition as unknown as { q?: { tick?: unknown } }).q;
      if (rq) {
        rq.tick = (cb: FrameRequestCallback) => {
          queueMicrotask(() => cb(0));
          return 0;
        };
      }
      options?.onRenderTo?.(rendition);
      return rendition;
    }) as typeof book.renderTo;

    createBookMock.mockImplementation(() => book);
    return book;
  }

  it('does not scroll to a stale vertical view when a delayed vertical display is superseded by resize in real epub.js', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 0;
    });

    const verticalStylesheetGate = createDeferred<string>();
    const stylesheetFetch = vi.fn(async () => {
      const cssText = await verticalStylesheetGate.promise;
      return new Response(cssText, {
        status: 200,
        headers: { 'content-type': 'text/css' },
      });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('.woff2')) {
          return new Response(new Uint8Array([0]), {
            status: 200,
            headers: { 'content-type': 'font/woff2' },
          });
        }
        return stylesheetFetch();
      }),
    );

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const dom = installRealEpubDomGeometry({ width: 320, height: 600 });
    let capturedRendition: Rendition | null = null;
    let delayNextVerticalSectionDisplay: Deferred<void> | null = null;

    createRealMixedAxisBook({
      patchDocumentRealm: dom.patchDocumentRealm,
      onRenderTo: (rendition) => {
        capturedRendition = rendition;
        void rendition.started.then(() => {
          const manager = (
            rendition as unknown as {
              manager: {
                display: (section: { href?: string }, target?: string | number) => Promise<unknown>;
              };
            }
          ).manager;
          const rawDisplay = manager.display.bind(manager);
          manager.display = async (section, target) => {
            const pendingGate = delayNextVerticalSectionDisplay;
            if (pendingGate && section?.href === 'vertical.xhtml' && target === 'vertical.xhtml') {
              delayNextVerticalSectionDisplay = null;
              const result = rawDisplay(section, target);
              await pendingGate.promise;
              return result;
            }
            return rawDisplay(section, target);
          };
        });
      },
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('http://localhost/book/content.opf');
    try {
      await session.open(dom.viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      await vi.waitFor(() => expect(onLocation).toHaveBeenCalled());

      await expect(
        session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[2]'),
      ).resolves.toBe(true);

      const manager = (
        capturedRendition as unknown as {
          manager: {
            container: HTMLElement;
            layout: { delta: number; height: number };
            settings: { axis: string };
            views: { first: () => unknown };
            scrollTo: (x: number, y: number, silent?: boolean) => void;
          };
        }
      ).manager;
      await vi.waitFor(() => expect(manager.container.scrollTop).toBe(600));
      const staleViewBeforeResize = manager.views.first();
      expect(staleViewBeforeResize).toBeTruthy();

      // 1. Direct rendition display superseded by onResized restoring p[2] at 400x720 must not scroll the stale view.
      const sectionDisplayGate = createDeferred<void>();
      delayNextVerticalSectionDisplay = sectionDisplayGate;
      const delayedRenditionDisplay = capturedRendition!
        .display('vertical.xhtml')
        .catch(() => undefined);
      await vi.waitFor(() => expect(delayNextVerticalSectionDisplay).toBeNull());

      dom.setSize(400, 720);
      resizeCallbacks[0]?.(
        [{ contentRect: { width: 400, height: 720 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );

      await vi.waitFor(() => {
        expect(manager.layout.delta).toBe(720);
        expect(manager.container.scrollTop).toBe(720);
        expect(manager.views.first()).not.toBe(staleViewBeforeResize);
      });

      const scrollToSpy = vi.spyOn(manager, 'scrollTo');
      sectionDisplayGate.resolve();
      await delayedRenditionDisplay;
      await Promise.resolve();
      await Promise.resolve();

      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(manager.settings.axis).toBe('vertical');
      expect(manager.container.scrollTop).toBe(720);
      expect(manager.container.scrollLeft).toBe(0);

      // 2. Session-owned same-section vertical display interrupted by resize suppresses stale onResized restore and retries cleanly at 380x700.
      const staleViewAt720 = manager.views.first();
      const sessionDisplayGate = createDeferred<void>();
      delayNextVerticalSectionDisplay = sessionDisplayGate;
      const delayedSessionDisplay = session.display('vertical.xhtml');
      await vi.waitFor(() => expect(delayNextVerticalSectionDisplay).toBeNull());

      dom.setSize(380, 700);
      resizeCallbacks[0]?.(
        [{ contentRect: { width: 380, height: 700 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(manager.layout.delta).toBe(700);
      expect(manager.views.first()).toBeUndefined();

      sessionDisplayGate.resolve();
      await delayedSessionDisplay;
      await vi.waitFor(() => {
        expect(manager.views.first()).toBeTruthy();
        expect(manager.views.first()).not.toBe(staleViewAt720);
        expect(manager.settings.axis).toBe('vertical');
        expect(manager.layout.delta).toBe(700);
        expect(manager.container.scrollTop).toBe(0);
        expect(manager.container.scrollLeft).toBe(0);
      });

      // 3. Unloaded vertical chapter display (stylesheet fetch pending) interrupted by resize aborts the cleared view and retries cleanly at 360x680.
      onLocation.mockClear();
      const delayedUnloadedVertical = session.display('vertical-linked.xhtml');
      await vi.waitFor(() => expect(stylesheetFetch).toHaveBeenCalledTimes(1));

      dom.setSize(360, 680);
      resizeCallbacks[0]?.(
        [{ contentRect: { width: 360, height: 680 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );

      verticalStylesheetGate.resolve('body { writing-mode: vertical-rl; }');
      await delayedUnloadedVertical;
      expect(stylesheetFetch).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(manager.settings.axis).toBe('vertical');
        expect(manager.layout.delta).toBe(680);
        expect(manager.container.scrollTop).toBe(0);
        expect(manager.container.scrollLeft).toBe(0);
      });
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({
          href: 'vertical-linked.xhtml',
          axis: 'vertical',
          direction: 'rtl',
          pageIndex: 0,
        }),
        'jump',
        expect.objectContaining({
          href: 'vertical.xhtml',
        }),
      );
    } finally {
      session.destroy();
      dom.cleanup();
    }
  });

  it('does not scroll or restore vertical axis when a delayed vertical display is superseded by horizontal chapter navigation in real epub.js', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 0;
    });

    const verticalStylesheetGate = createDeferred<Response>();
    const stylesheetFetch = vi.fn(() => verticalStylesheetGate.promise);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('.woff2')) {
          return new Response(new Uint8Array([0]), {
            status: 200,
            headers: { 'content-type': 'font/woff2' },
          });
        }
        return stylesheetFetch();
      }),
    );

    const dom = installRealEpubDomGeometry({ width: 320, height: 600 });
    let capturedRendition: Rendition | null = null;
    let delayNextVerticalSectionDisplay: Deferred<void> | null = null;

    createRealMixedAxisBook({
      patchDocumentRealm: dom.patchDocumentRealm,
      onRenderTo: (rendition) => {
        capturedRendition = rendition;
        void rendition.started.then(() => {
          const manager = (
            rendition as unknown as {
              manager: {
                display: (section: { href?: string }, target?: string | number) => Promise<unknown>;
              };
            }
          ).manager;
          const rawDisplay = manager.display.bind(manager);
          manager.display = async (section, target) => {
            const pendingGate = delayNextVerticalSectionDisplay;
            if (pendingGate && section?.href === 'vertical.xhtml' && target === 'vertical.xhtml') {
              delayNextVerticalSectionDisplay = null;
              const result = rawDisplay(section, target);
              await pendingGate.promise;
              return result;
            }
            return rawDisplay(section, target);
          };
        });
      },
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('http://localhost/book/content.opf');
    try {
      await session.open(dom.viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      await vi.waitFor(() => expect(onLocation).toHaveBeenCalled());

      const manager = (
        capturedRendition as unknown as {
          manager: {
            container: HTMLElement;
            layout: { delta: number; width: number; height: number };
            settings: { axis: string };
            scrollTo: (x: number, y: number, silent?: boolean) => void;
          };
        }
      ).manager;
      expect(manager.settings.axis).toBe('vertical');

      // 1. Delayed same-section vertical display (with captured existingView) superseded by horizontal chapter navigation.
      const sectionDisplayGate = createDeferred<void>();
      delayNextVerticalSectionDisplay = sectionDisplayGate;
      const delayedVertical = session.display('vertical.xhtml');
      await vi.waitFor(() => expect(delayNextVerticalSectionDisplay).toBeNull());

      const horizontalJump = session.displayServerLocation(
        '//body/DocFragment[2]/body/section[1]/p[2]',
      );
      await expect(horizontalJump).resolves.toBe(true);
      await vi.waitFor(() => {
        expect(manager.settings.axis).toBe('horizontal');
        expect(manager.layout.delta).toBe(320);
      });
      const horizontalScrollLeft = manager.container.scrollLeft;
      expect(horizontalScrollLeft).not.toBe(0);
      expect(manager.container.scrollTop).toBe(0);

      const scrollToSpy = vi.spyOn(manager, 'scrollTo');
      sectionDisplayGate.resolve();
      await delayedVertical;
      await Promise.resolve();
      await Promise.resolve();

      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(manager.settings.axis).toBe('horizontal');
      expect(manager.layout.delta).toBe(320);
      expect(manager.container.scrollLeft).toBe(horizontalScrollLeft);
      expect(manager.container.scrollTop).toBe(0);

      // 2. Delayed unloaded vertical chapter (stylesheet fetch in flight) superseded by horizontal chapter navigation.
      onLocation.mockClear();
      const delayedUnloadedVertical = session.display('vertical-linked.xhtml').catch(() => {});
      await vi.waitFor(() => expect(stylesheetFetch).toHaveBeenCalled());

      await expect(
        session.displayServerLocation('//body/DocFragment[2]/body/section[1]/p[2]'),
      ).resolves.toBe(true);
      await vi.waitFor(() => expect(manager.settings.axis).toBe('horizontal'));
      const settledHorizontalScrollLeft = manager.container.scrollLeft;

      scrollToSpy.mockClear();
      verticalStylesheetGate.resolve(
        new Response('body { writing-mode: vertical-rl; }', {
          status: 200,
          headers: { 'content-type': 'text/css' },
        }),
      );
      await delayedUnloadedVertical;
      await Promise.resolve();
      await Promise.resolve();

      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(manager.settings.axis).toBe('horizontal');
      expect(manager.layout.delta).toBe(320);
      expect(manager.container.scrollLeft).toBe(settledHorizontalScrollLeft);
      expect(manager.container.scrollTop).toBe(0);
      expect(session.getAxis()).toBe('horizontal');
      expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          href: 'horizontal.xhtml',
          axis: 'horizontal',
          direction: 'rtl',
        }),
      );
    } finally {
      session.destroy();
      dom.cleanup();
    }
  });

  it('lands intra-chapter percentage and page jumps cleanly on vertical-rl and horizontal RTL chapters in real epub.js and keeps spine RTL over <html dir="ltr">', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 0;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(new Uint8Array([0]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        });
      }),
    );

    const dom = installRealEpubDomGeometry({ width: 320, height: 600 });
    let capturedRendition: Rendition | null = null;
    createRealMixedAxisBook({
      patchDocumentRealm: dom.patchDocumentRealm,
      onRenderTo: (rendition) => {
        capturedRendition = rendition;
      },
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('http://localhost/book/content.opf');
    try {
      await session.open(dom.viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      await vi.waitFor(() => expect(onLocation).toHaveBeenCalled());

      const manager = (
        capturedRendition as unknown as {
          manager: {
            container: HTMLElement;
            layout: { delta: number; width: number; height: number };
            settings: { axis: string; direction: string };
            views: { first: () => { contents?: Contents } | undefined };
          };
        }
      ).manager;
      expect(manager.settings.axis).toBe('vertical');
      expect(manager.settings.direction).toBe('rtl');

      // Vertical Japanese chapters often declare inline <html dir="ltr"> alongside OPF <spine page-progression-direction="rtl">.
      const verticalDoc = manager.views.first()?.contents?.document;
      expect(verticalDoc?.documentElement.getAttribute('lang')).toBe('ja');
      verticalDoc?.documentElement.setAttribute('dir', 'ltr');
      expect(session.readingDirection(manager.views.first()?.contents)).toBe('rtl');

      // 3 spine chapters: [0..1/3) is vertical.xhtml (3 vertical pages of 600px).
      // (0 + 2/3) / 3 = 2/9 -> vertical.xhtml targetPageIndex 2 (page 3 of 3, scrollTop = 1200).
      onLocation.mockClear();
      await expect(session.jumpToPercentage(2 / 9)).resolves.toBe(true);
      expect(manager.container.scrollTop).toBe(1200);
      expect(manager.container.scrollLeft).toBe(0);
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'vertical.xhtml',
        axis: 'vertical',
        direction: 'rtl',
        pageIndex: 2,
        pageCount: 3,
      });

      // Jump back to page 2 of vertical.xhtml (pageIndex 1, scrollTop = 600).
      onLocation.mockClear();
      await expect(session.jumpToPage(2)).resolves.toBe(true);
      expect(manager.container.scrollTop).toBe(600);
      expect(manager.container.scrollLeft).toBe(0);
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'vertical.xhtml',
        axis: 'vertical',
        direction: 'rtl',
        pageIndex: 1,
        pageCount: 3,
      });

      // [1/3..2/3) is horizontal.xhtml (3 horizontal RTL pages of 320px).
      // (1 + 2/3) / 3 = 5/9 -> horizontal.xhtml targetPageIndex 2 (page 3 of 3, scrollLeft = -640).
      onLocation.mockClear();
      await expect(session.jumpToPercentage(5 / 9)).resolves.toBe(true);
      expect(manager.settings.axis).toBe('horizontal');
      expect(manager.container.scrollTop).toBe(0);
      expect(manager.container.scrollLeft).toBe(-640);
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'horizontal.xhtml',
        axis: 'horizontal',
        direction: 'rtl',
        pageIndex: 2,
        pageCount: 3,
      });

      // Jump to page 1 of horizontal.xhtml (pageIndex 0, rightmost column -> scrollLeft = 0).
      onLocation.mockClear();
      await expect(session.jumpToPage(1)).resolves.toBe(true);
      expect(manager.container.scrollLeft).toBe(0);
      expect(manager.container.scrollTop).toBe(0);
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'horizontal.xhtml',
        axis: 'horizontal',
        direction: 'rtl',
        pageIndex: 0,
        pageCount: 3,
      });
    } finally {
      session.destroy();
      dom.cleanup();
    }
  });

  it('infers rtl from vertical-rl without OPF page-progression-direction, preserves ltr for vertical-lr and <html dir="ltr">, and unlocks full 768px tablet stage width', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 0;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(new Uint8Array([0]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        });
      }),
    );

    expect(resolveReaderPaginationLayout(768, 1024, defaultAppearance, 'horizontal')).toMatchObject(
      {
        columns: 1,
        spread: 'auto',
        stageWidth: 588,
        stageHeight: 1024,
      },
    );
    expect(
      resolveReaderPaginationLayout(
        1280,
        900,
        { ...defaultAppearance, columns: 'single' },
        'horizontal',
      ),
    ).toMatchObject({
      columns: 1,
      spread: 'none',
      stageWidth: 588,
      stageHeight: 900,
    });
    expect(
      resolveReaderPaginationLayout(
        768,
        1024,
        { ...defaultAppearance, columns: 'two' },
        'horizontal',
      ),
    ).toMatchObject({
      columns: 2,
      spread: 'auto',
      minSpreadWidth: 636,
      stageWidth: 768,
      stageHeight: 1024,
    });
    expect(
      resolveReaderPaginationLayout(
        599,
        900,
        { ...defaultAppearance, fontSize: 14, margin: 8, columns: 'two' },
        'horizontal',
      ),
    ).toMatchObject({
      columns: 1,
      spread: 'auto',
      minSpreadWidth: 600,
      stageWidth: 436,
      stageHeight: 900,
    });
    expect(
      resolveReaderPaginationLayout(
        915,
        412,
        { ...defaultAppearance, fontSize: 34, margin: 24, columns: 'two' },
        'horizontal',
      ),
    ).toMatchObject({
      columns: 1,
      spread: 'auto',
      minSpreadWidth: 1116,
      stageWidth: 915,
      stageHeight: 412,
    });
    expect(
      resolveReaderPaginationLayout(
        1280,
        900,
        { ...defaultAppearance, columns: 'two' },
        'vertical',
      ),
    ).toMatchObject({
      columns: 1,
      spread: 'none',
      stageWidth: 1280,
      stageHeight: 900,
    });
    expect(resolveReaderPaginationLayout(768, 1024, defaultAppearance, 'vertical')).toMatchObject({
      columns: 1,
      spread: 'none',
      stageWidth: 768,
      stageHeight: 1024,
    });
    expect(
      resolveReaderPaginationLayout(768, 1024, defaultAppearance, 'vertical').minSpreadWidth,
    ).toBeGreaterThan(768);
    expect(resolveReaderPaginationLayout(1280, 900, defaultAppearance, 'vertical')).toMatchObject({
      columns: 1,
      stageWidth: 1280,
      stageHeight: 900,
    });
    expect(
      resolveReaderPaginationLayout(1280, 900, defaultAppearance, 'vertical').minSpreadWidth,
    ).toBeGreaterThan(1280);

    expect(resolveReaderSwipeAction(8, -64, 120, 'rtl', 'vertical')).toBe('next');
    expect(resolveReaderSwipeAction(-6, 64, 120, 'rtl', 'vertical')).toBe('previous');
    expect(resolveReaderSwipeAction(-60, -55, 120, 'rtl', 'vertical')).toBeNull();
    expect(resolveReaderSwipeAction(0, -10, 120, 'rtl', 'vertical')).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('previous');

    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(768);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1024);
    const dom = installRealEpubDomGeometry({ width: 768, height: 1024 });
    let capturedRendition: Rendition | null = null;

    const files: Record<string, { type: DOMParserSupportedType; body: string }> = {
      'http://localhost/book-no-ppd/content.opf': {
        type: 'text/xml',
        body: `<?xml version="1.0" encoding="utf-8"?>
          <package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:identifier id="bookid">urn:uuid:vertical-no-ppd</dc:identifier>
              <dc:title>Vertical Without OPF PPD</dc:title>
              <dc:language>ja</dc:language>
            </metadata>
            <manifest>
              <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />
              <item id="ch-vrl" href="vrl.xhtml" media-type="application/xhtml+xml" />
              <item id="ch-vlr" href="vlr.xhtml" media-type="application/xhtml+xml" />
              <item id="ch-dir-ltr" href="vrl-dir-ltr.xhtml" media-type="application/xhtml+xml" />
              <item id="ch-horiz" href="horiz.xhtml" media-type="application/xhtml+xml" />
            </manifest>
            <spine>
              <itemref idref="ch-vrl" />
              <itemref idref="ch-vlr" />
              <itemref idref="ch-dir-ltr" />
              <itemref idref="ch-horiz" />
            </spine>
          </package>`,
      },
      'http://localhost/book-no-ppd/nav.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
          <body><nav epub:type="toc"><ol>
            <li><a href="vrl.xhtml">Vertical RL</a></li>
            <li><a href="vlr.xhtml">Vertical LR</a></li>
            <li><a href="vrl-dir-ltr.xhtml">Vertical RL Explicit LTR</a></li>
            <li><a href="horiz.xhtml">Horizontal</a></li>
          </ol></nav></body></html>`,
      },
      'http://localhost/book-no-ppd/vrl.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { writing-mode: vertical-rl; }</style></head>
          <body>
            <section id="sec">
              <p id="p1" data-page="0">縦書き一ページ</p>
              <p id="p2" data-page="1">縦書き二ページ</p>
              <p id="p3" data-page="2">縦書き三ページ</p>
            </section>
          </body></html>`,
      },
      'http://localhost/book-no-ppd/vlr.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { writing-mode: vertical-lr; }</style></head>
          <body>
            <section id="sec">
              <p id="m1" data-page="0">Vertical LR page 1</p>
            </section>
          </body></html>`,
      },
      'http://localhost/book-no-ppd/vrl-dir-ltr.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml" dir="ltr">
          <head><style>html { writing-mode: vertical-rl; }</style></head>
          <body>
            <section id="sec">
              <p id="d1" data-page="0">Explicit HTML dir ltr</p>
            </section>
          </body></html>`,
      },
      'http://localhost/book-no-ppd/horiz.xhtml': {
        type: 'application/xhtml+xml',
        body: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { writing-mode: horizontal-tb; }</style></head>
          <body>
            <section id="sec">
              <p id="h1" data-page="0">Horizontal chapter</p>
            </section>
          </body></html>`,
      },
    };

    const book = new Book('http://localhost/book-no-ppd/content.opf', {
      requestMethod: async (url: string) => {
        const entry = files[url];
        if (!entry) throw new Error(`Unexpected EPUB request: ${url}`);
        return new DOMParser().parseFromString(entry.body, entry.type);
      },
    } as Record<string, unknown>);
    const originalRenderTo = book.renderTo.bind(book);
    book.renderTo = ((element: Element | string, renderOptions?: Record<string, unknown>) => {
      const mergedOptions = { ...renderOptions, method: 'write' } as Parameters<
        typeof originalRenderTo
      >[1];
      const rendition =
        typeof element === 'string'
          ? originalRenderTo(element, mergedOptions)
          : originalRenderTo(element, mergedOptions);
      rendition.hooks.render.register((view: { document?: Document }) => {
        if (view?.document) dom.patchDocumentRealm(view.document);
      });
      rendition.hooks.content.register((contents: Contents) => {
        if (contents?.document) dom.patchDocumentRealm(contents.document);
      });
      const rq = (rendition as unknown as { q?: { tick?: unknown } }).q;
      if (rq) {
        rq.tick = (cb: FrameRequestCallback) => {
          queueMicrotask(() => cb(0));
          return 0;
        };
      }
      capturedRendition = rendition;
      return rendition;
    }) as typeof book.renderTo;
    createBookMock.mockImplementation(() => book);

    const onLocation = vi.fn();
    const session = new ReaderSession('http://localhost/book-no-ppd/content.opf');
    try {
      await session.open(dom.viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      await vi.waitFor(() => expect(onLocation).toHaveBeenCalled());

      const manager = (
        capturedRendition as unknown as {
          manager: {
            container: HTMLElement;
            settings: { axis: string; spread?: string; width?: number };
            views: { first: () => { contents?: Contents } | undefined };
          };
        }
      ).manager;

      expect(session.getAxis()).toBe('vertical');
      expect(session.getDirection()).toBe('rtl');
      expect(session.readingDirection()).toBe('rtl');
      expect(manager.settings.spread).toBe('none');
      expect(Number.parseFloat(manager.container.style.width)).toBe(768);
      const vrlDoc = manager.views.first()?.contents?.document;
      const vrlThemeCss = vrlDoc?.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
      expect(vrlThemeCss).toContain('touch-action: pan-x;');
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'vrl.xhtml',
        axis: 'vertical',
        direction: 'rtl',
        pageIndex: 0,
        pageCount: 3,
      });

      // Advance and return in vertical-rl chapter across full 768x1024 stage
      onLocation.mockClear();
      await session.next();
      expect(manager.container.scrollTop).toBe(1024);
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'vrl.xhtml',
        axis: 'vertical',
        direction: 'rtl',
        pageIndex: 1,
      });
      await session.previous();
      expect(manager.container.scrollTop).toBe(0);

      // Chapter with writing-mode: vertical-lr keeps 'ltr' progression
      onLocation.mockClear();
      await session.display('vlr.xhtml');
      expect(session.getAxis()).toBe('vertical');
      expect(session.getDirection()).toBe('ltr');
      expect(session.readingDirection()).toBe('ltr');
      expect(onLocation.mock.calls.at(-1)?.[0]).toMatchObject({
        href: 'vlr.xhtml',
        axis: 'vertical',
        direction: 'ltr',
      });

      // Chapter with explicit <html dir="ltr"> and no OPF rtl keeps 'ltr' progression
      onLocation.mockClear();
      await session.display('vrl-dir-ltr.xhtml');
      expect(session.getAxis()).toBe('vertical');
      expect(session.getDirection()).toBe('ltr');
      expect(session.readingDirection()).toBe('ltr');

      // Switching back to horizontal chapter restores capped 588px stage width and pan-y touch-action
      onLocation.mockClear();
      await session.display('horiz.xhtml');
      expect(session.getAxis()).toBe('horizontal');
      expect(session.getDirection()).toBe('ltr');
      expect(Number.parseFloat(manager.container.style.width)).toBe(588);
      const horizDoc = manager.views.first()?.contents?.document;
      const horizThemeCss =
        horizDoc?.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
      expect(horizThemeCss).toContain('touch-action: pan-y;');
    } finally {
      session.destroy();
      dom.cleanup();
    }
  });
});

describe('EPUB language tag normalization and XHTML serialization', () => {
  it('normalizes valid BCP 47 tags while rejecting empty, undetermined, and malformed tokens', () => {
    expect(normalizeEpubLanguageTag('ja')).toBe('ja');
    expect(normalizeEpubLanguageTag('  fr_ca  ')).toBe('fr-CA');
    expect(normalizeEpubLanguageTag('zh_hans_cn')).toBe('zh-Hans-CN');
    expect(normalizeEpubLanguageTag('zh-cmn-Hans-CN')).toBe('zh-cmn-Hans-CN');
    expect(normalizeEpubLanguageTag('es_419')).toBe('es-419');
    expect(normalizeEpubLanguageTag('de_CH_1996')).toBe('de-CH-1996');
    expect(normalizeEpubLanguageTag('en-u-co-phonebk')).toBe('en-u-co-phonebk');
    expect(normalizeEpubLanguageTag('en-x-custom')).toBe('en-x-custom');

    expect(normalizeEpubLanguageTag('')).toBeNull();
    expect(normalizeEpubLanguageTag('   ')).toBeNull();
    expect(normalizeEpubLanguageTag(null)).toBeNull();
    expect(normalizeEpubLanguageTag(undefined)).toBeNull();
    expect(normalizeEpubLanguageTag('und')).toBeNull();
    expect(normalizeEpubLanguageTag('UND')).toBeNull();
    expect(normalizeEpubLanguageTag('und_Latn')).toBeNull();
    expect(normalizeEpubLanguageTag('en-')).toBeNull();
    expect(normalizeEpubLanguageTag('-en')).toBeNull();
    expect(normalizeEpubLanguageTag('en--US')).toBeNull();
    expect(normalizeEpubLanguageTag('en_US.UTF-8')).toBeNull();
    expect(normalizeEpubLanguageTag('en US')).toBeNull();
    expect(normalizeEpubLanguageTag('123')).toBeNull();
    expect(normalizeEpubLanguageTag('x-private')).toBeNull();
    expect(normalizeEpubLanguageTag('unknown')).toBeNull();
    expect(normalizeEpubLanguageTag('en-US-Latn')).toBeNull();
    expect(normalizeEpubLanguageTag('en-u')).toBeNull();
  });

  it('mirrors valid xml:lang onto missing lang, preserves explicit HTML lang precedence, and survives HTML srcdoc reparse', async () => {
    const xhtml = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang=" fr_CA ">
        <head><title xml:lang="fr_CA">Chapitre</title></head>
        <body>
          <p id="prose">Texte principal <span id="inline-de" xml:lang="de_DE">Zeitgeist</span>.</p>
          <p id="both" lang=" en_GB " xml:lang="fr">Explicit HTML wins.</p>
          <p id="empty-html" lang="   " xml:lang="es_MX">Empty HTML falls back to XML.</p>
          <p id="und-html" lang="und" xml:lang="it">Undetermined HTML falls back to XML.</p>
          <p id="invalid-both" lang="und" xml:lang="bad_tag!">Inherits root language.</p>
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
            <title id="svg-title" xml:lang="ja_JP">図表タイトル</title>
          </svg>
        </body>
      </html>`,
      'application/xhtml+xml',
    );

    await sanitizeEpubDocument(xhtml, new Map(), undefined, { fallbackLanguage: 'pt_BR' });

    const serialized = new XMLSerializer().serializeToString(xhtml.documentElement);
    const reparsed = new DOMParser().parseFromString(serialized, 'text/html');

    expect(reparsed.documentElement.getAttribute('lang')).toBe('fr-CA');
    expect(reparsed.querySelector('head > title')?.getAttribute('lang')).toBe('fr-CA');
    expect(reparsed.getElementById('inline-de')?.getAttribute('lang')).toBe('de-DE');
    expect(reparsed.getElementById('both')?.getAttribute('lang')).toBe('en-GB');
    expect(reparsed.getElementById('empty-html')?.getAttribute('lang')).toBe('es-MX');
    expect(reparsed.getElementById('und-html')?.getAttribute('lang')).toBe('it');
    expect(reparsed.getElementById('invalid-both')?.hasAttribute('lang')).toBe(false);
    expect(reparsed.getElementById('svg-title')?.getAttribute('lang')).toBe('ja-JP');
  });

  it('keeps explicit HTML lang authoritative when un-namespaced XML elements are normalized to XHTML', async () => {
    const bareXml = new DOMParser().parseFromString(
      '<html><head></head><body><p id="conflict" lang="en_US" xml:lang="fr_FR">Hello</p></body></html>',
      'text/xml',
    );

    await sanitizeEpubDocument(bareXml, new Map(), undefined, { fallbackLanguage: ' zh_CN ' });

    const serialized = new XMLSerializer().serializeToString(bareXml.documentElement);
    const reparsed = new DOMParser().parseFromString(serialized, 'text/html');

    expect(reparsed.documentElement.getAttribute('lang')).toBe('zh-CN');
    expect(reparsed.getElementById('conflict')?.getAttribute('lang')).toBe('en-US');
  });
});
