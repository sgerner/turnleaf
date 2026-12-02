export interface EpubMappingLayoutLike {
  width?: number | undefined;
  height?: number | undefined;
  columnWidth?: number | undefined;
  pageWidth?: number | undefined;
}

export interface EpubMappingContentsLike {
  document?: Document | null | undefined;
}

export interface EpubCfiPair {
  start: string;
  end: string;
}

export interface EpubMappingLike {
  layout?: EpubMappingLayoutLike | null | undefined;
  horizontal?: boolean | undefined;
  direction?: string | undefined;
  _dev?: boolean | undefined;
  page: (
    contents: EpubMappingContentsLike,
    cfiBase: string,
    start: number,
    end: number,
  ) => EpubCfiPair | undefined;
  findTextStartRange?: ((node: Node, start: number, end: number) => Range) | undefined;
  findTextEndRange?: ((node: Node, start: number, end: number) => Range) | undefined;
  rangePairToCfiPair?:
    ((cfiBase: string, rangePair: { start: Range; end: Range }) => EpubCfiPair) | undefined;
}

interface ResolvedEpubMappingLike extends EpubMappingLike {
  findTextStartRange: (node: Node, start: number, end: number) => Range;
  findTextEndRange: (node: Node, start: number, end: number) => Range;
  rangePairToCfiPair: (cfiBase: string, rangePair: { start: Range; end: Range }) => EpubCfiPair;
}

export interface EpubMappingManagerLike {
  mapping?: unknown;
}

interface DocumentTextIndex {
  root: HTMLElement;
  nodes: Text[];
  dirty: boolean;
  observer: MutationObserver | null;
  measureRange: Range;
  rtlHasZeroRect: boolean;
}

const HIDDEN_ELEMENT_SELECTOR = '[hidden], template, script, style, noscript, defs, symbol, rp';
const INLINE_DISPLAY_NONE_PATTERN = /(?:^|;)\s*display\s*:\s*none\b/i;

function isZeroRect(rect: DOMRectReadOnly): boolean {
  return rect.left === 0 && rect.right === 0 && rect.top === 0 && rect.bottom === 0;
}

function collectNonEmptyTextNodes(doc: Document, root: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text;
    if (textNode.data.trim().length > 0) {
      nodes.push(textNode);
    }
  }
  return nodes;
}

function ruleListMatchesDisplayNone(rules: CSSRuleList, root: HTMLElement): boolean {
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!rule) continue;
    const styleRule = rule as CSSStyleRule & { cssRules?: CSSRuleList | undefined };
    if (styleRule.style?.display === 'none' && typeof styleRule.selectorText === 'string') {
      try {
        if (root.querySelector(styleRule.selectorText) !== null) {
          return true;
        }
      } catch {
        // Ignore selectors unsupported by querySelector (such as pseudo-elements).
      }
    }
    if (styleRule.cssRules && ruleListMatchesDisplayNone(styleRule.cssRules, root)) {
      return true;
    }
  }
  return false;
}

function hasHiddenElementsInRoot(doc: Document, root: HTMLElement): boolean {
  if (
    doc.documentElement?.hasAttribute('hidden') ||
    root.hasAttribute('hidden') ||
    doc.documentElement?.style?.display === 'none' ||
    root.style?.display === 'none'
  ) {
    return true;
  }
  if (root.querySelector(HIDDEN_ELEMENT_SELECTOR) !== null) {
    return true;
  }
  const styledElements = root.querySelectorAll<HTMLElement | SVGElement>('[style]');
  for (let index = 0; index < styledElements.length; index += 1) {
    const element = styledElements[index];
    if (!element) continue;
    if (
      element.style?.display === 'none' ||
      INLINE_DISPLAY_NONE_PATTERN.test(element.getAttribute('style') ?? '')
    ) {
      return true;
    }
  }
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let index = 0; index < sheets.length; index += 1) {
      const sheet = sheets[index];
      if (!sheet || sheet.disabled) continue;
      const mediaText = sheet.media?.mediaText?.trim().toLowerCase() ?? '';
      if (mediaText === 'not all') continue;
      let rules: CSSRuleList | undefined;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      if (rules && ruleListMatchesDisplayNone(rules, root)) {
        return true;
      }
    }
  }
  return false;
}

