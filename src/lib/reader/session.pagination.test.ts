// @vitest-environment jsdom

import type * as EpubJsModule from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rafHarness = vi.hoisted(() => {
  const originalRaf =
    typeof window !== 'undefined' ? window.requestAnimationFrame.bind(window) : null;
  let activeQueue: FrameRequestCallback[] | null = null;
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      if (activeQueue) {
        activeQueue.push(cb);
        return activeQueue.length;
      }
      return originalRaf ? originalRaf(cb) : 0;
    };
  }
  return {
    enable(): FrameRequestCallback[] {
      activeQueue = [];
      return activeQueue;
    },
    disable(): void {
      activeQueue = null;
    },
  };
});

import { Book, Contents, EpubCFI, Rendition, type Contents as EpubContents } from 'epubjs';
import { defaultAppearance } from './appearance';
import {
  ReaderSession,
  resolveReaderKeyboardAction,
  type ReaderLinkReturnTarget,
  type ReaderLocation,
  type ReaderLocationOrigin,
} from './session';

const VIEWPORT_WIDTH = 400;
const VIEWPORT_HEIGHT = 800;
const WORDS_PER_PARAGRAPH = 8;
const PARAGRAPHS_PER_PAGE = 10;

interface WordLayout {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface TextNodeLayout {
  words: Array<{ start: number; end: number; rect: WordLayout }>;
  union: WordLayout;
}

const layoutRegistry = new WeakMap<Text, TextNodeLayout>();

function computeRangeRect(range: Range): DOMRect {
  const startNode = range.startContainer;
  const endNode = range.endContainer;

  if (startNode.nodeType === Node.TEXT_NODE && startNode === endNode) {
    const entry = layoutRegistry.get(startNode as Text);
    if (!entry) return new DOMRect(0, 0, 0, 0);
    const rStart = range.startOffset;
    const rEnd = range.endOffset;
    if (rStart === 0 && rEnd >= (startNode.textContent?.length ?? 0)) {
      const { left, right, top, bottom } = entry.union;
      return new DOMRect(left, top, right - left, bottom - top);
    }
    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;
    for (const word of entry.words) {
      if (word.end <= rStart || word.start >= rEnd) continue;
      if (word.rect.left < minLeft) minLeft = word.rect.left;
      if (word.rect.right > maxRight) maxRight = word.rect.right;
      if (word.rect.top < minTop) minTop = word.rect.top;
      if (word.rect.bottom > maxBottom) maxBottom = word.rect.bottom;
    }
    if (Number.isFinite(minLeft)) {
      return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
    }
    const fallback =
      entry.words.find((word) => word.start >= rStart) ?? entry.words[entry.words.length - 1];
    if (!fallback) return new DOMRect(0, 0, 0, 0);
    return new DOMRect(
      fallback.rect.left,
      fallback.rect.top,
      fallback.rect.right - fallback.rect.left,
      fallback.rect.bottom - fallback.rect.top,
    );
  }

  if (startNode.nodeType === Node.ELEMENT_NODE && startNode === endNode) {
    const el = startNode as Element;
    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;
    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const entry = layoutRegistry.get(node as Text);
        if (entry) {
          if (entry.union.left < minLeft) minLeft = entry.union.left;
          if (entry.union.right > maxRight) maxRight = entry.union.right;
          if (entry.union.top < minTop) minTop = entry.union.top;
          if (entry.union.bottom > maxBottom) maxBottom = entry.union.bottom;
        }
        return;
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        visit(child);
      }
    };
    visit(el);
    if (Number.isFinite(minLeft)) {
      return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
    }
  }

  return new DOMRect(0, 0, 0, 0);
}

function buildIndentedChapterMarkup(paragraphCount: number, chapterPrefix = 'ch1'): string {
  const parts: string[] = [
    '<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><style>.lead { font-weight: bold; }</style></head><body>',
    '  <style>.inline-hidden { display: none; }</style>',
    '  <p hidden="hidden">Hidden prologue text that has zero rect</p>',
  ];

  for (let i = 0; i < paragraphCount; i += 1) {
    const words = Array.from(
      { length: WORDS_PER_PARAGRAPH },
      (_, w) => `${chapterPrefix}p${i}w${w}`,
    ).join(' ');
    // Indent every paragraph with leading spaces + newline to exercise untrimmed EpubCFI offsets.
    parts.push(`    <p id="para-${i}">\n          ${words}\n    </p>`);
  }
  parts.push('</body></html>');
  return parts.join('\n');
}

function registerDocumentWordLayouts(
  doc: Document,
  paragraphCount: number,
  pageWidth = VIEWPORT_WIDTH,
  margin = 24,
): number {
  const columnContentWidth = Math.max(80, pageWidth - margin * 2);
  const wordSlotWidth = Math.floor(columnContentWidth / 4);

  for (let i = 0; i < paragraphCount; i += 1) {
    const p = doc.getElementById(`para-${i}`);
    const textNode = p?.firstChild as Text | null;
    if (!textNode) continue;
    const text = textNode.data;
    const matches = [...text.matchAll(/\S+/g)];
    const spansColumnBreak =
      i % PARAGRAPHS_PER_PAGE === PARAGRAPHS_PER_PAGE - 1 && i + 1 < paragraphCount;
    const basePage = Math.floor(i / PARAGRAPHS_PER_PAGE);
    const rowInPage = i % PARAGRAPHS_PER_PAGE;

    const wordEntries: Array<{ start: number; end: number; rect: WordLayout }> = [];
    matches.forEach((match, wordIdx) => {
      const movedToNextPage = spansColumnBreak && wordIdx >= Math.floor(WORDS_PER_PARAGRAPH / 2);
      const page = movedToNextPage ? basePage + 1 : basePage;
      const lineIdx = Math.floor(wordIdx / 4);
      const colInLine = wordIdx % 4;
      const left = page * pageWidth + margin + colInLine * wordSlotWidth;
      const right = left + Math.max(12, wordSlotWidth - 6);
      const top = movedToNextPage ? 8 + lineIdx * 24 : 8 + rowInPage * 72 + lineIdx * 24;
      const bottom = top + 20;
      wordEntries.push({
        start: match.index!,
        end: match.index! + match[0].length,
        rect: { left, right, top, bottom },
      });
    });

    const union: WordLayout = {
      left: Math.min(...wordEntries.map((w) => w.rect.left)),
      right: Math.max(...wordEntries.map((w) => w.rect.right)),
      top: Math.min(...wordEntries.map((w) => w.rect.top)),
      bottom: Math.max(...wordEntries.map((w) => w.rect.bottom)),
    };
    layoutRegistry.set(textNode, { words: wordEntries, union });
  }

  return Math.max(1, Math.ceil(paragraphCount / PARAGRAPHS_PER_PAGE));
}

function buildIndentedChapterDocument(
  paragraphCount: number,
  pageWidth = VIEWPORT_WIDTH,
  margin = 24,
  chapterPrefix = 'ch1',
): { doc: Document; markup: string; totalPages: number } {
  const markup = buildIndentedChapterMarkup(paragraphCount, chapterPrefix);
  const doc = new DOMParser().parseFromString(markup, 'application/xhtml+xml');
  Object.defineProperty(doc, 'defaultView', { value: window, configurable: true });
  const totalPages = registerDocumentWordLayouts(doc, paragraphCount, pageWidth, margin);
  return { doc, markup, totalPages };
}

interface SectionFixture {
  index: number;
  href: string;
  cfiBase: string;
  properties: string[];
  paragraphCount: number;
  markup: string;
  doc: Document;
  totalPages: number;
  registerCustomLayouts?: (doc: Document) => void;
  next: () => SectionFixture | undefined;
  prev: () => SectionFixture | undefined;
}

class SyntheticView {
  section: SectionFixture;
  index: number;
  settings: Record<string, unknown>;
  element: HTMLDivElement;
  iframe: HTMLIFrameElement;
  contents: EpubContents | null = null;
  layout: {
    width: number;
    height: number;
    pageWidth: number;
    delta: number;
    format: (contents: EpubContents, section?: unknown, axis?: string) => void;
  };
  pane = { render: vi.fn() };
  displayed = false;
  axis = 'horizontal';
  onDisplayed?: (view: SyntheticView) => void;
  onResize?: (view: SyntheticView, size?: { width: number; height: number }) => void;
  private currentWidth = VIEWPORT_WIDTH;
  private currentHeight = VIEWPORT_HEIGHT;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(section: SectionFixture, options: Record<string, unknown> = {}) {
    this.section = section;
    this.index = section.index;
    this.settings = options;
    this.layout = options.layout as SyntheticView['layout'];
    this.element = document.createElement('div');
    this.element.className = 'epub-view';
    this.iframe = document.createElement('iframe');
    this.iframe.setAttribute('sandbox', 'allow-same-origin');
    this.element.appendChild(this.iframe);
  }

  on(type: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  off(type: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx !== -1) list.splice(idx, 1);
  }

  private emit(type: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(...args);
    }
  }

  async display(): Promise<this> {
    if (!this.contents) {
      const frameDoc = this.iframe.contentDocument;
      const frameWin = this.iframe.contentWindow as
        (Window & { Range?: typeof Range; scrollTo?: typeof window.scrollTo }) | null;
      if (frameWin) {
        frameWin.scrollTo = vi.fn();
        if (frameWin.Range) {
          frameWin.Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
            return Range.prototype.getBoundingClientRect.call(this);
          };
          frameWin.Range.prototype.getClientRects = function (this: Range): DOMRectList {
            return Range.prototype.getClientRects.call(this);
          };
        }
      }
      if (frameDoc) {
        frameDoc.open();
        frameDoc.write(this.section.markup);
        frameDoc.close();
        registerDocumentWordLayouts(
          frameDoc,
          this.section.paragraphCount,
          this.layout?.pageWidth || VIEWPORT_WIDTH,
          defaultAppearance.margin,
        );
        this.section.registerCustomLayouts?.(frameDoc);
        this.section.doc = frameDoc;
      }
      this.contents = new Contents(
        this.section.doc,
        this.section.doc.body,
        this.section.cfiBase,
        this.section.index,
      );
      this.layout.format(this.contents, this.section, this.axis);
      this.expand();
    }
    if (!this.displayed) {
      this.emit('displayed', this);
      this.onDisplayed?.(this);
      this.displayed = true;
    }
    return this;
  }

  private lockedWidth: number | null = null;
  private lockedHeight: number | null = null;

  size(width?: number, height?: number): void {
    const nextWidth = typeof width === 'number' && width > 0 ? width : Number(this.settings.width);
    const nextHeight =
      typeof height === 'number' && height > 0 ? height : Number(this.settings.height);
    if (Number.isFinite(nextWidth) && nextWidth > 0) {
      this.settings.width = nextWidth;
      this.lockedWidth = nextWidth;
    }
    if (Number.isFinite(nextHeight) && nextHeight > 0) {
      this.settings.height = nextHeight;
      this.lockedHeight = nextHeight;
    }
    if (this.displayed) {
      this.expand();
    }
  }

  expand(): void {
    if (!this.contents) return;
    if (this.settings.flow === 'scrolled' || this.axis === 'vertical') {
      const targetWidth =
        this.lockedWidth ?? (Number(this.settings.width) || this.layout?.width || VIEWPORT_WIDTH);
      const targetHeight =
        this.lockedHeight ??
        (Number(this.settings.height) || this.layout?.height || VIEWPORT_HEIGHT);
      this.currentWidth = targetWidth;
      this.currentHeight = Math.max(targetHeight, this.contents.textHeight?.() || targetHeight);
      this.element.style.width = `${this.currentWidth}px`;
      this.element.style.height = `${this.currentHeight}px`;
      this.iframe.style.width = `${this.currentWidth}px`;
      this.iframe.style.height = `${this.currentHeight}px`;
      return;
    }
    const measured = this.contents.textWidth();
    const pageWidth = this.layout?.pageWidth || VIEWPORT_WIDTH;
    this.currentWidth = Math.max(pageWidth, Math.ceil(measured / pageWidth) * pageWidth);
    this.currentHeight = this.layout?.height || VIEWPORT_HEIGHT;
    this.element.style.width = `${this.currentWidth}px`;
    this.element.style.height = `${this.currentHeight}px`;
    this.iframe.style.width = `${this.currentWidth}px`;
    this.iframe.style.height = `${this.currentHeight}px`;
  }

  setLayout(layout: SyntheticView['layout']): void {
    this.layout = layout;
    if (this.contents) {
      this.layout.format(this.contents, this.section, this.axis);
      this.expand();
    }
  }

  setAxis(axis: string): void {
    this.axis = axis;
  }

  show(): void {
    this.element.style.visibility = 'visible';
    this.iframe.style.visibility = 'visible';
  }

  hide(): void {
    this.element.style.visibility = 'hidden';
    this.iframe.style.visibility = 'hidden';
  }

  private computeOffsetLeft(): number {
    let offsetLeft = 0;
    for (
      let prev = this.element.previousElementSibling as HTMLElement | null;
      prev;
      prev = prev.previousElementSibling as HTMLElement | null
    ) {
      offsetLeft += Number.parseFloat(prev.style.width ?? '') || 0;
    }
    return offsetLeft;
  }

  offset(): { top: number; left: number } {
    return { top: 0, left: this.computeOffsetLeft() };
  }

  width(): number {
    return this.currentWidth;
  }

  height(): number {
    return this.currentHeight;
  }

  position(): DOMRect {
    const container = this.element.parentElement;
    const scrollLeft = container?.scrollLeft ?? 0;
    const offsetLeft = this.computeOffsetLeft();
    return new DOMRect(offsetLeft - scrollLeft, 0, this.currentWidth, this.currentHeight);
  }

  locationOf(target: string): { left: number; top: number } {
    if (!this.contents) return { left: 0, top: 0 };
    const range = this.contents.range(target);
    if (!range) return { left: 0, top: 0 };
    const rect = range.getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  }

  destroy(): void {
    if (this.displayed) {
      this.displayed = false;
      this.contents?.destroy();
      this.contents = null;
    }
  }
}