function resolveColumnMargin(
  layout: EpubMappingLayoutLike | null | undefined,
  start: number,
  end: number,
  horizontal: boolean,
): number {
  const span = Math.max(0, end - start);
  const layoutDimension = horizontal
    ? Number(layout?.columnWidth || layout?.pageWidth || layout?.width) || 0
    : Number(layout?.height) || 0;
  return Math.max(span, layoutDimension, 1);
}

function matchesPageStart(
  rect: DOMRectReadOnly,
  start: number,
  end: number,
  horizontal: boolean,
  direction: string | undefined,
): boolean {
  if (horizontal && direction === 'ltr') {
    return (rect.left >= start && rect.left <= end) || rect.right > start;
  }
  if (horizontal && direction === 'rtl') {
    return (rect.right <= end && rect.right >= start) || rect.left < end;
  }
  return (rect.top >= start && rect.top <= end) || rect.bottom > start;
}

function resolveMutationObserverCtor(doc: Document): typeof MutationObserver | null {
  if (typeof MutationObserver === 'function') {
    return MutationObserver;
  }
  const viewObserver = doc.defaultView?.MutationObserver;
  return typeof viewObserver === 'function' ? viewObserver : null;
}

export class PageMappingController {
  private readonly documentEntries = new Map<Document, DocumentTextIndex>();
  private readonly patchedMappings = new WeakSet<object>();
  private readonly interceptedManagers = new WeakSet<object>();
  private disposed = false;

  installOnManager(manager: EpubMappingManagerLike | null | undefined): void {
    if (this.disposed || !manager || typeof manager !== 'object') return;
    if (this.interceptedManagers.has(manager)) {
      if (manager.mapping && typeof manager.mapping === 'object') {
        this.patchMapping(manager.mapping);
      }
      return;
    }
    this.interceptedManagers.add(manager);

    const descriptor = Object.getOwnPropertyDescriptor(manager, 'mapping');
    if (descriptor && descriptor.configurable === false) {
      this.patchMapping(manager.mapping);
      return;
    }

    let currentMapping = this.patchMapping(
      descriptor?.get ? descriptor.get.call(manager) : manager.mapping,
    );

    Object.defineProperty(manager, 'mapping', {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get: () => {
        const raw = descriptor?.get ? descriptor.get.call(manager) : currentMapping;
        return this.disposed ? raw : this.patchMapping(raw);
      },
      set: (next: unknown) => {
        const patched = this.disposed ? next : this.patchMapping(next);
        if (descriptor?.set) {
          descriptor.set.call(manager, patched);
        } else {
          currentMapping = patched;
        }
      },
    });
  }

  patchMapping<T>(candidate: T): T {
    if (this.disposed || !candidate || typeof candidate !== 'object') {
      return candidate;
    }
    const mapping = candidate as unknown as Partial<EpubMappingLike> & object;
    if (typeof mapping.page !== 'function' || this.patchedMappings.has(mapping)) {
      return candidate;
    }
    this.patchedMappings.add(mapping);
    const originalPage = mapping.page;
    const isDisposed = (): boolean => this.disposed;
    const mapPage = this.mapPage.bind(this);

    mapping.page = function patchedMappingPage(
      this: EpubMappingLike,
      contents: EpubMappingContentsLike,
      cfiBase: string,
      start: number,
      end: number,
    ): EpubCfiPair | undefined {
      if (
        isDisposed() ||
        this._dev === true ||
        typeof this.findTextStartRange !== 'function' ||
        typeof this.findTextEndRange !== 'function' ||
        typeof this.rangePairToCfiPair !== 'function'
      ) {
        return originalPage.call(this, contents, cfiBase, start, end);
      }
      return mapPage(this as ResolvedEpubMappingLike, contents, cfiBase, start, end);
    };

    return candidate;
  }