const activeBookRef: { current: Book | null } = { current: null };

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<typeof EpubJsModule>();
  return {
    ...actual,
    default: vi.fn(() => activeBookRef.current),
  };
});

function createRealRenditionBook(sectionSpecs: Array<{ href: string; paragraphs: number }>): {
  book: Book;
  sections: SectionFixture[];
  rebuildSectionLayouts: (pageWidth: number, margin: number) => void;
} {
  const sections: SectionFixture[] = sectionSpecs.map((spec, index) => {
    const markup = buildIndentedChapterMarkup(spec.paragraphs, `s${index}`);
    const totalPages = Math.max(1, Math.ceil(spec.paragraphs / PARAGRAPHS_PER_PAGE));
    let cachedDoc: Document | null = null;
    return {
      index,
      href: spec.href,
      cfiBase: `/6/${(index + 1) * 2}[sec-${index}]`,
      properties: [],
      paragraphCount: spec.paragraphs,
      markup,
      get doc(): Document {
        if (!cachedDoc) {
          cachedDoc = buildIndentedChapterDocument(
            spec.paragraphs,
            VIEWPORT_WIDTH,
            defaultAppearance.margin,
            `s${index}`,
          ).doc;
        }
        return cachedDoc;
      },
      set doc(value: Document) {
        cachedDoc = value;
      },
      totalPages,
      next: () => sections[index + 1],
      prev: () => sections[index - 1],
    };
  });

  const book = new Book();
  const internalBook = book as unknown as {
    opened: Promise<Book>;
    isOpen: boolean;
    package: { metadata: Record<string, string> };
    displayOptions: Record<string, string>;
    navigation: { toc: unknown[] };
    pageList: { pageFromCfi: () => number };
    path: { relative: (href: string) => string };
    spine: {
      each: (cb: (section: SectionFixture) => void) => void;
      get: (target?: string | number) => SectionFixture | null;
      first: () => SectionFixture | undefined;
      last: () => SectionFixture | undefined;
      spineById: Record<string, number>;
    };
    load: (url: string) => Promise<Document>;
    renderTo: (element: Element, options?: Record<string, unknown>) => Rendition;
    destroy: () => void;
  };

  internalBook.isOpen = true;
  internalBook.opened = Promise.resolve(book);
  internalBook.package = {
    metadata: {
      layout: 'reflowable',
      spread: 'none',
      direction: 'ltr',
    },
  };
  internalBook.displayOptions = {};
  internalBook.navigation = { toc: [] };
  internalBook.pageList = { pageFromCfi: () => -1 };
  internalBook.path = { relative: (href: string) => href };
  internalBook.load = async (url: string) => {
    const found = sections.find((item) => item.href === url) ?? sections[0]!;
    return found.doc;
  };
  internalBook.spine.spineById = {};
  internalBook.spine.first = () => sections[0];
  internalBook.spine.last = () => sections[sections.length - 1];
  internalBook.spine.each = (cb) => {
    sections.forEach(cb);
  };
  internalBook.spine.get = (target) => {
    if (target === undefined || target === null || target === '') {
      return sections[0] ?? null;
    }
    if (typeof target === 'number') {
      return sections[target] ?? null;
    }
    if (target.startsWith('epubcfi(')) {
      const match = target.match(/\/6\/(\d+)/);
      const step = match ? Number(match[1]) : 2;
      const idx = Math.max(0, Math.floor(step / 2) - 1);
      return sections[idx] ?? null;
    }
    const clean = target.split('#')[0]!;
    return sections.find((item) => item.href === clean) ?? null;
  };

  internalBook.renderTo = (element: Element, options: Record<string, unknown> = {}) => {
    const rendition = new Rendition(book, {
      ...options,
      view: SyntheticView as unknown as string,
    });
    const managerRenderHook = () => {
      const manager = (
        rendition as unknown as {
          manager?: {
            container?: HTMLElement;
            stage?: { size: (w?: number, h?: number) => { width: number; height: number } };
            _stageSize?: { width: number; height: number };
            bounds?: () => {
              width: number;
              height: number;
              left: number;
              right: number;
              top: number;
              bottom: number;
            };
          };
        }
      ).manager;
      if (!manager) return;
      let currentW =
        Math.floor(element.getBoundingClientRect().width) ||
        Number(rendition.settings.width) ||
        VIEWPORT_WIDTH;
      let currentH =
        Math.floor(element.getBoundingClientRect().height) ||
        Number(rendition.settings.height) ||
        VIEWPORT_HEIGHT;
      if (manager.stage) {
        const origSize = manager.stage.size.bind(manager.stage);
        manager.stage.size = (w?: number, h?: number) => {
          const rect = element.getBoundingClientRect();
          if (typeof w === 'number' && w > 0) currentW = w;
          else if (rect.width > 0) currentW = Math.floor(rect.width);
          if (typeof h === 'number' && h > 0) currentH = h;
          else if (rect.height > 0) currentH = Math.floor(rect.height);
          origSize(currentW, currentH);
          if (manager.container) {
            Object.defineProperty(manager.container, 'scrollWidth', {
              configurable: true,
              get: () => {
                const viewEls =
                  manager.container?.querySelectorAll<HTMLElement>('.epub-view') ?? [];
                let total = 0;
                for (const viewEl of viewEls) {
                  total += Number.parseFloat(viewEl.style.width ?? '') || 0;
                }
                return total || currentW;
              },
            });
            Object.defineProperty(manager.container, 'offsetWidth', {
              configurable: true,
              get: () => currentW,
            });
            manager.container.getBoundingClientRect = () => new DOMRect(0, 0, currentW, currentH);
          }
          return { width: currentW, height: currentH };
        };
      }
      manager.bounds = () => ({
        width: currentW,
        height: currentH,
        left: 0,
        right: currentW,
        top: 0,
        bottom: currentH,
      });
      (manager as unknown as { updateLayout?: () => void }).updateLayout?.();
    };
    rendition.on('attached', managerRenderHook);
    rendition.attachTo(element);
    return rendition;
  };

  internalBook.destroy = vi.fn();

  return {
    book,
    sections,
    rebuildSectionLayouts: (pageWidth: number, margin: number) => {
      sections.forEach((sec, index) => {
        const rebuilt = buildIndentedChapterDocument(
          sec.paragraphCount,
          pageWidth,
          margin,
          `s${index}`,
        );
        sec.doc = rebuilt.doc;
        sec.totalPages = rebuilt.totalPages;
      });
    },
  };
}