  disconnectDocument(doc: Document | null | undefined): void {
    if (!doc) return;
    const entry = this.documentEntries.get(doc);
    if (!entry) return;
    entry.observer?.disconnect();
    entry.observer = null;
    this.documentEntries.delete(doc);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.documentEntries.values()) {
      entry.observer?.disconnect();
      entry.observer = null;
    }
    this.documentEntries.clear();
  }

  private observeRoot(
    doc: Document,
    root: HTMLElement,
    entry: DocumentTextIndex,
  ): MutationObserver | null {
    const ObserverCtor = resolveMutationObserverCtor(doc);
    if (!ObserverCtor) return null;
    const observer = new ObserverCtor(() => {
      entry.dirty = true;
      entry.rtlHasZeroRect = false;
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return observer;
  }

  private getDocumentIndex(doc: Document, root: HTMLElement): DocumentTextIndex {
    const existing = this.documentEntries.get(doc);
    if (existing) {
      if (existing.root !== root) {
        existing.observer?.disconnect();
        existing.root = root;
        existing.dirty = true;
        existing.rtlHasZeroRect = false;
        existing.observer = this.observeRoot(doc, root, existing);
      } else if (existing.observer === null) {
        existing.dirty = true;
        existing.rtlHasZeroRect = false;
      } else if (existing.observer.takeRecords().length > 0) {
        existing.dirty = true;
        existing.rtlHasZeroRect = false;
      }
      if (existing.dirty) {
        existing.nodes = collectNonEmptyTextNodes(doc, root);
        existing.dirty = false;
      }
      return existing;
    }

    const created: DocumentTextIndex = {
      root,
      nodes: collectNonEmptyTextNodes(doc, root),
      dirty: false,
      observer: null,
      measureRange: doc.createRange(),
      rtlHasZeroRect: false,
    };
    created.observer = this.observeRoot(doc, root, created);
    this.documentEntries.set(doc, created);
    return created;
  }

  private mapPage(
    mapping: ResolvedEpubMappingLike,
    contents: EpubMappingContentsLike,
    cfiBase: string,
    start: number,
    end: number,
  ): EpubCfiPair | undefined {
    const doc = contents?.document;
    const root = doc?.body;
    if (!doc || !root) {
      return undefined;
    }

    const entry = this.getDocumentIndex(doc, root);
    const { nodes, measureRange } = entry;
    if (nodes.length === 0) {
      return mapping.rangePairToCfiPair(cfiBase, {
        start: mapping.findTextStartRange(root, start, end),
        end: mapping.findTextEndRange(root, start, end),
      });
    }

    const horizontal = Boolean(mapping.horizontal);
    const direction = mapping.direction;
    const margin = resolveColumnMargin(mapping.layout, start, end, horizontal);
    const measuredRects = new Map<number, DOMRectReadOnly>();

    const measureIndex = (index: number): DOMRectReadOnly => {
      const cached = measuredRects.get(index);
      if (cached !== undefined) return cached;
      const node = nodes[index]!;
      measureRange.selectNodeContents(node);
      const rect = measureRange.getBoundingClientRect();
      measuredRects.set(index, rect);
      return rect;
    };

    try {
      const searchStart = this.findLowerBoundIndex(
        entry,
        doc,
        root,
        measureIndex,
        start,
        end,
        margin,
        horizontal,
        direction,
      );

      let startIdx = nodes.length;
      let startNode: Node = nodes[nodes.length - 1]!;
      for (let index = searchStart; index < nodes.length; index += 1) {
        const rect = measureIndex(index);
        if (matchesPageStart(rect, start, end, horizontal, direction)) {
          startIdx = index;
          startNode = nodes[index]!;
          break;
        }
      }

      const endScanStart = end - start >= 1 ? startIdx : 0;
      let prev: Node = endScanStart > 0 ? nodes[endScanStart - 1]! : root;
      let endNode: Node | null = null;

      for (let index = endScanStart; index < nodes.length; index += 1) {
        const node = nodes[index]!;
        const rect = measureIndex(index);
        if (horizontal && direction === 'ltr') {
          const left = Math.round(rect.left);
          const right = Math.round(rect.right);
          if (left > end && prev) {
            endNode = prev;
            break;
          }
          if (right > end) {
            endNode = node;
            break;
          }
        } else if (horizontal && direction === 'rtl') {
          const left = Math.round(rect.left);
          const right = Math.round(rect.right);
          if (right < start && prev) {
            endNode = prev;
            break;
          }
          if (left < start) {
            endNode = node;
            break;
          }
        } else {
          const top = Math.round(rect.top);
          const bottom = Math.round(rect.bottom);
          if (top > end && prev) {
            endNode = prev;
            break;
          }
          if (bottom > end) {
            endNode = node;
            break;
          }
        }
        prev = node;
      }

      const resolvedEndNode = endNode ?? prev;
      const startRange = mapping.findTextStartRange(startNode, start, end);
      const endRange = mapping.findTextEndRange(resolvedEndNode, start, end);
      return mapping.rangePairToCfiPair(cfiBase, {
        start: startRange,
        end: endRange,
      });
    } finally {
      try {
        measureRange.setStart(root, 0);
        measureRange.collapse(true);
      } catch {
        // Ignore range reset failures if the document is unloading.
      }
    }
  }

  private findLowerBoundIndex(
    entry: DocumentTextIndex,
    doc: Document,
    root: HTMLElement,
    measureIndex: (index: number) => DOMRectReadOnly,
    start: number,
    end: number,
    margin: number,
    horizontal: boolean,
    direction: string | undefined,
  ): number {
    const count = entry.nodes.length;
    if (count <= 1) return 0;

    if (horizontal && direction === 'rtl') {
      if (entry.rtlHasZeroRect || hasHiddenElementsInRoot(doc, root)) {
        return 0;
      }
      const threshold = end + margin;
      const firstRect = measureIndex(0);
      if (isZeroRect(firstRect)) {
        entry.rtlHasZeroRect = true;
        return 0;
      }
      if (firstRect.left < threshold) {
        return 0;
      }

      let lo = 1;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const rect = measureIndex(mid);
        if (isZeroRect(rect)) {
          entry.rtlHasZeroRect = true;
          return 0;
        }
        if (rect.left >= threshold) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    }

    if (horizontal && direction !== 'ltr') {
      // Non-ltr/non-rtl horizontal fallback delegates to vertical predicate in Mapping.findStart.
      const threshold = start - margin;
      if (threshold <= 0) return 0;
      return this.binarySearchAscending(count, measureIndex, threshold, false);
    }

    const threshold = start - margin;
    if (threshold <= 0) return 0;
    return this.binarySearchAscending(count, measureIndex, threshold, horizontal);
  }

  private binarySearchAscending(
    count: number,
    measureIndex: (index: number) => DOMRectReadOnly,
    threshold: number,
    horizontal: boolean,
  ): number {
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      let rect = measureIndex(mid);
      if (isZeroRect(rect)) {
        let probe = mid + 1;
        while (probe < hi) {
          rect = measureIndex(probe);
          if (!isZeroRect(rect)) break;
          probe += 1;
        }
        if (probe >= hi) {
          hi = mid;
          continue;
        }
        const trailing = horizontal ? rect.right : rect.bottom;
        if (trailing <= threshold) {
          lo = probe + 1;
        } else {
          hi = mid;
        }
        continue;
      }
      const trailing = horizontal ? rect.right : rect.bottom;
      if (trailing <= threshold) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}

export function createPageMappingController(): PageMappingController {
  return new PageMappingController();
}

export function patchPageMapping<T>(
  mapping: T,
  controller: PageMappingController = createPageMappingController(),
): T {
  return controller.patchMapping(mapping);
}