describe('ReaderSession pagination hooks, binary-search CFI mapping, margins, and burst turns', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;
  const originalRangeClientRects = Range.prototype.getClientRects;
  const originalScrollTo = window.scrollTo;
  const originalResizeObserver = globalThis.ResizeObserver;
  let rafQueue: FrameRequestCallback[] = [];
  let viewport: HTMLDivElement;

  function flushAnimationFrames(): void {
    const batch = rafQueue.splice(0);
    for (const callback of batch) {
      callback(performance.now());
    }
  }

  async function flushMicrotasks(ticks = 8): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  }

  async function runWithFrames<T>(operation: Promise<T>): Promise<T> {
    let settled = false;
    let value!: T;
    let error: unknown;
    let failed = false;
    operation.then(
      (res) => {
        value = res;
        settled = true;
      },
      (err) => {
        error = err;
        failed = true;
        settled = true;
      },
    );

    let guard = 0;
    while (!settled && guard < 200) {
      guard += 1;
      await flushMicrotasks();
      if (settled) break;
      if (rafQueue.length > 0) {
        flushAnimationFrames();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    await flushMicrotasks(2);
    if (failed) throw error;
    return value;
  }

  async function settleQueueAndFrames(): Promise<void> {
    for (let pass = 0; pass < 4; pass += 1) {
      await flushMicrotasks();
      let guard = 0;
      while (rafQueue.length > 0 && guard < 200) {
        guard += 1;
        flushAnimationFrames();
        await flushMicrotasks();
      }
    }
  }

  beforeEach(() => {
    rafQueue = rafHarness.enable();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class MockResizeObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;
    }
    window.scrollTo = vi.fn();
    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      return computeRangeRect(this);
    };
    Range.prototype.getClientRects = function (this: Range): DOMRectList {
      const rect = computeRangeRect(this);
      const list = rect.width > 0 && rect.height > 0 ? [rect] : [];
      return Object.assign(list, {
        item: (index: number) => list[index] ?? null,
      }) as unknown as DOMRectList;
    };
    viewport = document.createElement('div');
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
    document.body.appendChild(viewport);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    viewport.remove();
    rafHarness.disable();
    window.scrollTo = originalScrollTo;
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      Reflect.deleteProperty(globalThis, 'ResizeObserver');
    }
    if (originalRangeRect) {
      Range.prototype.getBoundingClientRect = originalRangeRect;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
    if (originalRangeClientRects) {
      Range.prototype.getClientRects = originalRangeClientRects;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getClientRects');
    }
    activeBookRef.current = null;
  });

  it('skips DefaultViewManager.updateLayout, Contents.columns, and Contents.textWidth on steady-state intra-chapter turns and updates on resize or appearance change', async () => {
    const { book } = createRealRenditionBook([{ href: 'chapter-1.xhtml', paragraphs: 60 }]);
    activeBookRef.current = book;

    const columnsSpy = vi.spyOn(Contents.prototype, 'columns');
    const textWidthSpy = vi.spyOn(Contents.prototype, 'textWidth');

    const session = new ReaderSession('book.epub');
    const locations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location, origin) => locations.push({ location, origin }),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const rendition = (
      session as unknown as {
        rendition: Rendition & { manager: { updateLayout: () => void } };
      }
    ).rendition;
    const updateLayoutSpy = vi.spyOn(rendition.manager, 'updateLayout');

    columnsSpy.mockClear();
    textWidthSpy.mockClear();
    updateLayoutSpy.mockClear();

    // Perform 3 steady-state forward turns and 1 backward turn inside the same chapter
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    await runWithFrames(session.previous());
    await settleQueueAndFrames();

    expect(updateLayoutSpy).toHaveBeenCalledTimes(0);
    expect(columnsSpy).toHaveBeenCalledTimes(0);
    expect(textWidthSpy).toHaveBeenCalledTimes(0);
    expect(locations.at(-1)?.location.pageIndex).toBe(2);
    expect(locations.at(-1)?.origin).toBe('page');

    // Mode-only change (light <-> dark) should not trigger layout reflow
    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    await settleQueueAndFrames();
    expect(updateLayoutSpy).toHaveBeenCalledTimes(0);
    expect(columnsSpy).toHaveBeenCalledTimes(0);

    // Layout-affecting Appearance change (200% / 34px text size) triggers updateLayout + columns
    session.applyAppearance({ ...defaultAppearance, mode: 'dark', fontSize: 34 });
    await settleQueueAndFrames();
    expect(updateLayoutSpy).toHaveBeenCalledTimes(1);
    expect(columnsSpy).toHaveBeenCalledTimes(1);
    expect(textWidthSpy).toHaveBeenCalledTimes(1);

    // Subsequent steady-state turn again triggers 0 layout updates
    updateLayoutSpy.mockClear();
    columnsSpy.mockClear();
    textWidthSpy.mockClear();
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(updateLayoutSpy).toHaveBeenCalledTimes(0);
    expect(columnsSpy).toHaveBeenCalledTimes(0);
    expect(textWidthSpy).toHaveBeenCalledTimes(0);

    // Viewport resize invalidates cached layout and runs updateLayout once
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 480, 840);
    rendition.resize(480, 840);
    await settleQueueAndFrames();
    expect(updateLayoutSpy).toHaveBeenCalledTimes(1);

    session.destroy();
  });

  it('wraps Contents.columns to preserve Appearance.bottomMargin and top padding alongside live horizontal margins and automatic two-column spreads without column drift', async () => {
    const { book } = createRealRenditionBook([{ href: 'chapter-1.xhtml', paragraphs: 40 }]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        { ...defaultAppearance, margin: 8, bottomMargin: 28 },
        vi.fn(),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const rendition = (
      session as unknown as {
        rendition: Omit<Rendition, 'getContents' | 'manager'> & {
          getContents: () => EpubContents[];
          manager: {
            layout: {
              gap: number;
              divisor: number;
              columnWidth: number;
              pageWidth: number;
              delta: number;
            };
          };
        };
      }
    ).rendition;
    const manager = rendition.manager;

    const initialBody = rendition.getContents()[0]!.document.body;
    expect(initialBody.style.getPropertyValue('padding-left')).toBe('8px');
    expect(initialBody.style.getPropertyPriority('padding-left')).toBe('important');
    expect(initialBody.style.getPropertyValue('padding-right')).toBe('8px');
    expect(initialBody.style.getPropertyPriority('padding-right')).toBe('important');
    expect(initialBody.style.getPropertyValue('padding-bottom')).toBe('28px');
    expect(initialBody.style.getPropertyPriority('padding-bottom')).toBe('important');
    expect(initialBody.style.getPropertyValue('padding-top')).toBe('0.5rem');
    expect(initialBody.style.getPropertyPriority('padding-top')).toBe('important');
    expect(initialBody.style.getPropertyValue('column-gap')).toBe('16px');
    expect(manager.layout.gap).toBe(16);
    expect(manager.layout.divisor).toBe(1);

    for (const margin of [8, 24, 56]) {
      session.applyAppearance({ ...defaultAppearance, margin, bottomMargin: 36 });
      await settleQueueAndFrames();

      const body = rendition.getContents()[0]!.document.body;
      expect(body.style.getPropertyValue('padding-left')).toBe(`${margin}px`);
      expect(body.style.getPropertyPriority('padding-left')).toBe('important');
      expect(body.style.getPropertyValue('padding-right')).toBe(`${margin}px`);
      expect(body.style.getPropertyPriority('padding-right')).toBe('important');
      expect(body.style.getPropertyValue('padding-bottom')).toBe('36px');
      expect(body.style.getPropertyPriority('padding-bottom')).toBe('important');
      expect(body.style.getPropertyValue('padding-top')).toBe('0.5rem');
      expect(body.style.getPropertyPriority('padding-top')).toBe('important');
      expect(body.style.getPropertyValue('column-gap')).toBe(`${margin * 2}px`);
      expect(manager.layout.gap).toBe(margin * 2);
      expect(manager.layout.divisor).toBe(1);
      expect(manager.layout.columnWidth).toBe(VIEWPORT_WIDTH);
      expect(manager.layout.pageWidth).toBe(VIEWPORT_WIDTH);
      expect(manager.layout.delta).toBe(VIEWPORT_WIDTH);
    }

    // Wide viewport switches to bounded two-column spread with zero column stride drift.
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 1280, VIEWPORT_HEIGHT);
    (session as unknown as { viewportSize: { width: number; height: number } }).viewportSize = {
      width: 1280,
      height: VIEWPORT_HEIGHT,
    };
    session.applyAppearance({ ...defaultAppearance, margin: 24, bottomMargin: 40 });
    await settleQueueAndFrames();

    const spreadBody = rendition.getContents()[0]!.document.body;
    expect(spreadBody.style.getPropertyValue('padding-left')).toBe('24px');
    expect(spreadBody.style.getPropertyValue('padding-right')).toBe('24px');
    expect(spreadBody.style.getPropertyValue('padding-bottom')).toBe('40px');
    expect(spreadBody.style.getPropertyPriority('padding-bottom')).toBe('important');
    expect(spreadBody.style.getPropertyValue('padding-top')).toBe('0.5rem');
    expect(spreadBody.style.getPropertyValue('column-gap')).toBe('48px');
    expect(manager.layout.divisor).toBe(2);
    expect(manager.layout.gap).toBe(48);
    expect(manager.layout.columnWidth + manager.layout.gap).toBe(manager.layout.pageWidth);
    expect(manager.layout.pageWidth * 2).toBe(manager.layout.delta);

    session.destroy();
  });

  it('resolves accurate start/end CFIs on a 1,600-paragraph chapter using logarithmic Range.getBoundingClientRect probes and caches chapter text nodes', async () => {
    const { book, sections } = createRealRenditionBook([
      { href: 'long-chapter.xhtml', paragraphs: 1600 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const doc = sections[0]!.doc;
    const treeWalkerSpy = vi.spyOn(doc, 'createTreeWalker');
    const rangeRectSpy = vi.spyOn(Range.prototype, 'getBoundingClientRect');

    // Jump near the end of the 1,600-paragraph (160-page) chapter: paragraph 1540 is on page 155 (0-based 154)
    const lateParagraphCfi = 'epubcfi(/6/2[sec-0]!/4/6/1:11)';
    expect(lateParagraphCfi).toContain('epubcfi');
    const rendition = (
      session as unknown as {
        rendition: Rendition & {
          manager: {
            scrollTo: (x: number, y: number, silent?: boolean) => void;
          };
        };
      }
    ).rendition;

    // Move directly to page index 153 (0-based) and turn forward twice near the end of the 1,600-paragraph chapter
    rendition.manager.scrollTo(153 * VIEWPORT_WIDTH, 0, true);
    treeWalkerSpy.mockClear();
    rangeRectSpy.mockClear();

    await runWithFrames(session.next()); // -> pageIndex 154 (paragraphs 1540..1549)
    await settleQueueAndFrames();

    const firstLateTurnProbes = rangeRectSpy.mock.calls.length;
    // Linear scan over 1,600 paragraphs took ~3,227 calls; binary search takes ~35 probes!
    expect(firstLateTurnProbes).toBeGreaterThan(0);
    expect(firstLateTurnProbes).toBeLessThan(80);
    // Cached text nodes were already populated on initial open -> 0 TreeWalker scans on turn!
    expect(treeWalkerSpy).toHaveBeenCalledTimes(0);

    rangeRectSpy.mockClear();
    await runWithFrames(session.next()); // -> pageIndex 155 (paragraphs 1550..1559)
    await settleQueueAndFrames();

    const secondLateTurnProbes = rangeRectSpy.mock.calls.length;
    expect(secondLateTurnProbes).toBeLessThan(80);
    expect(treeWalkerSpy).toHaveBeenCalledTimes(0);

    const finalLocation = reported.at(-1)!;
    expect(finalLocation.pageIndex).toBe(155);
    expect(finalLocation.pageCount).toBe(160);

    // Start CFI on page 155 resolves to the spanning tail of para-1549 (which wrapped onto top of page 155)
    const startRange = new EpubCFI(finalLocation.cfi).toRange(doc);
    expect(startRange.startContainer.parentElement?.id).toBe('para-1549');
    const startWord = startRange.startContainer.textContent?.slice(
      startRange.startOffset,
      startRange.startOffset + 11,
    );
    expect(startWord).toBe('s0p1549w4 s');

    // Changing layout Appearance invalidates the cached text node list so reflow rebuilds once, then subsequent turns reuse the cache
    treeWalkerSpy.mockClear();
    session.applyAppearance({ ...defaultAppearance, bottomMargin: 32 });
    await settleQueueAndFrames();
    expect(treeWalkerSpy).toHaveBeenCalledTimes(1);

    treeWalkerSpy.mockClear();
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(treeWalkerSpy).toHaveBeenCalledTimes(0);

    session.destroy();
  }, 15_000);

  it('indexes untrimmed node.textContent in Mapping.splitTextNodeIntoRanges so indented XHTML produces exact EpubCFI character offsets', async () => {
    const { book, sections } = createRealRenditionBook([
      { href: 'indented.xhtml', paragraphs: 20 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const doc = sections[0]!.doc;
    const firstPara = doc.getElementById('para-0')!;
    const rawText = firstPara.firstChild!.textContent!;
    // Leading newline + 10 spaces = offset 11 before 's0p0w0'
    expect(rawText.startsWith('\n          s0p0w0')).toBe(true);

    const manager = (
      session as unknown as {
        rendition: {
          manager: {
            mapping: {
              splitTextNodeIntoRanges: (node: Node, splitter?: string) => Range[];
              page: (
                contents: EpubContents,
                cfiBase: string,
                start: number,
                end: number,
              ) => { start: string; end: string };
            };
            views: { first: () => { contents: EpubContents } };
          };
        };
      }
    ).rendition.manager;

    const wordRanges = manager.mapping.splitTextNodeIntoRanges(firstPara.firstChild!);
    expect(wordRanges).toHaveLength(WORDS_PER_PARAGRAPH);
    expect(wordRanges[0]!.toString()).toBe('s0p0w0');
    expect(wordRanges[0]!.startOffset).toBe(11);
    expect(wordRanges[1]!.toString()).toBe('s0p0w1');

    // Page 0 start/end CFIs round-trip back to exact untrimmed words without leading-whitespace shift
    const contents = manager.views.first().contents;
    const cfiPair = manager.mapping.page(contents, sections[0]!.cfiBase, 0, VIEWPORT_WIDTH);
    expect(cfiPair.start).toContain(':11)');

    const roundTripStart = contents.range(cfiPair.start);
    expect(
      roundTripStart.startContainer.textContent?.slice(
        roundTripStart.startOffset,
        roundTripStart.startOffset + 's0p0w0'.length,
      ),
    ).toBe('s0p0w0');

    const roundTripEnd = new EpubCFI(cfiPair.end).toRange(doc);
    // Para 9 spans the break: words 0..3 stay on Page 0, so the end of Page 0 ends right after 's0p9w3'
    expect(
      roundTripEnd.endContainer.textContent?.slice(
        roundTripEnd.endOffset - 's0p9w3'.length,
        roundTripEnd.endOffset,
      ),
    ).toBe('s0p9w3');

    session.destroy();
  });

  it('keeps navigation origin active across bursts of 2 to 10 rapid turns and flushes pending turns before teardown', async () => {
    const { book } = createRealRenditionBook([
      { href: 'chapter-1.xhtml', paragraphs: 150 },
      { href: 'chapter-2.xhtml', paragraphs: 60 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const events: Array<{
      pageIndex: number;
      spineIndex: number;
      cfi: string;
      origin: ReaderLocationOrigin;
    }> = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location, origin) =>
          events.push({
            pageIndex: location.pageIndex,
            spineIndex: location.spineIndex,
            cfi: location.cfi,
            origin,
          }),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();
    expect(events).toHaveLength(1);
    expect(events[0]!.origin).toBe('restore');
    expect(events[0]!.pageIndex).toBe(0);

    // Burst 1: 5 rapid concurrent turns queued before reporting frames settle
    events.length = 0;
    await runWithFrames(
      Promise.all([session.next(), session.next(), session.next(), session.next(), session.next()]),
    );
    await settleQueueAndFrames();

    const navEventsBurst5 = events.filter((item) => item.origin === 'page');
    expect(navEventsBurst5.length).toBeGreaterThanOrEqual(1);
    expect(navEventsBurst5.at(-1)?.pageIndex).toBe(5);

    // Burst 2: 10 rapid turns spanning multi-frame animation callbacks (including across chapter boundary!)
    events.length = 0;
    for (let i = 0; i < 10; i += 1) {
      await runWithFrames(session.next());
      if (i === 2 || i === 6) {
        flushAnimationFrames();
      }
    }
    await settleQueueAndFrames();

    const navEventsBurst10 = events.filter((item) => item.origin === 'page');
    expect(navEventsBurst10.at(-1)).toMatchObject({
      spineIndex: 1,
      pageIndex: 0,
      origin: 'page',
    });

    // Burst 3: 3 rapid turns followed by immediate flushPendingNavigation() BEFORE final rAF fires
    events.length = 0;
    await runWithFrames(Promise.all([session.next(), session.next(), session.next()]));
    expect(rafQueue.length).toBeGreaterThan(0);

    session.flushPendingNavigation();
    expect(events.filter((item) => item.origin === 'page').at(-1)).toMatchObject({
      spineIndex: 1,
      pageIndex: 3,
      origin: 'page',
    });

    session.destroy();
  });

  it('preserves internal link returnTarget, Kavita XPath output, highlight annotations, and sandboxed iframe policy', async () => {
    const { book, sections } = createRealRenditionBook([
      { href: 'chapter-1.xhtml', paragraphs: 20 },
      { href: 'chapter-2.xhtml', paragraphs: 20 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const events: Array<{
      location: ReaderLocation;
      origin: ReaderLocationOrigin;
      returnTarget: ReaderLinkReturnTarget | undefined;
    }> = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location, origin, returnTarget) => events.push({ location, origin, returnTarget }),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const initialLocation = events[0]!.location;
    expect(initialLocation.xpath).toMatch(/^\/\/body\/DocFragment\[1\]\/body\/p\[\d+\]$/);

    // Verify iframe stays sandboxed without allow-scripts
    const iframe = viewport.querySelector('iframe');
    expect(iframe?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-scripts');

    // Verify post-theme SVG highlight underlays integrate cleanly with untrimmed CFIs
    const rendition = (
      session as unknown as {
        rendition: Rendition;
      }
    ).rendition;
    const activeContents = (
      rendition as unknown as { getContents: () => EpubContents[] }
    ).getContents()[0]!;
    const highlightSpy = vi.spyOn(rendition.annotations, 'highlight');
    const para0Text = activeContents.document.getElementById('para-0')!.firstChild as Text;
    const firstWordMatch = para0Text.data.match(/\S+/)!;
    const highlightRange = activeContents.document.createRange();
    highlightRange.setStart(para0Text, firstWordMatch.index!);
    highlightRange.setEnd(para0Text, firstWordMatch.index! + firstWordMatch[0].length);
    const highlightCfi = activeContents.cfiFromRange(highlightRange);
    session.updateHighlights([{ cfi: highlightCfi }]);
    expect(highlightSpy).not.toHaveBeenCalled();
    const highlightGroup = viewport.querySelector<SVGGElement>(
      'svg.turnleaf-highlight-layer g.turnleaf-highlight',
    );
    expect(highlightGroup?.dataset.epubcfi).toBe(highlightCfi);
    expect(highlightGroup?.querySelectorAll('rect').length).toBeGreaterThan(0);
    const para0Entry = layoutRegistry.get(para0Text)!;
    para0Entry.words[0]!.rect = { left: 24, right: 96, top: 28, bottom: 56 };
    session.applyAppearance({ ...defaultAppearance, fontSize: 28 });
    await settleQueueAndFrames();
    expect(
      viewport
        .querySelector('svg.turnleaf-highlight-layer g.turnleaf-highlight rect')
        ?.getAttribute('y'),
    ).toBe('28');

    // Click an internal link inside chapter 1 jumping to chapter 2 and verify 'link' origin + returnTarget
    const anchor = sections[0]!.doc.createElement('a');
    anchor.setAttribute('href', 'chapter-2.xhtml');
    anchor.textContent = 'Jump to Chapter 2';
    sections[0]!.doc.getElementById('para-0')!.appendChild(anchor);

    events.length = 0;
    const clickEvent = new sections[0]!.doc.defaultView!.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(clickEvent, 'target', { value: anchor });
    (rendition as unknown as { emit: (type: string, ...args: unknown[]) => void }).emit(
      'click',
      clickEvent,
      activeContents,
    );
    await runWithFrames(rendition.display('chapter-2.xhtml'));
    await settleQueueAndFrames();

    const linkEvent = events.find((entry) => entry.origin === 'link');
    expect(linkEvent).toBeDefined();
    expect(linkEvent?.location.spineIndex).toBe(1);
    expect(linkEvent?.returnTarget?.cfi).toBe(initialLocation.cfi);

    session.destroy();
  });

  it('completes cross-chapter next() navigation when Android immersive chrome triggers Stage window resize and ResizeObserver mid-turn', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const PreviousResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class CaptureResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    try {
      const { book } = createRealRenditionBook([
        { href: 'chapter-1.xhtml', paragraphs: 5 },
        { href: 'chapter-2.xhtml', paragraphs: 5 },
      ]);
      activeBookRef.current = book;

      let currentHeight = 843;
      vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, 0, VIEWPORT_WIDTH, currentHeight),
      );

      const session = new ReaderSession('book.epub');
      const events: Array<{ spineIndex: number; origin: ReaderLocationOrigin }> = [];
      await runWithFrames(
        session.open(
          viewport,
          null,
          null,
          null,
          defaultAppearance,
          (location, origin) => events.push({ spineIndex: location.spineIndex, origin }),
          vi.fn(),
        ),
      );
      await settleQueueAndFrames();
      expect(events.at(-1)).toEqual({ spineIndex: 0, origin: 'restore' });
      events.length = 0;

      const rendition = (
        session as unknown as {
          rendition: Rendition & {
            manager: {
              resize: (width?: number, height?: number) => void;
              _stageSize?: { width: number; height: number };
            };
          };
        }
      ).rendition;

      // Start advancing from single-page Chapter 1 to Chapter 2, then fire both Stage window resize (manager.resize()) and ResizeObserver before reportLocation settles
      const nextPromise = session.next();
      currentHeight = 915;
      rendition.manager.resize();
      resizeCallbacks[0]?.(
        [{ contentRect: { width: VIEWPORT_WIDTH, height: 915 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );

      await runWithFrames(nextPromise);
      await settleQueueAndFrames();

      const navEvent = events.find((entry) => entry.origin === 'page');
      expect(navEvent).toEqual({ spineIndex: 1, origin: 'page' });
      expect(events.at(-1)?.spineIndex).toBe(1);
      expect(rendition.manager._stageSize).toEqual({ width: VIEWPORT_WIDTH, height: 915 });

      session.destroy();
    } finally {
      globalThis.ResizeObserver = PreviousResizeObserver;
    }
  });

  it('maps positioned and visually reordered EPUB text nodes to exact visual-order reference CFIs across pages', async () => {
    const cfiBase = '/6/2[sec-reordered]';
    const reorderedMarkup = [
      '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>',
      '  <aside id="positioned-page3-callout">\n      Callout pulled to page three\n  </aside>',
      '  <p id="p0-body">\n      Body paragraph on page one\n  </p>',
      '  <aside id="p1-mid-positioned-page3">\n      Endnote anchored at bottom of page three\n  </aside>',
      '  <div id="p1-reversed-stack">',
      '    <p id="p1-visual-bottom">\n        Footer note visually last on page two\n    </p>',
      '    <div id="p1-reversed-row">',
      '      <span id="p1-row-right">\n          RightBadge omega\n      </span>',
      '      <span id="p1-row-left">\n          LeftHeading alpha\n      </span>',
      '    </div>',
      '  </div>',
      '  <header id="p0-late-visual-top">\n      Running header visually first on page one\n  </header>',
      '</body></html>',
    ].join('\n');

    function assignWordsToBox(
      doc: Document,
      elementId: string,
      pageIndex: number,
      leftInPage: number,
      top: number,
    ): void {
      const el = doc.getElementById(elementId);
      const textNode = el?.firstChild as Text | null;
      if (!textNode) throw new Error(`Missing text node for #${elementId}`);
      const matches = [...textNode.data.matchAll(/\S+/g)];
      const words = matches.map((match, idx) => {
        const left = pageIndex * VIEWPORT_WIDTH + leftInPage + idx * 48;
        const right = left + 42;
        return {
          start: match.index!,
          end: match.index! + match[0].length,
          rect: { left, right, top, bottom: top + 20 },
        };
      });
      layoutRegistry.set(textNode, {
        words,
        union: {
          left: Math.min(...words.map((w) => w.rect.left)),
          right: Math.max(...words.map((w) => w.rect.right)),
          top: Math.min(...words.map((w) => w.rect.top)),
          bottom: Math.max(...words.map((w) => w.rect.bottom)),
        },
      });
    }

    function registerReorderedLayouts(doc: Document): void {
      // DOM node 0 positioned onto Page 2 (top)
      assignWordsToBox(doc, 'positioned-page3-callout', 2, 24, 18);
      // DOM node 1 in normal flow on Page 0 (middle)
      assignWordsToBox(doc, 'p0-body', 0, 24, 140);
      // DOM node 2 positioned onto Page 2 (bottom), sitting BEFORE Page 1 nodes in DOM order
      assignWordsToBox(doc, 'p1-mid-positioned-page3', 2, 24, 680);
      // DOM node 3 visually at bottom of Page 1 (flex column-reverse)
      assignWordsToBox(doc, 'p1-visual-bottom', 1, 24, 640);
      // DOM node 4 visually on right side of Page 1's top row (flex row-reverse)
      assignWordsToBox(doc, 'p1-row-right', 1, 220, 20);
      // DOM node 5 visually on left side of Page 1's top row
      assignWordsToBox(doc, 'p1-row-left', 1, 24, 20);
      // DOM node 6 (last in DOM) positioned back at top of Page 0
      assignWordsToBox(doc, 'p0-late-visual-top', 0, 24, 16);
    }

    function computeReferenceVisualPageCfiPair(
      doc: Document,
      base: string,
      pageStart: number,
      pageEnd: number,
    ): { start: string; end: string; startWord: string; endWord: string } {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const visibleWords: Array<{
        range: Range;
        word: string;
        rect: DOMRect;
        domOrder: number;
        wordOrder: number;
      }> = [];
      let domOrder = 0;
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        const textNode = current as Text;
        if (textNode.data.trim().length === 0) continue;
        let wordOrder = 0;
        for (const match of textNode.data.matchAll(/\S+/g)) {
          const range = doc.createRange();
          range.setStart(textNode, match.index!);
          range.setEnd(textNode, match.index! + match[0].length);
          const rect = range.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && rect.left < pageEnd && rect.right > pageStart) {
            visibleWords.push({
              range,
              word: match[0],
              rect,
              domOrder,
              wordOrder,
            });
          }
          wordOrder += 1;
        }
        domOrder += 1;
      }

      const sameLine = (a: DOMRect, b: DOMRect): boolean =>
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.height, b.height) * 0.5;

      const sortedForStart = [...visibleWords].sort((a, b) => {
        if (!sameLine(a.rect, b.rect) && a.rect.top !== b.rect.top) {
          return a.rect.top - b.rect.top;
        }
        return a.rect.left - b.rect.left || a.domOrder - b.domOrder || a.wordOrder - b.wordOrder;
      });

      const sortedForEnd = [...visibleWords].sort((a, b) => {
        if (!sameLine(a.rect, b.rect) && a.rect.bottom !== b.rect.bottom) {
          return a.rect.bottom - b.rect.bottom;
        }
        return a.rect.right - b.rect.right || a.domOrder - b.domOrder || a.wordOrder - b.wordOrder;
      });

      const first = sortedForStart[0]!;
      const last = sortedForEnd[sortedForEnd.length - 1]!;
      const startRange = first.range.cloneRange();
      startRange.collapse(true);
      const endRange = last.range.cloneRange();
      endRange.collapse(false);
      return {
        start: new EpubCFI(startRange, base).toString(),
        end: new EpubCFI(endRange, base).toString(),
        startWord: first.word,
        endWord: last.word,
      };
    }

    const { book, sections } = createRealRenditionBook([
      { href: 'reordered.xhtml', paragraphs: 1 },
    ]);
    const initialDoc = new DOMParser().parseFromString(reorderedMarkup, 'application/xhtml+xml');
    Object.defineProperty(initialDoc, 'defaultView', { value: window, configurable: true });
    registerReorderedLayouts(initialDoc);
    sections[0]!.cfiBase = cfiBase;
    sections[0]!.markup = reorderedMarkup;
    sections[0]!.paragraphCount = 0;
    sections[0]!.totalPages = 3;
    sections[0]!.registerCustomLayouts = registerReorderedLayouts;
    sections[0]!.doc = initialDoc;
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const manager = (
      session as unknown as {
        rendition: {
          manager: {
            mapping: {
              page: (
                contents: EpubContents,
                base: string,
                start: number,
                end: number,
              ) => { start: string; end: string };
              findStart: (root: Node, start: number, end: number) => Range;
              findEnd: (root: Node, start: number, end: number) => Range;
            };
            views: { first: () => { contents: EpubContents } };
          };
        };
      }
    ).rendition.manager;

    const contents = manager.views.first().contents;
    const liveDoc = contents.document;

    const expectedWordsByPage = [
      { startWord: 'Running', endWord: 'one' },
      { startWord: 'LeftHeading', endWord: 'two' },
      { startWord: 'Callout', endWord: 'three' },
    ];

    for (let page = 0; page < 3; page += 1) {
      const pageStart = page * VIEWPORT_WIDTH;
      const pageEnd = (page + 1) * VIEWPORT_WIDTH;
      const reference = computeReferenceVisualPageCfiPair(liveDoc, cfiBase, pageStart, pageEnd);
      expect(reference.startWord).toBe(expectedWordsByPage[page]!.startWord);
      expect(reference.endWord).toBe(expectedWordsByPage[page]!.endWord);

      const mapped = manager.mapping.page(contents, cfiBase, pageStart, pageEnd);
      expect(mapped).toEqual({
        start: reference.start,
        end: reference.end,
      });

      const startRange = manager.mapping.findStart(liveDoc.body, pageStart, pageEnd).cloneRange();
      startRange.collapse(true);
      expect(new EpubCFI(startRange, cfiBase).toString()).toBe(reference.start);

      const endRange = manager.mapping.findEnd(liveDoc.body, pageStart, pageEnd).cloneRange();
      endRange.collapse(false);
      expect(new EpubCFI(endRange, cfiBase).toString()).toBe(reference.end);
    }

    // Verify end-to-end ReaderSession navigation emits the exact visual-order start CFI on every page
    const page0Ref = computeReferenceVisualPageCfiPair(liveDoc, cfiBase, 0, VIEWPORT_WIDTH);
    const page1Ref = computeReferenceVisualPageCfiPair(
      liveDoc,
      cfiBase,
      VIEWPORT_WIDTH,
      VIEWPORT_WIDTH * 2,
    );
    const page2Ref = computeReferenceVisualPageCfiPair(
      liveDoc,
      cfiBase,
      VIEWPORT_WIDTH * 2,
      VIEWPORT_WIDTH * 3,
    );

    expect(reported.at(-1)?.cfi).toBe(page0Ref.start);

    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(reported.at(-1)?.pageIndex).toBe(1);
    expect(reported.at(-1)?.cfi).toBe(page1Ref.start);

    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(reported.at(-1)?.pageIndex).toBe(2);
    expect(reported.at(-1)?.cfi).toBe(page2Ref.start);

    session.destroy();
  });

  it('resolves exact visual start and end CFIs when a positioned block precedes a multi-column straddling paragraph or a tall sidebar outlasts a later DOM sibling', async () => {
    const cfiBase = '/6/2[sec-spanning-positioned]';
    const spanningMarkup = [
      '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>',
      '  <aside id="p0-bottom-footnote">\n      AnchoredFootnote bottomOne\n  </aside>',
      '  <p id="p0-to-p1-spanning">\n      OpeningLead onPageOne ContinuingWrap onPageTwo\n  </p>',
      '  <aside id="p1-tall-left-sidebar">\n      SidebarTop lineOne SidebarBottom visualEndPageTwo\n  </aside>',
      '  <p id="p1-short-right-note">\n      ShortNote midPageTwo\n  </p>',
      '</body></html>',
    ].join('\n');

    function registerSpanningPositionedLayouts(doc: Document): void {
      const setWordRects = (
        elementId: string,
        rects: Array<{ left: number; right: number; top: number; bottom: number }>,
      ) => {
        const el = doc.getElementById(elementId);
        const textNode = el?.firstChild as Text | null;
        if (!textNode) throw new Error(`Missing text node for #${elementId}`);
        const matches = [...textNode.data.matchAll(/\S+/g)];
        const words = matches.map((match, idx) => ({
          start: match.index!,
          end: match.index! + match[0].length,
          rect: rects[idx]!,
        }));
        layoutRegistry.set(textNode, {
          words,
          union: {
            left: Math.min(...words.map((w) => w.rect.left)),
            right: Math.max(...words.map((w) => w.rect.right)),
            top: Math.min(...words.map((w) => w.rect.top)),
            bottom: Math.max(...words.map((w) => w.rect.bottom)),
          },
        });
      };

      // DOM node 0: positioned near bottom of Page 0 (top: 520..540)
      setWordRects('p0-bottom-footnote', [
        { left: 24, right: 140, top: 520, bottom: 540 },
        { left: 148, right: 230, top: 520, bottom: 540 },
      ]);
      // DOM node 1: starts at top of Page 0 (top: 24..44) and wraps onto Page 1 (top: 16..36, bottom: 36)
      setWordRects('p0-to-p1-spanning', [
        { left: 24, right: 120, top: 24, bottom: 44 },
        { left: 128, right: 220, top: 24, bottom: 44 },
        { left: VIEWPORT_WIDTH + 24, right: VIEWPORT_WIDTH + 140, top: 16, bottom: 36 },
        { left: VIEWPORT_WIDTH + 148, right: VIEWPORT_WIDTH + 240, top: 16, bottom: 36 },
      ]);
      // DOM node 2: tall left sidebar on Page 1 extending down to bottom: 740
      setWordRects('p1-tall-left-sidebar', [
        { left: VIEWPORT_WIDTH + 20, right: VIEWPORT_WIDTH + 100, top: 120, bottom: 140 },
        { left: VIEWPORT_WIDTH + 106, right: VIEWPORT_WIDTH + 160, top: 120, bottom: 140 },
        { left: VIEWPORT_WIDTH + 20, right: VIEWPORT_WIDTH + 110, top: 720, bottom: 740 },
        { left: VIEWPORT_WIDTH + 116, right: VIEWPORT_WIDTH + 175, top: 720, bottom: 740 },
      ]);
      // DOM node 3: short note on right side of Page 1 ending at bottom: 200 (above sidebar bottom: 740)
      setWordRects('p1-short-right-note', [
        { left: VIEWPORT_WIDTH + 200, right: VIEWPORT_WIDTH + 280, top: 180, bottom: 200 },
        { left: VIEWPORT_WIDTH + 286, right: VIEWPORT_WIDTH + 365, top: 180, bottom: 200 },
      ]);
    }

    const { book, sections } = createRealRenditionBook([
      { href: 'spanning-positioned.xhtml', paragraphs: 1 },
    ]);
    const initialDoc = new DOMParser().parseFromString(spanningMarkup, 'application/xhtml+xml');
    Object.defineProperty(initialDoc, 'defaultView', { value: window, configurable: true });
    registerSpanningPositionedLayouts(initialDoc);
    sections[0]!.cfiBase = cfiBase;
    sections[0]!.markup = spanningMarkup;
    sections[0]!.paragraphCount = 0;
    sections[0]!.totalPages = 2;
    sections[0]!.registerCustomLayouts = registerSpanningPositionedLayouts;
    sections[0]!.doc = initialDoc;
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const manager = (
      session as unknown as {
        rendition: {
          manager: {
            mapping: {
              page: (
                contents: EpubContents,
                base: string,
                start: number,
                end: number,
              ) => { start: string; end: string };
            };
            views: { first: () => { contents: EpubContents } };
          };
        };
      }
    ).rendition.manager;

    const contents = manager.views.first().contents;
    const liveDoc = contents.document;

    const wordCfi = (elementId: string, wordIdx: number, collapseToStart: boolean): string => {
      const textNode = liveDoc.getElementById(elementId)!.firstChild as Text;
      const match = [...textNode.data.matchAll(/\S+/g)][wordIdx]!;
      const range = liveDoc.createRange();
      range.setStart(textNode, match.index!);
      range.setEnd(textNode, match.index! + match[0].length);
      range.collapse(collapseToStart);
      return new EpubCFI(range, cfiBase).toString();
    };

    // Page 0: visually starts at "OpeningLead" (top: 24) and ends at "bottomOne" (bottom: 540)
    const page0Mapped = manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH);
    expect(page0Mapped).toEqual({
      start: wordCfi('p0-to-p1-spanning', 0, true),
      end: wordCfi('p0-bottom-footnote', 1, false),
    });
    expect(reported.at(-1)?.cfi).toBe(wordCfi('p0-to-p1-spanning', 0, true));

    // Page 1: visually starts at "ContinuingWrap" (top: 16) and ends at "visualEndPageTwo" (bottom: 740)
    const page1Mapped = manager.mapping.page(contents, cfiBase, VIEWPORT_WIDTH, VIEWPORT_WIDTH * 2);
    expect(page1Mapped).toEqual({
      start: wordCfi('p0-to-p1-spanning', 2, true),
      end: wordCfi('p1-tall-left-sidebar', 3, false),
    });

    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(reported.at(-1)?.pageIndex).toBe(1);
    expect(reported.at(-1)?.cfi).toBe(wordCfi('p0-to-p1-spanning', 2, true));

    session.destroy();
  });

  it('rebuilds the visual index when chapter layout changes move unsampled text nodes into view while sampled and existing candidate nodes stay fixed', async () => {
    const cfiBase = '/6/2[sec-unsampled-shift]';
    const unsampledShiftMarkup = [
      '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><style id="chapter-rules">.callout { position: relative; }</style></head><body>',
      '  <p id="node-0-sampled-first">\n      SampledFirst anchorZero\n  </p>',
      '  <aside id="node-1-unsampled-banner" class="callout">\n      MovedBanner unsampledTop\n  </aside>',
      '  <p id="node-2-fixed-p0-end">\n      FixedPageOne candidateEnd\n  </p>',
      '  <p id="node-3-unsampled-caption">\n      ImageCaption unsampledLead\n  </p>',
      '  <p id="node-4-sampled-mid">\n      SampledMiddle anchorFour\n  </p>',
      '  <aside id="node-5-unsampled-footer">\n      MovedFooter unsampledBottom\n  </aside>',
      '  <p id="node-6-fixed-p2-top">\n      FixedPageThree upperSix\n  </p>',
      '  <p id="node-7-fixed-p2-mid">\n      FixedPageThree middleSeven\n  </p>',
      '  <p id="node-8-sampled-last">\n      SampledLast anchorEight\n  </p>',
      '  <figure><img id="chapter-diagram" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Diagram" /></figure>',
      '</body></html>',
    ].join('\n');

    let diagramLoaded = false;

    function cssSheetHasMovedFooterRule(doc: Document): boolean {
      const sheets = doc.styleSheets;
      for (let i = 0; i < sheets.length; i += 1) {
        const rules = sheets[i]?.cssRules;
        if (!rules) continue;
        for (let r = 0; r < rules.length; r += 1) {
          if (rules[r]?.cssText?.includes('#node-5-unsampled-footer')) {
            return true;
          }
        }
      }
      return false;
    }

    function applyChapterLayoutsFromLiveDom(doc: Document): void {
      const assignBox = (elementId: string, pageIndex: number, leftInPage: number, top: number) => {
        const el = doc.getElementById(elementId);
        const textNode = el?.firstChild as Text | null;
        if (!textNode) throw new Error(`Missing text node for #${elementId}`);
        const matches = [...textNode.data.matchAll(/\S+/g)];
        const words = matches.map((match, idx) => {
          const left = pageIndex * VIEWPORT_WIDTH + leftInPage + idx * 96;
          const right = left + 88;
          return {
            start: match.index!,
            end: match.index! + match[0].length,
            rect: { left, right, top, bottom: top + 20 },
          };
        });
        layoutRegistry.set(textNode, {
          words,
          union: {
            left: Math.min(...words.map((w) => w.rect.left)),
            right: Math.max(...words.map((w) => w.rect.right)),
            top: Math.min(...words.map((w) => w.rect.top)),
            bottom: Math.max(...words.map((w) => w.rect.bottom)),
          },
        });
      };

      const bannerMoved =
        doc.getElementById('node-1-unsampled-banner')?.classList.contains('pinned-page-one') ??
        false;
      const footerMoved = cssSheetHasMovedFooterRule(doc);

      // Sampled checkpoints for 9 nodes (indices 0, 2, 4, 6, 8) AND Page 0's initial candidate endpoints (0 and 2) NEVER move!
      assignBox('node-0-sampled-first', 0, 24, 140);
      assignBox('node-1-unsampled-banner', bannerMoved ? 0 : 1, 24, bannerMoved ? 36 : 48);
      assignBox('node-2-fixed-p0-end', 0, 24, 260);
      assignBox('node-3-unsampled-caption', diagramLoaded ? 0 : 1, 24, diagramLoaded ? 12 : 160);
      assignBox('node-4-sampled-mid', 1, 24, 300);
      assignBox('node-5-unsampled-footer', footerMoved ? 0 : 2, 24, footerMoved ? 680 : 680);
      assignBox('node-6-fixed-p2-top', 2, 24, 120);
      assignBox('node-7-fixed-p2-mid', 2, 24, 280);
      assignBox('node-8-sampled-last', 2, 24, 520);
    }

    function computeReferencePageCfiPair(
      doc: Document,
      base: string,
      pageStart: number,
      pageEnd: number,
    ): { start: string; end: string; startWord: string; endWord: string } {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const visibleWords: Array<{
        range: Range;
        word: string;
        rect: DOMRect;
        domOrder: number;
        wordOrder: number;
      }> = [];
      let domOrder = 0;
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current.parentElement?.localName.toLowerCase() === 'style') continue;
        const textNode = current as Text;
        if (textNode.data.trim().length === 0) continue;
        let wordOrder = 0;
        for (const match of textNode.data.matchAll(/\S+/g)) {
          const range = doc.createRange();
          range.setStart(textNode, match.index!);
          range.setEnd(textNode, match.index! + match[0].length);
          const rect = range.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && rect.left < pageEnd && rect.right > pageStart) {
            visibleWords.push({
              range,
              word: match[0],
              rect,
              domOrder,
              wordOrder,
            });
          }
          wordOrder += 1;
        }
        domOrder += 1;
      }

      const sameLine = (a: DOMRect, b: DOMRect): boolean =>
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.height, b.height) * 0.5;

      const sortedForStart = [...visibleWords].sort((a, b) => {
        if (!sameLine(a.rect, b.rect) && a.rect.top !== b.rect.top) {
          return a.rect.top - b.rect.top;
        }
        return a.rect.left - b.rect.left || a.domOrder - b.domOrder || a.wordOrder - b.wordOrder;
      });
      const sortedForEnd = [...visibleWords].sort((a, b) => {
        if (!sameLine(a.rect, b.rect) && a.rect.bottom !== b.rect.bottom) {
          return a.rect.bottom - b.rect.bottom;
        }
        return a.rect.right - b.rect.right || a.domOrder - b.domOrder || a.wordOrder - b.wordOrder;
      });

      const first = sortedForStart[0]!;
      const last = sortedForEnd[sortedForEnd.length - 1]!;
      const startRange = first.range.cloneRange();
      startRange.collapse(true);
      const endRange = last.range.cloneRange();
      endRange.collapse(false);
      return {
        start: new EpubCFI(startRange, base).toString(),
        end: new EpubCFI(endRange, base).toString(),
        startWord: first.word,
        endWord: last.word,
      };
    }

    const { book, sections } = createRealRenditionBook([
      { href: 'unsampled-shift.xhtml', paragraphs: 1 },
    ]);
    const initialDoc = new DOMParser().parseFromString(
      unsampledShiftMarkup,
      'application/xhtml+xml',
    );
    Object.defineProperty(initialDoc, 'defaultView', { value: window, configurable: true });
    applyChapterLayoutsFromLiveDom(initialDoc);
    sections[0]!.cfiBase = cfiBase;
    sections[0]!.markup = unsampledShiftMarkup;
    sections[0]!.paragraphCount = 0;
    sections[0]!.totalPages = 3;
    sections[0]!.registerCustomLayouts = (doc) => {
      applyChapterLayoutsFromLiveDom(doc);
      const img = doc.getElementById('chapter-diagram');
      img?.addEventListener('load', () => {
        diagramLoaded = true;
        applyChapterLayoutsFromLiveDom(doc);
      });
    };
    sections[0]!.doc = initialDoc;
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const manager = (
      session as unknown as {
        rendition: {
          reportLocation: () => Promise<void>;
          manager: {
            mapping: {
              page: (
                contents: EpubContents,
                base: string,
                start: number,
                end: number,
              ) => { start: string; end: string };
              findStart: (root: Node, start: number, end: number) => Range;
              findEnd: (root: Node, start: number, end: number) => Range;
            };
            views: { first: () => { contents: EpubContents } };
          };
        };
      }
    ).rendition.manager;

    const rendition = (
      session as unknown as {
        rendition: {
          reportLocation: () => Promise<void>;
        };
      }
    ).rendition;

    const contents = manager.views.first().contents;
    const liveDoc = contents.document;

    const measureNodeBox = (elementId: string) => {
      const range = liveDoc.createRange();
      range.selectNodeContents(liveDoc.getElementById(elementId)!.firstChild!);
      const rect = range.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    };

    const fixedIds = [
      'node-0-sampled-first',
      'node-2-fixed-p0-end',
      'node-4-sampled-mid',
      'node-6-fixed-p2-top',
      'node-7-fixed-p2-mid',
      'node-8-sampled-last',
    ];
    const baselineFixedBoxes = Object.fromEntries(fixedIds.map((id) => [id, measureNodeBox(id)]));

    // Baseline Page 0: starts at SampledFirst, ends at candidateEnd
    const baselineRef = computeReferencePageCfiPair(liveDoc, cfiBase, 0, VIEWPORT_WIDTH);
    expect(baselineRef.startWord).toBe('SampledFirst');
    expect(baselineRef.endWord).toBe('candidateEnd');
    expect(manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH)).toEqual({
      start: baselineRef.start,
      end: baselineRef.end,
    });

    // 1. Move unsampled node-1 (index 1) from Page 1 into Page 0 via a chapter DOM class change
    liveDoc.getElementById('node-1-unsampled-banner')!.classList.add('pinned-page-one');
    applyChapterLayoutsFromLiveDom(liveDoc);

    // Confirm all sampled nodes and existing Page 0 endpoints remain completely fixed
    expect(Object.fromEntries(fixedIds.map((id) => [id, measureNodeBox(id)]))).toEqual(
      baselineFixedBoxes,
    );

    const afterDomShiftRef = computeReferencePageCfiPair(liveDoc, cfiBase, 0, VIEWPORT_WIDTH);
    expect(afterDomShiftRef.startWord).toBe('MovedBanner');
    expect(afterDomShiftRef.endWord).toBe('candidateEnd');
    expect(manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH)).toEqual({
      start: afterDomShiftRef.start,
      end: afterDomShiftRef.end,
    });
    const startAfterDom = manager.mapping.findStart(liveDoc.body, 0, VIEWPORT_WIDTH).cloneRange();
    startAfterDom.collapse(true);
    expect(new EpubCFI(startAfterDom, cfiBase).toString()).toBe(afterDomShiftRef.start);

    // 2. Move unsampled node-5 (index 5) from Page 2 into Page 0 via a CSSOM insertRule change (zero DOM mutations)
    const chapterStyle = liveDoc.getElementById('chapter-rules') as HTMLStyleElement;
    chapterStyle.sheet!.insertRule(
      '#node-5-unsampled-footer { position: absolute; left: 24px; top: 680px; }',
    );
    applyChapterLayoutsFromLiveDom(liveDoc);
    expect(Object.fromEntries(fixedIds.map((id) => [id, measureNodeBox(id)]))).toEqual(
      baselineFixedBoxes,
    );

    const afterCssomShiftRef = computeReferencePageCfiPair(liveDoc, cfiBase, 0, VIEWPORT_WIDTH);
    expect(afterCssomShiftRef.startWord).toBe('MovedBanner');
    expect(afterCssomShiftRef.endWord).toBe('unsampledBottom');
    expect(manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH)).toEqual({
      start: afterCssomShiftRef.start,
      end: afterCssomShiftRef.end,
    });
    const endAfterCssom = manager.mapping.findEnd(liveDoc.body, 0, VIEWPORT_WIDTH).cloneRange();
    endAfterCssom.collapse(false);
    expect(new EpubCFI(endAfterCssom, cfiBase).toString()).toBe(afterCssomShiftRef.end);

    // 3. Move unsampled node-3 (index 3) from Page 1 into Page 0 via an async chapter image load event (zero DOM/CSSOM mutations)
    const diagramImg = liveDoc.getElementById('chapter-diagram')!;
    diagramImg.dispatchEvent(new liveDoc.defaultView!.Event('load'));
    expect(Object.fromEntries(fixedIds.map((id) => [id, measureNodeBox(id)]))).toEqual(
      baselineFixedBoxes,
    );

    const afterLoadShiftRef = computeReferencePageCfiPair(liveDoc, cfiBase, 0, VIEWPORT_WIDTH);
    expect(afterLoadShiftRef.startWord).toBe('ImageCaption');
    expect(afterLoadShiftRef.endWord).toBe('unsampledBottom');
    expect(manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH)).toEqual({
      start: afterLoadShiftRef.start,
      end: afterLoadShiftRef.end,
    });

    await runWithFrames(rendition.reportLocation());
    await settleQueueAndFrames();
    expect(reported.at(-1)?.cfi).toBe(afterLoadShiftRef.start);

    session.destroy();
  });

  it('retains SectionVisualIndex across link tabindex syncs and paint-only focus events while invalidating on layout focus/tabindex rules, sibling combinators, focus geometry shifts, CSSOM edits, and unreadable cssRules', async () => {
    const cfiBase = '/6/2[sec-focus-cache]';
    const focusMarkup = [
      '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head>',
      '  <style id="publisher-focus-rules">',
      '    a:focus, a:focus-visible, .note-box:focus-within, [tabindex="-1"] {',
      '      outline: 2px solid #0044cc;',
      '      outline-offset: 2px;',
      '      background-color: #eef4ff;',
      '      color: #002266;',
      '      text-decoration: underline;',
      '      box-shadow: 0 0 0 2px #ffffff;',
      '    }',
      '    li:nth-child(2n+1) a:focus { border-color: #0044cc; border-radius: 3px; }',
      '  </style>',
      '</head><body>',
      '  <p id="p0-lead">PageZeroLead openingWords</p>',
      '  <p id="p0-link-wrap"><a id="link-p0" href="#p1-target">PageZeroLink jumpForward</a></p>',
      '  <p id="p0-tail">PageZeroTail closingWords</p>',
      '  <div id="p1-target" class="note-box"><a id="link-p1" href="#p0-lead">PageOneLink jumpBack</a></div>',
      '  <p id="p1-mid">PageOneMid bodyWords</p>',
      '  <p id="p1-end">PageOneEnd finalWords</p>',
      '  <p id="p2-start">PageTwoStart extraWords</p>',
      '  <p id="p2-mid">PageTwoMid moreWords</p>',
      '  <p id="p2-end">PageTwoEnd lastWords</p>',
      '  <img id="decor-img" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" />',
      '</body></html>',
    ].join('\n');

    let shiftPageOneLinkOnFocus = false;

    function applyFocusChapterLayouts(doc: Document): void {
      const assignTextLayout = (
        textNode: Text | null | undefined,
        pageIndex: number,
        leftInPage: number,
        top: number,
      ) => {
        if (!textNode) throw new Error('Missing expected text node');
        const matches = [...textNode.data.matchAll(/\S+/g)];
        const words = matches.map((match, idx) => {
          const left = pageIndex * VIEWPORT_WIDTH + leftInPage + idx * 110;
          const right = left + 96;
          return {
            start: match.index!,
            end: match.index! + match[0].length,
            rect: { left, right, top, bottom: top + 20 },
          };
        });
        const union = {
          left: Math.min(...words.map((w) => w.rect.left)),
          right: Math.max(...words.map((w) => w.rect.right)),
          top: Math.min(...words.map((w) => w.rect.top)),
          bottom: Math.max(...words.map((w) => w.rect.bottom)),
        };
        layoutRegistry.set(textNode, { words, union });
        const parentEl = textNode.parentElement as HTMLElement | null;
        if (parentEl && parentEl.localName === 'a') {
          const domRect = new DOMRect(
            union.left,
            union.top,
            union.right - union.left,
            union.bottom - union.top,
          );
          parentEl.getBoundingClientRect = () => domRect;
          parentEl.getClientRects = () =>
            Object.assign([domRect], {
              item: (idx: number) => (idx === 0 ? domRect : null),
            }) as unknown as DOMRectList;
        }
      };

      assignTextLayout(doc.getElementById('p0-lead')?.firstChild as Text, 0, 24, 60);
      assignTextLayout(doc.getElementById('link-p0')?.firstChild as Text, 0, 24, 140);
      assignTextLayout(doc.getElementById('p0-tail')?.firstChild as Text, 0, 24, 240);
      assignTextLayout(
        doc.getElementById('link-p1')?.firstChild as Text,
        1,
        shiftPageOneLinkOnFocus ? 80 : 24,
        120,
      );
      assignTextLayout(doc.getElementById('p1-mid')?.firstChild as Text, 1, 24, 240);
      assignTextLayout(doc.getElementById('p1-end')?.firstChild as Text, 1, 24, 360);
      assignTextLayout(doc.getElementById('p2-start')?.firstChild as Text, 2, 24, 80);
      assignTextLayout(doc.getElementById('p2-mid')?.firstChild as Text, 2, 24, 220);
      assignTextLayout(doc.getElementById('p2-end')?.firstChild as Text, 2, 24, 380);
    }

    const { book, sections } = createRealRenditionBook([
      { href: 'focus-cache.xhtml', paragraphs: 1 },
    ]);
    const initialDoc = new DOMParser().parseFromString(focusMarkup, 'application/xhtml+xml');
    Object.defineProperty(initialDoc, 'defaultView', { value: window, configurable: true });
    applyFocusChapterLayouts(initialDoc);
    sections[0]!.cfiBase = cfiBase;
    sections[0]!.markup = focusMarkup;
    sections[0]!.paragraphCount = 0;
    sections[0]!.totalPages = 3;
    sections[0]!.registerCustomLayouts = (doc) => {
      applyFocusChapterLayouts(doc);
    };
    sections[0]!.doc = initialDoc;
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    await runWithFrames(
      session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    );
    await settleQueueAndFrames();

    type InternalSession = {
      sectionTextNodeCache: Map<
        Document,
        {
          styleRevision: number;
          imageRevision: number;
          visualIndex: { layoutSignature: string } | null;
          drainMutations: (() => void) | null;
        }
      >;
      rendition: {
        manager: {
          mapping: {
            page: (
              contents: EpubContents,
              base: string,
              start: number,
              end: number,
            ) => { start: string; end: string };
          };
          views: { first: () => { contents: EpubContents } };
        };
      };
    };

    const internal = session as unknown as InternalSession;
    const contents = internal.rendition.manager.views.first().contents;
    const liveDoc = contents.document;
    expect(liveDoc.getElementById('epubjs-inserted-css-turnleaf')).not.toBeNull();

    internal.rendition.manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH);
    const cacheEntry = internal.sectionTextNodeCache.get(liveDoc)!;
    expect(cacheEntry).toBeDefined();
    const initialVisualIndex = cacheEntry.visualIndex;
    expect(initialVisualIndex).not.toBeNull();

    const linkP0 = liveDoc.getElementById('link-p0')!;
    const linkP1 = liveDoc.getElementById('link-p1')!;
    expect(linkP0.getAttribute('tabindex')).toBeNull();
    expect(linkP1.getAttribute('tabindex')).toBe('-1');

    // Spy on body.getElementsByTagName to confirm per-turn layout checks do not scan <img> tags.
    const getElementsSpy = vi.spyOn(liveDoc.body, 'getElementsByTagName');

    // 1. Turning to Page 1 syncs link tabindex attributes (link-p0 -> -1, link-p1 -> restored) WITHOUT clearing visualIndex.
    await runWithFrames(session.next());
    await settleQueueAndFrames();
    expect(linkP0.getAttribute('tabindex')).toBe('-1');
    expect(linkP1.getAttribute('tabindex')).toBeNull();
    expect(cacheEntry.visualIndex).toBe(initialVisualIndex);
    expect(getElementsSpy.mock.calls.some(([tag]) => tag.toLowerCase() === 'img')).toBe(false);
    getElementsSpy.mockRestore();

    // 2. Non-layout focusin and focusout events preserve SectionVisualIndex despite #epubjs-inserted-css-turnleaf and paint-only publisher :focus rules.
    linkP1.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(cacheEntry.visualIndex).toBe(initialVisualIndex);
    linkP1.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: linkP0 }));
    expect(cacheEntry.visualIndex).toBe(initialVisualIndex);

    // 3. Focus event that shifts an unsampled focused node's geometry invalidates SectionVisualIndex even without CSS rules.
    shiftPageOneLinkOnFocus = true;
    applyFocusChapterLayouts(liveDoc);
    linkP1.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(cacheEntry.visualIndex).toBeNull();

    // Rebuild visual index at the new geometry.
    internal.rendition.manager.mapping.page(contents, cfiBase, VIEWPORT_WIDTH, VIEWPORT_WIDTH * 2);
    const rebuiltAfterShift = cacheEntry.visualIndex;
    expect(rebuiltAfterShift).not.toBeNull();

    // 4. Publisher :focus-within rule with a layout declaration invalidates SectionVisualIndex via insertRule AND on subsequent focusin.
    const publisherStyle = liveDoc.getElementById('publisher-focus-rules') as HTMLStyleElement;
    const revBeforeInsert = cacheEntry.styleRevision;
    const ruleIndex = publisherStyle.sheet!.insertRule(
      '.note-box:focus-within { padding-left: 16px; }',
      publisherStyle.sheet!.cssRules.length,
    );
    expect(cacheEntry.styleRevision).toBeGreaterThan(revBeforeInsert);
    expect(cacheEntry.visualIndex).toBeNull();

    internal.rendition.manager.mapping.page(contents, cfiBase, VIEWPORT_WIDTH, VIEWPORT_WIDTH * 2);
    const sigWithPaddingRule = cacheEntry.visualIndex!.layoutSignature;
    linkP1.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(cacheEntry.visualIndex).toBeNull();

    // 5. Replacing a CSSOM rule via deleteRule + insertRule (keeping cssRules.length identical) updates layoutSignature,
    // and sibling-combinator :focus rules still invalidate SectionVisualIndex on focus.
    publisherStyle.sheet!.deleteRule(ruleIndex);
    const siblingRuleIndex = publisherStyle.sheet!.insertRule(
      'a:focus + span { color: #aa0000; }',
      publisherStyle.sheet!.cssRules.length,
    );
    internal.rendition.manager.mapping.page(contents, cfiBase, VIEWPORT_WIDTH, VIEWPORT_WIDTH * 2);
    expect(cacheEntry.visualIndex!.layoutSignature).not.toBe(sigWithPaddingRule);
    linkP1.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(cacheEntry.visualIndex).toBeNull();

    // 6. Publisher [tabindex] layout rule invalidates SectionVisualIndex when tabindex attributes change.
    publisherStyle.sheet!.deleteRule(siblingRuleIndex);
    const tabIndexRuleIdx = publisherStyle.sheet!.insertRule(
      '[tabindex="-1"] { margin-left: 8px; }',
      publisherStyle.sheet!.cssRules.length,
    );
    internal.rendition.manager.mapping.page(contents, cfiBase, VIEWPORT_WIDTH, VIEWPORT_WIDTH * 2);
    expect(cacheEntry.visualIndex).not.toBeNull();
    await runWithFrames(session.previous());
    await settleQueueAndFrames();
    // Note: session.previous() called reportLocation which rebuilt visualIndex AFTER syncContentsVisibleColumnLinks;
    // verify direct tabindex attribute mutation with [tabindex="-1"] layout rule clears visualIndex immediately.
    internal.rendition.manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH);
    expect(cacheEntry.visualIndex).not.toBeNull();
    linkP1.setAttribute('tabindex', '0');
    cacheEntry.drainMutations?.();
    expect(cacheEntry.visualIndex).toBeNull();
    publisherStyle.sheet!.deleteRule(tabIndexRuleIdx);

    // 7. Cross-origin / unreadable sheet.cssRules falls back safely without throwing.
    const crossOriginStyle = liveDoc.createElement('style');
    liveDoc.head.appendChild(crossOriginStyle);
    const unreadableSheet = crossOriginStyle.sheet!;
    Object.defineProperty(unreadableSheet, 'cssRules', {
      configurable: true,
      get() {
        throw new DOMException('Cannot access cross-origin cssRules', 'SecurityError');
      },
    });
    expect(() =>
      internal.rendition.manager.mapping.page(contents, cfiBase, 0, VIEWPORT_WIDTH),
    ).not.toThrow();
    expect(cacheEntry.visualIndex).not.toBeNull();
    linkP0.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(cacheEntry.visualIndex).toBeNull();

    session.destroy();
  });

  it('does not skip the final page of a chapter when fractional scrollLeft or viewport rounding pushes scrollLeft + offsetWidth + delta past scrollWidth', async () => {
    const { book } = createRealRenditionBook([
      { href: 'chapter-1.xhtml', paragraphs: 50 },
      { href: 'chapter-2.xhtml', paragraphs: 20 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const manager = (
      session as unknown as {
        rendition: {
          manager: {
            container: HTMLElement;
            scrollTo: (x: number, y: number, silent?: boolean) => void;
          };
        };
      }
    ).rendition.manager;

    // Move to the second-to-last page (page index 3 of 5, scrollLeft ~ 1200) and simulate
    // fractional Android WebView scrollLeft drift (1200.36px) where
    // scrollLeft + offsetWidth + delta (2000.36) > scrollWidth (2000).
    manager.scrollTo(3 * VIEWPORT_WIDTH + 0.36, 0, true);
    await runWithFrames(session.next());
    await settleQueueAndFrames();

    const lastPageLocation = reported.at(-1)!;
    expect(lastPageLocation.href).toBe('chapter-1.xhtml');
    expect(lastPageLocation.pageIndex).toBe(4);
    expect(lastPageLocation.pageCount).toBe(5);

    // Turning forward from the final page advances cleanly into chapter 2.
    await runWithFrames(session.next());
    await settleQueueAndFrames();

    const nextChapterLocation = reported.at(-1)!;
    expect(nextChapterLocation.href).toBe('chapter-2.xhtml');
    expect(nextChapterLocation.pageIndex).toBe(0);

    session.destroy();
  });

  it('does not skip the final page when container offsetWidth exceeds layout delta by 1px and does not stall on tiny trailing scrollWidth residue', async () => {
    const { book } = createRealRenditionBook([
      { href: 'chapter-1.xhtml', paragraphs: 30 },
      { href: 'chapter-2.xhtml', paragraphs: 20 },
    ]);
    activeBookRef.current = book;

    const session = new ReaderSession('book.epub');
    const reported: ReaderLocation[] = [];
    await runWithFrames(
      session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location) => reported.push(location),
        vi.fn(),
      ),
    );
    await settleQueueAndFrames();

    const manager = (
      session as unknown as {
        rendition: {
          manager: {
            container: HTMLElement;
            scrollTo: (x: number, y: number, silent?: boolean) => void;
          };
        };
      }
    ).rendition.manager;

    // Simulate offsetWidth rounding up by 1px relative to layout.delta (401 vs 400)
    // on a 3-page chapter (scrollWidth = 1200).
    Object.defineProperty(manager.container, 'offsetWidth', {
      configurable: true,
      get: () => VIEWPORT_WIDTH + 1,
    });
    Object.defineProperty(manager.container, 'clientWidth', {
      configurable: true,
      get: () => VIEWPORT_WIDTH,
    });

    // Move to second-to-last page (page index 1 of 3, scrollLeft = 400).
    // Without the guard: 400 + 401 + 400 = 1201 > 1200 -> skips page 3!
    manager.scrollTo(VIEWPORT_WIDTH, 0, true);
    await runWithFrames(session.next());
    await settleQueueAndFrames();

    const lastPageLocation = reported.at(-1)!;
    expect(lastPageLocation.href).toBe('chapter-1.xhtml');
    expect(lastPageLocation.pageIndex).toBe(2);
    expect(lastPageLocation.pageCount).toBe(3);

    // On the final page with 1px of residual scrollWidth, turning forward still enters chapter 2.
    manager.scrollTo(2 * VIEWPORT_WIDTH - 1, 0, true);
    await runWithFrames(session.next());
    await settleQueueAndFrames();

    const nextChapterLocation = reported.at(-1)!;
    expect(nextChapterLocation.href).toBe('chapter-2.xhtml');
    expect(nextChapterLocation.pageIndex).toBe(0);

    session.destroy();
  });

  it('keeps scrolled mode on a vertical axis, preserves spread none, and reframes active views and iframes from 1000px to 320px', async () => {
    const viewportResizeCallbacks: ResizeObserverCallback[] = [];
    const PreviousResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class CaptureResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        if (target === viewport) {
          viewportResizeCallbacks.push(this.callback);
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    const { book } = createRealRenditionBook([
      { href: 'chapter-1.xhtml', paragraphs: 20 },
      { href: 'chapter-2.xhtml', paragraphs: 20 },
    ]);
    activeBookRef.current = book;

    let currentViewportWidth = 1000;
    const currentViewportHeight = 760;
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, currentViewportWidth, currentViewportHeight),
    );

    const session = new ReaderSession('book.epub');
    try {
      await runWithFrames(
        session.open(
          viewport,
          null,
          null,
          null,
          { ...defaultAppearance, fontSize: 18, margin: 24, flow: 'scrolled' },
          vi.fn(),
          vi.fn(),
        ),
      );
      await settleQueueAndFrames();

      expect(session.getAxis()).toBe('vertical');

      const rendition = (
        session as unknown as {
          rendition: {
            settings: { spread?: string };
            manager: {
              container: HTMLElement;
              settings: { spread?: string };
              views: {
                forEach: (
                  cb: (view: {
                    displayed?: boolean;
                    element?: HTMLElement;
                    iframe?: HTMLIFrameElement | null;
                    size?: (w?: number, h?: number) => void;
                    expand?: (force?: boolean) => void;
                  }) => void,
                ) => void;
              };
            };
          };
        }
      ).rendition;

      expect(rendition.settings.spread).toBe('none');
      expect(rendition.manager.settings.spread).toBe('none');
      expect(rendition.manager.container.getAttribute('tabindex')).toBe('0');

      const activeViews: Array<{
        sizeSpy: ReturnType<typeof vi.fn>;
        expandSpy: ReturnType<typeof vi.fn>;
      }> = [];
      rendition.manager.views.forEach((view) => {
        if (view.element) view.element.style.width = '1000px';
        if (view.iframe) view.iframe.style.width = '1000px';
        const origSize = view.size?.bind(view);
        const origExpand = view.expand?.bind(view);
        const sizeSpy = vi.fn((w?: number, h?: number) => origSize?.(w, h));
        const expandSpy = vi.fn((force?: boolean) => origExpand?.(force));
        view.size = sizeSpy;
        view.expand = expandSpy;
        activeViews.push({ sizeSpy, expandSpy });
      });

      // Resize viewport from 1000px down to 320px (WCAG 1.4.10 Reflow width)
      currentViewportWidth = 320;
      expect(viewportResizeCallbacks.length).toBeGreaterThan(0);
      for (const callback of viewportResizeCallbacks) {
        callback(
          [
            {
              target: viewport,
              contentRect: { width: 320, height: currentViewportHeight },
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      }
      await settleQueueAndFrames();

      expect(session.getAxis()).toBe('vertical');
      expect(rendition.settings.spread).toBe('none');
      expect(rendition.manager.settings.spread).toBe('none');

      // Check both any surviving views and newly mounted views match 320px
      for (const tracked of activeViews) {
        if (tracked.sizeSpy.mock.calls.length > 0) {
          expect(tracked.sizeSpy).toHaveBeenCalledWith(320, currentViewportHeight);
          expect(tracked.expandSpy).toHaveBeenCalled();
        }
      }
      rendition.manager.views.forEach((view) => {
        if (view.element) {
          expect(view.element.style.width).toBe('320px');
        }
        if (view.iframe) {
          expect(view.iframe.style.width).toBe('320px');
        }
      });

      // Switching back to paginated removes tabindex from .epub-container
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 18,
        margin: 24,
        flow: 'paginated',
      });
      await settleQueueAndFrames();
      const paginatedContainer = viewport.querySelector<HTMLElement>('.epub-container');
      expect(paginatedContainer?.hasAttribute('tabindex')).toBe(false);
    } finally {
      session.destroy();
      globalThis.ResizeObserver = PreviousResizeObserver;
    }
  });

  it('resolves scrolled keyboard actions and scrolls by line, page, Home, End, repeat, reduced motion, and fallback scrollTop', async () => {
    // Keyboard action resolution in scrolled vs paginated flow
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-line-down');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-line-up');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageDown' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-page-down');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageUp' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-page-up');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-page-down');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ', shiftKey: true }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-page-up');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'Home' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-start');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'End' }), {
        flow: 'scrolled',
      }),
    ).toBe('scroll-end');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        flow: 'scrolled',
      }),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'Home' }), {
        flow: 'paginated',
      }),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'End' }), {
        flow: 'paginated',
      }),
    ).toBeNull();

    const { book } = createRealRenditionBook([{ href: 'chapter-1.xhtml', paragraphs: 20 }]);
    activeBookRef.current = book;

    const originalMatchMedia = window.matchMedia;
    let reducedMotion = false;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const session = new ReaderSession('book.epub');
    try {
      await runWithFrames(
        session.open(
          viewport,
          null,
          null,
          null,
          { ...defaultAppearance, fontSize: 20, lineHeight: 1.6, flow: 'scrolled' },
          vi.fn(),
          vi.fn(),
        ),
      );
      await settleQueueAndFrames();

      const container = viewport.querySelector<HTMLElement>('.epub-container')!;
      expect(container.getAttribute('tabindex')).toBe('0');
      Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
      Object.defineProperty(container, 'scrollHeight', { value: 2000, configurable: true });
      container.scrollTop = 0;

      const scrollToCalls: ScrollToOptions[] = [];
      container.scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
        if (typeof options === 'object' && options !== null) {
          scrollToCalls.push(options);
          if (typeof options.top === 'number') container.scrollTop = options.top;
        } else if (typeof y === 'number') {
          container.scrollTop = y;
        }
      }) as typeof container.scrollTo;

      // Line step: Math.max(40, Math.round(20 * 1.6 * 1.5)) = 48
      expect(session.scrollContinuous('scroll-line-down')).toBe(true);
      expect(container.scrollTop).toBe(48);
      expect(scrollToCalls.at(-1)?.behavior).toBe('smooth');

      // Repeated key press uses behavior: 'auto'
      expect(session.scrollContinuous('scroll-line-down', { repeat: true })).toBe(true);
      expect(container.scrollTop).toBe(96);
      expect(scrollToCalls.at(-1)?.behavior).toBe('auto');

      // Line up
      expect(session.scrollContinuous('scroll-line-up')).toBe(true);
      expect(container.scrollTop).toBe(48);
      expect(scrollToCalls.at(-1)?.behavior).toBe('smooth');

      // Page step: Math.max(120, Math.round(600 * 0.85)) = 510
      expect(session.scrollContinuous('scroll-page-down')).toBe(true);
      expect(container.scrollTop).toBe(558);

      // End jumps to maxTop (2000 - 600 = 1400)
      expect(session.scrollContinuous('scroll-end')).toBe(true);
      expect(container.scrollTop).toBe(1400);
      // Clamped at bottom: further scroll-line-down returns false
      expect(session.scrollContinuous('scroll-line-down', { repeat: true })).toBe(false);
      expect(container.scrollTop).toBe(1400);

      // prefers-reduced-motion: reduce uses behavior: 'auto'
      reducedMotion = true;
      expect(session.scrollContinuous('scroll-start')).toBe(true);
      expect(container.scrollTop).toBe(0);
      expect(scrollToCalls.at(-1)?.behavior).toBe('auto');

      // Fallback when scrollTo throws (e.g. engine lacking ScrollToOptions)
      container.scrollTo = vi.fn(() => {
        throw new TypeError('ScrollToOptions unsupported');
      }) as typeof container.scrollTo;
      expect(session.scrollContinuous('scroll-page-down')).toBe(true);
      expect(container.scrollTop).toBe(510);
    } finally {
      session.destroy();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
