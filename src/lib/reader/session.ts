import ePub, { type Book, type Contents, type Location, type Rendition } from 'epubjs';
import type { RenditionOptions } from 'epubjs/types/rendition';
import type { Appearance, ReadingMode } from './appearance';
import { resolveReaderPalette, type ResolvedReaderPalette } from './color-contrast';
import {
  normalizeReaderSearchQuery,
  searchSectionDocument,
  type ReaderSearchResult,
} from './search';
import { parseKavitaXPath, resolveContentXPath, toKavitaXPath } from './kavita-xpath';
import {
  createSpineHrefLookup,
  matchSpineHref,
  resolveDisplayHref,
  resolveTocHref,
  type TocItem,
} from './toc';

export type { TocItem } from './toc';

export interface ReaderLocation {
  cfi: string;
  xpath: string | null;
  href: string;
  percentage: number;
  spineIndex: number;
  pageIndex: number;
  pageCount: number;
}

export type ReaderLinkReturnTarget = Pick<ReaderLocation, 'cfi' | 'href'>;

export type ReaderLocationOrigin = 'link' | 'navigation' | 'restore';

export interface ReaderSelection {
  cfi: string;
  text: string;
}

export type ReaderKeyboardAction = 'next' | 'previous' | 'clear-selection' | null;
export type ReaderReadingDirection = 'ltr' | 'rtl';
export type ReaderTapZone = 'previous' | 'center' | 'next';

const POINTER_DRAG_SLOP_PX = 10;
const SWIPE_MIN_DISTANCE_PX = 16;
const SWIPE_DIRECTION_RATIO = 1.5;
const SWIPE_MAX_DURATION_MS = 600;
const TOUCH_CLICK_SUPPRESS_MS = 400;

export function resolveReaderSwipeAction(
  deltaX: number,
  deltaY: number,
  elapsedMs: number,
  direction: ReaderReadingDirection = 'ltr',
): 'previous' | 'next' | null {
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (
    absX < SWIPE_MIN_DISTANCE_PX ||
    absX <= SWIPE_DIRECTION_RATIO * absY ||
    elapsedMs < 0 ||
    elapsedMs > SWIPE_MAX_DURATION_MS
  ) {
    return null;
  }
  if (direction === 'rtl') {
    return deltaX > 0 ? 'next' : 'previous';
  }
  return deltaX < 0 ? 'next' : 'previous';
}

export function resolveReaderTapZone(
  xRatio: number,
  yRatio: number,
  direction: ReaderReadingDirection = 'ltr',
): ReaderTapZone {
  const inlineRatio = direction === 'rtl' ? 1 - xRatio : xRatio;
  if (inlineRatio < 0.25) return 'previous';
  if (inlineRatio <= 0.58 && yRatio <= 0.65) return 'center';
  return 'next';
}

export function resolveReaderKeyboardAction(
  event: KeyboardEvent,
  options: { hasOpenPanel?: boolean; hasSelection?: boolean } = {},
): ReaderKeyboardAction {
  if (event.defaultPrevented) return null;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (options.hasOpenPanel) return null;
  if (event.key === 'Escape') {
    return options.hasSelection ? 'clear-selection' : null;
  }
  const target = event.target as Element | null;
  if (target?.closest?.('button, a, input, select, textarea, [contenteditable="true"]')) {
    return null;
  }
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') return 'previous';
  if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') return 'next';
  return null;
}

interface SpineSection {
  href: string;
  index: number;
  document?: Document | undefined;
  contents?: Element | undefined;
  load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
  cfiFromRange: (range: Range) => string;
  unload: () => void;
}

interface EpubTocItem {
  label: string;
  href: string;
  subitems?: EpubTocItem[];
}

const TURNLEAF_STYLE_ID = 'epubjs-inserted-css-turnleaf';

type PaginatedRenditionOptions = RenditionOptions & {
  gap?: number;
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SELECTION_DEBOUNCE_MS = 120;

interface EpubRuntimeContents {
  document: Document;
  window: Window;
  sectionIndex?: number;
  range: (cfi: string, ignoreClass?: string) => Range | null;
  cfiFromRange: (range: Range, ignoreClass?: string) => string;
  resizeCheck?: () => void;
  removeSelectionListeners?: () => void;
  selectionEndTimeout?: ReturnType<typeof setTimeout> | undefined;
}

interface EpubHighlightView {
  index?: number;
  displayed?: boolean;
  section?: { index?: number };
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: EpubRuntimeContents;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
}

interface ActiveHighlightViewState {
  sectionIndex: number | null;
  overlay: SVGSVGElement | null;
  contents: Contents | null;
  onResize: (() => void) | null;
}

function parseCfiSectionIndex(cfi: string): number | null {
  const trimmed = cfi.trim();
  if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(8, -1);
  const chapterPart = inner.split('!')[0] ?? '';
  const stepPart = chapterPart.split(':')[0] ?? '';
  const steps = stepPart.split('/').filter(Boolean);
  const spineStep = steps[1];
  if (!spineStep) return null;
  const stepNumber = Number.parseInt(spineStep, 10);
  if (!Number.isFinite(stepNumber) || stepNumber <= 0) return null;
  return stepNumber % 2 === 0 ? stepNumber / 2 - 1 : (stepNumber - 1) / 2;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function filterClientRects(rects: DOMRect[]): DOMRect[] {
  const nonEmpty = rects.filter((rect) => rect.width > 0 && rect.height > 0);
  return nonEmpty.filter(
    (box, boxIndex) =>
      !nonEmpty.some(
        (other, otherIndex) =>
          otherIndex !== boxIndex &&
          box.left >= other.left &&
          box.right <= other.right &&
          box.top >= other.top &&
          box.bottom <= other.bottom &&
          (otherIndex < boxIndex ||
            box.left > other.left ||
            box.right < other.right ||
            box.top > other.top ||
            box.bottom < other.bottom),
      ),
  );
}

function disableEpubSelectionListeners(contents: EpubRuntimeContents): void {
  if (contents.selectionEndTimeout !== undefined) {
    clearTimeout(contents.selectionEndTimeout);
    contents.selectionEndTimeout = undefined;
  }
  contents.removeSelectionListeners?.();
}

interface ContentReadiness {
  promise: Promise<void>;
  resolve: () => void;
}

interface ExpandableContents {
  resizeCheck?: (() => void) | undefined;
}

interface ExpandableView {
  contents?: Contents | undefined;
  displayed?: boolean | undefined;
  display?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  destroy?: ((...args: unknown[]) => unknown) | undefined;
  expand?: ((force?: boolean) => void) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface RenditionViewCollection {
  forEach?: ((callback: (view: ExpandableView) => void) => void) | undefined;
}

interface ExpandableRendition {
  q?: unknown;
  displaying?:
    | {
        promise?: Promise<unknown> | undefined;
        resolve?: ((value?: unknown) => void) | undefined;
        reject?: ((reason?: unknown) => void) | undefined;
      }
    | undefined;
  manager?:
    | {
        rendered?: boolean | undefined;
        clear?: ((...args: unknown[]) => unknown) | undefined;
        createView?: ((...args: unknown[]) => ExpandableView) | undefined;
      }
    | undefined;
  views?: (() => RenditionViewCollection | null | undefined) | undefined;
}

const ABORTED_VIEW_DISPLAY = 'TurnleafViewDisplayAborted';

function createAbortedViewDisplayError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = ABORTED_VIEW_DISPLAY;
  return error;
}

function isAbortedViewDisplayError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_VIEW_DISPLAY;
}
type EpubReferenceKind = 'link' | 'resource' | 'stylesheet';

const RESOURCE_ATTRIBUTES = new Set([
  'action',
  'background',
  'cite',
  'data',
  'formaction',
  'href',
  'longdesc',
  'manifest',
  'poster',
  'src',
  'xlink:href',
]);

const SAFE_DATA_IMAGE = /^data:image\/(?:gif|jpe?g|png|webp|avif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_DATA_STYLESHEET = /^data:text\/css(?:;charset=[^;,]+)?(?:;base64)?,/i;
const AUTHOR_COLOR_PROPERTIES = new Set(['color', 'background', 'background-color']);
const DESCENDANT_COLOR_RESET_SELECTOR =
  ':where(body *:not(a):not(a *):not(svg):not(svg *):not(img):not(video):not(canvas))';
const PASSAGE_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';
const FOCUSABLE_LINK_SELECTOR = 'a[href], area[href]';
const SAVED_TABINDEX_ATTR = 'data-turnleaf-tabindex';
const VIEWPORT_RECT_EPSILON = 0.5;
const SKIPPED_TEXT_PARENTS = new Set([
  'defs',
  'desc',
  'noscript',
  'script',
  'style',
  'template',
  'title',
]);

interface EpubCfiPair {
  start: string;
  end: string;
}

interface EpubMappingLike {
  layout?: EpubLayoutLike;
  horizontal?: boolean;
  direction?: string;
  page: (
    contents: Contents,
    cfiBase: string,
    start: number,
    end: number,
  ) => EpubCfiPair | undefined;
  findStart?: (root: Node, start: number, end: number) => Range;
  findEnd?: (root: Node, start: number, end: number) => Range;
  findTextStartRange?: (node: Node, start: number, end: number) => Range;
  findTextEndRange?: (node: Node, start: number, end: number) => Range;
  splitTextNodeIntoRanges?: (node: Node, splitter?: string) => Range[];
  rangePairToCfiPair: (cfiBase: string, rangePair: { start: Range; end: Range }) => EpubCfiPair;
}

interface EpubLayoutLike {
  gap?: number;
  columnWidth?: number;
  pageWidth?: number;
  delta?: number;
  props?: { gap?: number };
  format?: (contents: Contents, section?: unknown, axis?: string) => unknown;
}

interface EpubViewLike {
  contents?: Contents;
  section?: unknown;
  axis?: string;
  displayed?: boolean;
  iframe?: HTMLIFrameElement;
  pane?: { render?: () => void };
  expand?: (force?: boolean) => void;
}

interface EpubViewsCollectionLike {
  forEach?: (callback: (view: EpubViewLike | undefined) => void) => void;
}

interface EpubManagerLike {
  stage?: { size?: () => { width: number; height: number } };
  _stageSize?: { width: number; height: number };
  isPaginated?: boolean;
  settings?: { axis?: string; direction?: string };
  layout?: EpubLayoutLike;
  mapping?: EpubMappingLike;
  views?: EpubViewsCollectionLike;
  location?: unknown;
  currentLocation?: () => unknown;
  paginatedLocation?: () => unknown;
  scrolledLocation?: () => unknown;
  updateLayout?: () => void;
  setLayout?: (layout: EpubLayoutLike) => void;
  updateAxis?: (axis: string, forceUpdate?: boolean) => void;
  resize?: (width?: number, height?: number, epubcfi?: string) => void;
}

interface VisualTextNodeEntry {
  node: Text;
  domIndex: number;
  rect: DOMRect;
  axisStart: number;
  axisEnd: number;
}

interface SectionVisualIndex {
  horizontal: boolean;
  direction: string;
  pageSpan: number;
  layoutSignature: string;
  entries: VisualTextNodeEntry[];
  sortedEntries: VisualTextNodeEntry[];
  sortedAxisStarts: Float64Array;
  sortedAxisEnds: Float64Array;
  prefixMaxEnds: Float64Array;
  isDomMonotone: boolean;
}

interface CachedSectionTextNodes {
  root: Element;
  nodes: Text[];
  nodesDirty: boolean;
  visualIndex: SectionVisualIndex | null;
  drainMutations: (() => void) | null;
  cleanup: (() => void) | null;
}

interface VisualWordCandidate {
  range: Range;
  rect: DOMRect;
  axisStart: number;
  axisEnd: number;
  domIndex: number;
  wordIndex: number;
}

interface AppliedLayoutState {
  stageWidth: number;
  stageHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  appearanceKey: string;
}

interface PendingReportEntry {
  id: number;
  turnSequence: number;
}

function isZeroRect(rect: DOMRect): boolean {
  return (
    rect.width === 0 &&
    rect.height === 0 &&
    rect.left === 0 &&
    rect.right === 0 &&
    rect.top === 0 &&
    rect.bottom === 0
  );
}

function measureTextNodeRect(node: Text, probeRange: Range): DOMRect {
  probeRange.selectNodeContents(node);
  return probeRange.getBoundingClientRect();
}

function rectsApproximatelyEqual(a: DOMRect, b: DOMRect): boolean {
  return (
    Math.abs(a.left - b.left) <= 0.5 &&
    Math.abs(a.right - b.right) <= 0.5 &&
    Math.abs(a.top - b.top) <= 0.5 &&
    Math.abs(a.bottom - b.bottom) <= 0.5
  );
}

function areRectsOnSameVisualLine(a: DOMRect, b: DOMRect): boolean {
  const minHeight = Math.min(a.height, b.height);
  if (minHeight <= 0) {
    return Math.abs(a.top - b.top) <= 1;
  }
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlap > minHeight * 0.5;
}

function projectAxisInterval(
  rect: DOMRect,
  horizontal: boolean,
  direction: string,
): { axisStart: number; axisEnd: number } {
  if (!horizontal) {
    return { axisStart: rect.top, axisEnd: rect.bottom };
  }
  if (direction === 'rtl') {
    return { axisStart: -rect.right, axisEnd: -rect.left };
  }
  return { axisStart: rect.left, axisEnd: rect.right };
}

function projectQueryInterval(
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
): { queryStart: number; queryEnd: number } {
  if (horizontal && direction === 'rtl') {
    return { queryStart: -end, queryEnd: -start };
  }
  return { queryStart: start, queryEnd: end };
}

function lowerBoundFloat64(values: Float64Array, predicate: (value: number) => boolean): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (predicate(values[mid]!)) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}

function compareVisualWordStart(
  a: VisualWordCandidate,
  b: VisualWordCandidate,
  horizontal: boolean,
  direction: string,
): number {
  if (horizontal) {
    if (!areRectsOnSameVisualLine(a.rect, b.rect) && a.rect.top !== b.rect.top) {
      return a.rect.top - b.rect.top;
    }
    if (a.axisStart !== b.axisStart) return a.axisStart - b.axisStart;
    if (a.rect.top !== b.rect.top) return a.rect.top - b.rect.top;
  } else {
    if (a.axisStart !== b.axisStart) return a.axisStart - b.axisStart;
    const inlineDiff =
      direction === 'rtl' ? b.rect.right - a.rect.right : a.rect.left - b.rect.left;
    if (inlineDiff !== 0) return inlineDiff;
  }
  return a.domIndex - b.domIndex || a.wordIndex - b.wordIndex;
}

function compareVisualWordEnd(
  a: VisualWordCandidate,
  b: VisualWordCandidate,
  horizontal: boolean,
  direction: string,
): number {
  if (horizontal) {
    if (!areRectsOnSameVisualLine(a.rect, b.rect)) {
      if (a.rect.bottom !== b.rect.bottom) return a.rect.bottom - b.rect.bottom;
      if (a.rect.top !== b.rect.top) return a.rect.top - b.rect.top;
    }
    if (a.axisEnd !== b.axisEnd) return a.axisEnd - b.axisEnd;
    if (a.rect.bottom !== b.rect.bottom) return a.rect.bottom - b.rect.bottom;
  } else {
    if (a.axisEnd !== b.axisEnd) return a.axisEnd - b.axisEnd;
    const inlineDiff =
      direction === 'rtl' ? b.rect.left - a.rect.left : a.rect.right - b.rect.right;
    if (inlineDiff !== 0) return inlineDiff;
  }
  return a.domIndex - b.domIndex || a.wordIndex - b.wordIndex;
}

function measureFirstWordRect(node: Text, probeRange: Range): DOMRect {
  const match = /\S+/.exec(node.data);
  if (!match) return measureTextNodeRect(node, probeRange);
  probeRange.setStart(node, match.index);
  probeRange.setEnd(node, match.index + match[0].length);
  return probeRange.getBoundingClientRect();
}

function fnv1aUpdateString(hash: number, value: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function fnv1aUpdateNumber(hash: number, value: number): number {
  const normalized = Number.isFinite(value) ? Math.round(value * 2) : 0;
  let h = (hash ^ (normalized & 0xffff)) >>> 0;
  h = Math.imul(h, 0x01000193) >>> 0;
  h = (h ^ ((normalized >>> 16) & 0xffff)) >>> 0;
  return Math.imul(h, 0x01000193) >>> 0;
}

function appendCssRulesHash(hash: number, rules: CSSRuleList | undefined | null): number {
  if (!rules) return hash;
  let h = fnv1aUpdateNumber(hash, rules.length);
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    h = fnv1aUpdateString(h, rule.cssText ?? '');
  }
  return h;
}

function documentStylesMentionTabIndex(doc: Document): boolean {
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (!sheet) continue;
      try {
        const rules = sheet.cssRules;
        for (let r = 0; r < rules.length; r += 1) {
          if (rules[r]?.cssText?.toLowerCase().includes('tabindex')) return true;
        }
      } catch {
        return true;
      }
    }
  }
  const styleElements = doc.getElementsByTagName('style');
  for (let i = 0; i < styleElements.length; i += 1) {
    if (styleElements[i]?.textContent?.toLowerCase().includes('tabindex')) return true;
  }
  return false;
}

function hasRunningDocumentAnimations(doc: Document): boolean {
  const animatable = doc as Document & {
    getAnimations?: (() => Array<{ playState?: string }>) | undefined;
  };
  if (typeof animatable.getAnimations !== 'function') return false;
  try {
    return animatable.getAnimations().some((animation) => animation?.playState === 'running');
  } catch {
    return false;
  }
}

function captureDocumentLayoutSignature(doc: Document, root: Element): string {
  let hash = 0x811c9dc5;
  const docEl = doc.documentElement as HTMLElement | null;
  const rootEl = root as HTMLElement;
  if (docEl) {
    hash = fnv1aUpdateNumber(hash, docEl.clientWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.clientHeight || 0);
    hash = fnv1aUpdateNumber(hash, docEl.scrollWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.scrollHeight || 0);
    hash = fnv1aUpdateNumber(hash, docEl.offsetWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.offsetHeight || 0);
  }
  hash = fnv1aUpdateNumber(hash, rootEl.clientWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.clientHeight || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.scrollWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.scrollHeight || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.offsetWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.offsetHeight || 0);

  const win = doc.defaultView;
  if (win) {
    hash = fnv1aUpdateNumber(hash, win.innerWidth || 0);
    hash = fnv1aUpdateNumber(hash, win.innerHeight || 0);
    hash = fnv1aUpdateNumber(hash, (win.devicePixelRatio || 1) * 100);
    hash = fnv1aUpdateString(hash, win.location?.hash ?? '');
  }

  const fonts = (doc as Document & { fonts?: { status?: string; size?: number } }).fonts;
  if (fonts) {
    hash = fnv1aUpdateString(hash, fonts.status ?? '');
    hash = fnv1aUpdateNumber(hash, fonts.size ?? 0);
  }

  const sheets = doc.styleSheets;
  if (sheets) {
    hash = fnv1aUpdateNumber(hash, sheets.length);
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (!sheet) continue;
      hash = fnv1aUpdateNumber(hash, sheet.disabled ? 1 : 0);
      hash = fnv1aUpdateString(hash, sheet.media?.mediaText ?? '');
      try {
        hash = appendCssRulesHash(hash, sheet.cssRules);
      } catch {
        const ownerText = (sheet.ownerNode as Element | null)?.textContent ?? '';
        hash = fnv1aUpdateString(hash, ownerText);
      }
    }
  }

  const images = root.getElementsByTagName('img');
  hash = fnv1aUpdateNumber(hash, images.length);
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i]!;
    hash = fnv1aUpdateNumber(hash, img.complete ? 1 : 0);
    hash = fnv1aUpdateNumber(hash, img.naturalWidth || 0);
    hash = fnv1aUpdateNumber(hash, img.naturalHeight || 0);
    hash = fnv1aUpdateNumber(hash, img.width || 0);
    hash = fnv1aUpdateNumber(hash, img.height || 0);
  }

  return hash.toString(36);
}

function collectEligibleSectionTextNodes(doc: Document, root: Element): Text[] {
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const element = node as Element;
        if (
          SKIPPED_TEXT_PARENTS.has(element.localName.toLowerCase()) ||
          element.hasAttribute('hidden')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return (node as Text).data.trim().length > 0
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    nodes.push(current as Text);
  }
  return nodes;
}

function buildSectionVisualIndex(
  nodes: Text[],
  horizontal: boolean,
  direction: string,
  pageSpan: number,
  layoutSignature: string,
  probeRange: Range,
): SectionVisualIndex {
  const entries: VisualTextNodeEntry[] = [];
  for (let domIndex = 0; domIndex < nodes.length; domIndex += 1) {
    const node = nodes[domIndex]!;
    const rect = measureTextNodeRect(node, probeRange);
    if (isZeroRect(rect)) continue;
    const { axisStart, axisEnd } = projectAxisInterval(rect, horizontal, direction);
    entries.push({ node, domIndex, rect, axisStart, axisEnd });
  }

  let isDomMonotone = true;
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1]!;
    const curr = entries[i]!;
    if (pageSpan > 0) {
      const prevStartCol = Math.floor((prev.axisStart + 0.5) / pageSpan);
      const prevEndCol = Math.floor(Math.max(prev.axisStart, prev.axisEnd - 0.5) / pageSpan);
      const currStartCol = Math.floor((curr.axisStart + 0.5) / pageSpan);
      const currEndCol = Math.floor(Math.max(curr.axisStart, curr.axisEnd - 0.5) / pageSpan);
      if (
        currStartCol < prevStartCol ||
        currEndCol < prevEndCol ||
        currStartCol < prevEndCol ||
        (horizontal && currStartCol <= prevEndCol && curr.rect.bottom <= prev.rect.top)
      ) {
        isDomMonotone = false;
        break;
      }
      if (
        prevStartCol === prevEndCol &&
        currStartCol === currEndCol &&
        prevStartCol === currStartCol
      ) {
        if (horizontal) {
          if (areRectsOnSameVisualLine(prev.rect, curr.rect)) {
            if (
              curr.axisStart < prev.axisEnd - 0.5 ||
              Math.abs(curr.rect.bottom - prev.rect.bottom) >
                Math.max(prev.rect.height, curr.rect.height) * 0.5 + 2
            ) {
              isDomMonotone = false;
              break;
            }
          } else if (curr.rect.top < prev.rect.bottom - 0.5) {
            isDomMonotone = false;
            break;
          }
        } else if (curr.axisStart < prev.axisEnd - 0.5) {
          isDomMonotone = false;
          break;
        }
      } else if (
        prevStartCol === prevEndCol &&
        prevEndCol === currStartCol &&
        currEndCol > currStartCol
      ) {
        const currFirstWordRect = measureFirstWordRect(curr.node, probeRange);
        if (!isZeroRect(currFirstWordRect)) {
          if (horizontal) {
            if (areRectsOnSameVisualLine(prev.rect, currFirstWordRect)) {
              const currFirstAxis = projectAxisInterval(currFirstWordRect, horizontal, direction);
              if (currFirstAxis.axisStart < prev.axisEnd - 0.5) {
                isDomMonotone = false;
                break;
              }
            } else if (currFirstWordRect.top < prev.rect.bottom - 0.5) {
              isDomMonotone = false;
              break;
            }
          } else {
            const currFirstAxis = projectAxisInterval(currFirstWordRect, horizontal, direction);
            if (currFirstAxis.axisStart < prev.axisEnd - 0.5) {
              isDomMonotone = false;
              break;
            }
          }
        }
      }
    } else {
      if (curr.axisStart < prev.axisEnd - 0.5) {
        isDomMonotone = false;
        break;
      }
      if (horizontal && !areRectsOnSameVisualLine(prev.rect, curr.rect)) {
        if (curr.rect.top < prev.rect.bottom - 0.5) {
          isDomMonotone = false;
          break;
        }
      }
    }
  }

  const sortedEntries = [...entries].sort(
    (a, b) => a.axisStart - b.axisStart || a.domIndex - b.domIndex,
  );
  const count = sortedEntries.length;
  const sortedAxisStarts = new Float64Array(count);
  const sortedAxisEnds = new Float64Array(count);
  const prefixMaxEnds = new Float64Array(count);
  let runningMaxEnd = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const entry = sortedEntries[i]!;
    sortedAxisStarts[i] = entry.axisStart;
    sortedAxisEnds[i] = entry.axisEnd;
    if (entry.axisEnd > runningMaxEnd) {
      runningMaxEnd = entry.axisEnd;
    }
    prefixMaxEnds[i] = runningMaxEnd;
  }

  return {
    horizontal,
    direction,
    pageSpan,
    layoutSignature,
    entries,
    sortedEntries,
    sortedAxisStarts,
    sortedAxisEnds,
    prefixMaxEnds,
    isDomMonotone,
  };
}

function splitUntrimmedTextNodeIntoRanges(node: Node, splitter?: string): Range[] {
  const doc = node.ownerDocument;
  if (!doc) return [];
  if (node.nodeType !== Node.TEXT_NODE) {
    const range = doc.createRange();
    range.selectNodeContents(node);
    return [range];
  }

  const text = node.textContent ?? '';
  const ranges: Range[] = [];

  if (splitter === undefined) {
    const wordPattern = /\S+/g;
    let match: RegExpExecArray | null;
    while ((match = wordPattern.exec(text)) !== null) {
      const range = doc.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
    }
  } else if (splitter.length > 0) {
    let pos = text.indexOf(splitter);
    if (pos === -1) {
      const range = doc.createRange();
      range.selectNodeContents(node);
      return [range];
    }
    let segmentStart = 0;
    while (pos !== -1) {
      if (pos > segmentStart) {
        const range = doc.createRange();
        range.setStart(node, segmentStart);
        range.setEnd(node, pos);
        ranges.push(range);
      }
      segmentStart = pos + splitter.length;
      pos = text.indexOf(splitter, segmentStart);
    }
    if (segmentStart < text.length) {
      const range = doc.createRange();
      range.setStart(node, segmentStart);
      range.setEnd(node, text.length);
      ranges.push(range);
    }
  }

  if (ranges.length === 0) {
    const range = doc.createRange();
    range.selectNodeContents(node);
    return [range];
  }
  return ranges;
}

function lowerBoundRanges(ranges: Range[], predicate: (rect: DOMRect) => boolean): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (predicate(ranges[mid]!.getBoundingClientRect())) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}

function findTextStartRangeBinary(
  node: Node,
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
  splitter?: string,
): Range {
  const ranges = splitUntrimmedTextNodeIntoRanges(node, splitter);
  if (ranges.length <= 1) return ranges[0]!;

  if (horizontal && direction === 'ltr') {
    const idx = lowerBoundRanges(ranges, (rect) => rect.left >= start);
    if (idx < ranges.length) return ranges[idx]!;
    const last = ranges[ranges.length - 1]!;
    return last.getBoundingClientRect().right > start ? last : ranges[0]!;
  }
  if (horizontal && direction === 'rtl') {
    const idx = lowerBoundRanges(ranges, (rect) => rect.right <= end);
    return idx < ranges.length ? ranges[idx]! : ranges[0]!;
  }
  const idx = lowerBoundRanges(ranges, (rect) => rect.top >= start);
  return idx < ranges.length ? ranges[idx]! : ranges[0]!;
}

function findTextEndRangeBinary(
  node: Node,
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
  splitter?: string,
): Range {
  const ranges = splitUntrimmedTextNodeIntoRanges(node, splitter);
  if (ranges.length <= 1) return ranges[0]!;

  if (horizontal && direction === 'ltr') {
    const idx = lowerBoundRanges(ranges, (rect) =>
      end > start ? rect.left >= end : rect.left > end,
    );
    return ranges[Math.max(0, idx - 1)]!;
  }
  if (horizontal && direction === 'rtl') {
    const idx = lowerBoundRanges(ranges, (rect) =>
      end > start ? rect.right <= start : rect.right < start,
    );
    return ranges[Math.max(0, idx - 1)]!;
  }
  const idx = lowerBoundRanges(ranges, (rect) => (end > start ? rect.top >= end : rect.top > end));
  return ranges[Math.max(0, idx - 1)]!;
}

function normalizePassageText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function mergeCfiRange(startCfi: string, endCfi?: string | null): string {
  if (!endCfi || startCfi === endCfi) return startCfi;
  if (
    !startCfi.startsWith('epubcfi(') ||
    !startCfi.endsWith(')') ||
    !endCfi.startsWith('epubcfi(') ||
    !endCfi.endsWith(')')
  ) {
    return startCfi;
  }
  const startParts = startCfi.slice(8, -1).split('!');
  const endParts = endCfi.slice(8, -1).split('!');
  if (startParts.length !== 2 || endParts.length !== 2) return startCfi;
  const [startBase, startPath] = startParts;
  const [endBase, endPath] = endParts;
  if (
    !startBase ||
    startBase !== endBase ||
    !startPath ||
    !endPath ||
    startPath.includes(',') ||
    endPath.includes(',')
  ) {
    return startCfi;
  }
  const startSteps = startPath.split('/').filter(Boolean);
  const endSteps = endPath.split('/').filter(Boolean);
  if (startSteps.length === 0 || endSteps.length === 0) return startCfi;
  let commonLength = 0;
  while (
    commonLength < startSteps.length - 1 &&
    commonLength < endSteps.length - 1 &&
    startSteps[commonLength] === endSteps[commonLength]
  ) {
    commonLength += 1;
  }
  const common = commonLength > 0 ? `/${startSteps.slice(0, commonLength).join('/')}` : '';
  const startRel = `/${startSteps.slice(commonLength).join('/')}`;
  const endRel = `/${endSteps.slice(commonLength).join('/')}`;
  return `epubcfi(${startBase}!${common},${startRel},${endRel})`;
}

function hasUnsafeControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

function decodedReference(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || hasUnsafeControl(trimmed)) return null;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return hasUnsafeControl(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function isSafeEpubReference(value: string, kind: EpubReferenceKind): boolean {
  const decoded = decodedReference(value);
  if (!decoded) return false;
  if (decoded.startsWith('#')) return true;
  if (kind === 'resource' && SAFE_DATA_IMAGE.test(decoded)) return true;
  if (kind === 'stylesheet' && SAFE_DATA_STYLESHEET.test(decoded)) return true;
  if (kind !== 'link' && decoded.toLowerCase().startsWith('blob:')) return true;
  if (/^[a-z][a-z\d+.-]*:/i.test(decoded)) return false;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return false;
  return true;
}

function sanitizeSrcset(value: string): string | null {
  const candidates = value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const match = candidate.match(/^(\S+)(?:\s+(.+))?$/);
      if (!match?.[1] || !isSafeEpubReference(match[1], 'resource')) return null;
      return match[2] ? `${match[1]} ${match[2]}` : match[1];
    })
    .filter((candidate): candidate is string => candidate !== null);
  return candidates.length ? candidates.join(', ') : null;
}

function skipCssComment(input: string, start: number): number {
  const end = input.indexOf('*/', start + 2);
  return end === -1 ? input.length : end + 2;
}

function skipCssQuoted(input: string, start: number): number {
  const quote = input[start];
  let index = start + 1;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) return index + 1;
    index += 1;
  }
  return input.length;
}

function skipCssWhitespaceAndComments(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const ch = input[index]!;
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    break;
  }
  return index;
}

function scanCssSegmentEnd(input: string, start: number): number {
  let index = start;
  let parenDepth = 0;
  while (index < input.length) {
    const ch = input[index]!;
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    if (ch === "'" || ch === '"') {
      index = skipCssQuoted(input, index);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      index += 1;
      continue;
    }
    if (parenDepth === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      return index;
    }
    index += 1;
  }
  return input.length;
}

function stripTrailingImportant(value: string): string {
  type ValueSpan = {
    kind: 'ws' | 'comment' | 'bang' | 'ident' | 'other';
    start: number;
    end: number;
  };
  const spans: ValueSpan[] = [];
  let index = 0;
  while (index < value.length) {
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      const start = index;
      while (index < value.length && /\s/.test(value[index]!)) index += 1;
      spans.push({ kind: 'ws', start, end: index });
      continue;
    }
    if (ch === '/' && value[index + 1] === '*') {
      const end = skipCssComment(value, index);
      spans.push({ kind: 'comment', start: index, end });
      index = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipCssQuoted(value, index);
      spans.push({ kind: 'other', start: index, end });
      index = end;
      continue;
    }
    if (ch === '!') {
      spans.push({ kind: 'bang', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (/[a-z]/i.test(ch)) {
      const start = index;
      while (index < value.length && /[a-z0-9_-]/i.test(value[index]!)) index += 1;
      spans.push({ kind: 'ident', start, end: index });
      continue;
    }
    spans.push({ kind: 'other', start: index, end: index + 1 });
    index += 1;
  }

  let endIdx = spans.length - 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const identSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (
    !identSpan ||
    identSpan.kind !== 'ident' ||
    value.slice(identSpan.start, identSpan.end).toLowerCase() !== 'important'
  ) {
    return value;
  }
  endIdx -= 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const bangSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (!bangSpan || bangSpan.kind !== 'bang') {
    return value;
  }

  let cut = bangSpan.start;
  while (cut > 0 && /\s/.test(value[cut - 1]!)) {
    cut -= 1;
  }
  return value.slice(0, cut);
}

function stripImportantColorDeclarations(css: string): string {
  const out: string[] = [];
  let index = 0;
  let atDeclarationStart = true;

  while (index < css.length) {
    if (atDeclarationStart) {
      const propStart = skipCssWhitespaceAndComments(css, index);
      let propEnd = propStart;
      while (propEnd < css.length && /[a-z0-9_-]/i.test(css[propEnd]!)) {
        propEnd += 1;
      }
      if (propEnd > propStart) {
        const colonIdx = skipCssWhitespaceAndComments(css, propEnd);
        if (css[colonIdx] === ':' && css[colonIdx + 1] !== ':') {
          const delimIdx = scanCssSegmentEnd(css, colonIdx + 1);
          if (css[delimIdx] === '{') {
            out.push(css.slice(index, delimIdx + 1));
            index = delimIdx + 1;
            atDeclarationStart = true;
            continue;
          }
          const propName = css.slice(propStart, propEnd).toLowerCase();
          const rawValue = css.slice(colonIdx + 1, delimIdx);
          const cleanedValue = AUTHOR_COLOR_PROPERTIES.has(propName)
            ? stripTrailingImportant(rawValue)
            : rawValue;
          out.push(css.slice(index, colonIdx + 1), cleanedValue);
          if (delimIdx < css.length) {
            out.push(css[delimIdx]!);
            index = delimIdx + 1;
          } else {
            index = delimIdx;
          }
          atDeclarationStart = true;
          continue;
        }
      }
    }

    const delimIdx = scanCssSegmentEnd(css, index);
    if (delimIdx < css.length) {
      out.push(css.slice(index, delimIdx + 1));
      index = delimIdx + 1;
      atDeclarationStart = true;
    } else {
      out.push(css.slice(index));
      index = css.length;
    }
  }

  return out.join('');
}

function sanitizeCss(value: string): string {
  const withoutRemoteImports = value.replace(
    /@import\s+(?:url\(\s*)?(?:'[^']*'|"[^"]*"|[^;\s)]+)\s*\)?\s*;?/gi,
    (statement) => {
      const match = statement.match(/(?:url\(\s*)?(['"]?)([^'"\s)]+)\1\s*\)?/i);
      return match?.[2] && isSafeEpubReference(match[2], 'resource') ? statement : '';
    },
  );
  const withoutUnsafeUrls = withoutRemoteImports.replace(
    /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
    (whole, _quote: string, url: string) => (isSafeEpubReference(url, 'resource') ? whole : 'none'),
  );
  return stripImportantColorDeclarations(withoutUnsafeUrls);
}

function isLocalContentUrl(value: string, document: Document): boolean {
  try {
    const url = new URL(value, document.baseURI);
    if (['blob:', 'file:', 'capacitor:', 'ionic:'].includes(url.protocol)) return true;
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function decodeDataStylesheet(value: string): string | null {
  if (!SAFE_DATA_STYLESHEET.test(value)) return null;
  const separator = value.indexOf(',');
  const metadata = value.slice(0, separator).toLowerCase();
  const body = value.slice(separator + 1);
  try {
    if (metadata.endsWith(';base64')) return atob(body);
    return decodeURIComponent(body);
  } catch {
    return null;
  }
}

type StylesheetCache = Map<string, Promise<string | null>>;

async function loadLocalStylesheet(url: URL, cache: StylesheetCache): Promise<string | null> {
  const key = url.href;
  const existing = cache.get(key);
  if (existing) return existing;
  const request = fetch(url)
    .then(async (response) => (response.ok ? sanitizeCss(await response.text()) : null))
    .catch(() => null);
  if (cache.size >= 32) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, request);
  const stylesheet = await request;
  if (stylesheet === null && cache.get(key) === request) cache.delete(key);
  return stylesheet;
}

async function sanitizeStylesheets(document: Document, cache: StylesheetCache): Promise<void> {
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[href]')].filter((link) =>
    (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet'),
  );
  await Promise.all(
    links.map(async (link) => {
      const href = link.getAttribute('href') ?? '';
      const style = document.createElement('style');
      link.replaceWith(style);
      const embedded = decodeDataStylesheet(href);
      const stylesheet = embedded
        ? sanitizeCss(embedded)
        : isLocalContentUrl(href, document)
          ? await loadLocalStylesheet(new URL(href, document.baseURI), cache)
          : null;
      if (stylesheet) style.textContent = stylesheet;
      else style.remove();
    }),
  );
}

function installEpubContentPolicy(document: Document): void {
  const head =
    document.head ??
    document.documentElement.insertBefore(
      document.createElement('head'),
      document.documentElement.firstChild,
    );
  const policy = document.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute(
    'content',
    [
      "default-src 'none'",
      "base-uri 'self'",
      "connect-src 'none'",
      "font-src 'self' data: blob:",
      "frame-src 'none'",
      "img-src 'self' data: blob:",
      "manifest-src 'none'",
      "media-src 'self' data: blob:",
      "object-src 'none'",
      "script-src 'none'",
      "style-src 'self' 'unsafe-inline' data: blob:",
      "worker-src 'none'",
    ].join('; '),
  );
  head.prepend(policy);
}

function isSafeBaseReference(value: string, document: Document): boolean {
  const decoded = decodedReference(value);
  if (!decoded) return false;
  if (!/^[a-z][a-z\d+.-]*:/i.test(decoded)) {
    return !decoded.startsWith('/') && !decoded.startsWith('\\');
  }
  return isLocalContentUrl(decoded, document);
}

export async function sanitizeEpubDocument(
  document: Document,
  stylesheetCache: StylesheetCache = new Map(),
): Promise<void> {
  document.querySelectorAll('base').forEach((base) => {
    const href = base.getAttribute('href') ?? '';
    if (!isSafeBaseReference(href, document)) base.remove();
  });
  document
    .querySelectorAll('script, iframe, object, embed, form, meta[http-equiv]')
    .forEach((node) => node.remove());

  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'ping') {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'srcset' || name === 'imagesrcset') {
        const safeSrcset = sanitizeSrcset(attribute.value);
        if (safeSrcset) element.setAttribute(attribute.name, safeSrcset);
        else element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'style') {
        const safeStyle = sanitizeCss(attribute.value);
        if (safeStyle) element.setAttribute(attribute.name, safeStyle);
        else element.removeAttribute(attribute.name);
        continue;
      }
      if (element.localName === 'base' && name === 'href') continue;
      if (!RESOURCE_ATTRIBUTES.has(name)) continue;
      const isStylesheet =
        name === 'href' &&
        element.localName === 'link' &&
        (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet');
      const kind =
        name === 'href' && ['a', 'area'].includes(element.localName)
          ? 'link'
          : isStylesheet
            ? 'stylesheet'
            : 'resource';
      if (!isSafeEpubReference(attribute.value, kind)) element.removeAttribute(attribute.name);
    }
  });

  document.querySelectorAll('style').forEach((style) => {
    if ((style.getAttribute('id') ?? '').startsWith('epubjs-inserted-css-')) return;
    const current = style.textContent;
    if (!current) return;
    style.textContent = sanitizeCss(current);
  });
  await sanitizeStylesheets(document, stylesheetCache);
  installEpubContentPolicy(document);
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly contentReadiness = new WeakMap<Contents, ContentReadiness>();
  private readonly pendingViewWaits = new Set<() => void>();
  private resizeRevision = 0;
  private activeInitialDisplay = false;
  private initialDisplayTarget: string | null = null;
  private rendition: Rendition | null = null;
  private relocated: ((location: Location) => void) | null = null;
  private contentClick: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentTouchStart: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentTouchMove: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentTouchEnd: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentMouseDown: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentMouseMove: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentMouseUp: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private keyboardNavigation: ((event: KeyboardEvent) => void) | null = null;
  private touchGesture: {
    identifier: number | null;
    startX: number;
    startY: number;
    maxTravel: number;
    startWallTime: number;
    startEventTime: number | null;
    aborted: boolean;
  } | null = null;
  private mouseGesture: {
    startX: number;
    startY: number;
    maxTravel: number;
    aborted: boolean;
  } | null = null;
  private selectionActive = false;
  private suppressClickUntil = 0;
  private cancelMouseClickUntil = 0;
  private readonly suppressedClicks = new WeakSet<object>();
  private current: Location | null = null;
  private spine: {
    sections: SpineSection[];
    indexes: Map<string, number>;
    hrefs: Map<string, string>;
  } | null = null;
  private locationGeneration = 0;
  private turnSequence = 0;
  private resolvedTurnSequence = 0;
  private queuedReportTurnSequence = 0;
  private pageTurnTargetSequence = 0;
  private nextReportId = 0;
  private readonly inFlightTurnSequences: number[] = [];
  private readonly pendingReports: PendingReportEntry[] = [];
  private userNavigationStartCfi: string | null = null;
  private lastReportedUserCfi: string | null = null;
  private userNavigationOrigin: ReaderLocationOrigin = 'navigation';
  private pendingLinkReturnTarget: ReaderLinkReturnTarget | null = null;
  private readonly paletteCache = new Map<string, ResolvedReaderPalette>();
  private themeCss = '';
  private reflowPending = false;
  private appearance: Appearance | null = null;
  private appliedLayoutState: AppliedLayoutState | null = null;
  private highlightStyleKey: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private pendingViewportResize: { width: number; height: number } | null = null;
  private pendingManagerResize = false;
  private viewportTarget: HTMLElement | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private syncingColumnLinksDepth = 0;
  private aligningFocusTarget: Element | null = null;
  private startedListener: (() => void) | null = null;
  private renderedListener:
    ((section?: { index?: number }, view?: EpubHighlightView) => void) | null = null;
  private removedListener: ((section?: unknown, view?: EpubHighlightView) => void) | null = null;
  private resizedListener: ((size?: { width?: number; height?: number }) => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private readonly sectionTextNodeCache = new Map<Document, CachedSectionTextNodes>();
  private readonly patchedManagers = new WeakSet<object>();
  private readonly patchedLayouts = new WeakSet<object>();
  private readonly patchedMappings = new WeakSet<object>();
  private readonly patchedContents = new WeakSet<Contents>();
  private readonly patchedRenditions = new WeakSet<object>();
  private highlightsBySection = new Map<number, string[]>();
  private appliedThemeKey: string | null = null;
  private readonly activeViews = new Map<EpubHighlightView, ActiveHighlightViewState>();
  private readonly resizingViews = new Set<EpubHighlightView>();
  private readonly pendingSelectionCancels = new Set<() => void>();
  private readonly unloadedContents = new WeakSet<Contents>();
  private readonly contentsFrames = new WeakMap<Contents, Node>();
  private onLocation:
    | ((
        location: ReaderLocation,
        origin: ReaderLocationOrigin,
        returnTarget?: ReaderLinkReturnTarget,
      ) => void)
    | null = null;

  private readonly handleContainerScroll = (): void => {
    const container = this.epubContainer;
    if (!container) return;
    if (this.isProgrammaticScrollAllowed()) {
      this.lockedScrollLeft = container.scrollLeft;
      return;
    }
    if (container.scrollLeft !== this.lockedScrollLeft) {
      container.scrollLeft = this.lockedScrollLeft;
    }
  };

  constructor(private readonly bookUrl: string) {
    this.book = ePub(bookUrl);
  }

  async open(
    target: HTMLElement,
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    appearance: Appearance,
    onLocation: (
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) => void,
    onTap: (zone: 'previous' | 'center' | 'next') => void,
    onSelection?: (selection: ReaderSelection | null) => void,
    onKeyboardNavigation?: (event: KeyboardEvent) => void,
  ): Promise<void> {
    this.viewportTarget = target;
    this.rendition = (
      this.book as Book & {
        renderTo: (element: Element | string, options?: PaginatedRenditionOptions) => Rendition;
      }
    ).renderTo(target, {
      width: '100%',
      height: '100%',
      gap: 0,
      manager: 'default',
      flow: 'paginated',
      spread: 'none',
      resizeOnOrientationChange: true,
      allowScriptedContent: false,
    });
    this.observeViewport(target);
    this.bindEpubContainer();
    this.installRenditionHooks();
    this.startedListener = () => this.installRenditionHooks();
    this.rendition.on('started', this.startedListener);
    this.rendition.hooks.content.register((contents: Contents) => this.prepareContents(contents));
    if (!this.unloadedHookRegistered && this.rendition.hooks.unloaded?.register) {
      this.unloadedHookRegistered = true;
      this.rendition.hooks.unloaded.register((view: EpubHighlightView | undefined) => {
        this.disposeHighlightView(view);
      });
    }
    if (onSelection) {
      this.rendition.hooks.content.register((contents: Contents) => {
        if (!this.isContentsAlive(contents)) return;
        const frame = contents.window?.frameElement as Node | null | undefined;
        if (frame) this.contentsFrames.set(contents, frame);
        disableEpubSelectionListeners(contents as unknown as EpubRuntimeContents);
        this.registerContentFocusAndLinks(contents);
        let timer: ReturnType<typeof setTimeout> | null = null;
        let disposed = false;
        let tabKeyActive = false;
        let blurredByTab = false;
        let tabResetTimer: ReturnType<typeof setTimeout> | null = null;

        const cancelTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        const clearTabTimer = () => {
          if (tabResetTimer !== null) {
            clearTimeout(tabResetTimer);
            tabResetTimer = null;
          }
        };
        const clearBlurGuard = () => {
          clearTabTimer();
          tabKeyActive = false;
          blurredByTab = false;
        };
        const cancelPending = () => {
          cancelTimer();
          clearBlurGuard();
        };
        const shouldPreserveOnTabBlur = () => {
          const frameEl = contents.window.frameElement as HTMLElement | null | undefined;
          const frameLostFocus = frameEl
            ? frameEl.ownerDocument.activeElement !== frameEl
            : typeof contents.document.hasFocus === 'function'
              ? !contents.document.hasFocus()
              : false;
          return blurredByTab || (tabKeyActive && frameLostFocus);
        };
        const emitSelection = () => {
          if (disposed || !this.isContentsAlive(contents)) return;
          if (
            typeof contents.sectionIndex === 'number' &&
            typeof this.current?.start?.index === 'number' &&
            contents.sectionIndex !== this.current.start.index
          ) {
            return;
          }
          const selection = contents.window.getSelection();
          const hasRange = Boolean(selection && !selection.isCollapsed && selection.rangeCount);
          const text = hasRange ? normalizePassageText(selection!.toString()) : '';
          if (!hasRange || !text) {
            if (shouldPreserveOnTabBlur()) return;
            onSelection(null);
            return;
          }
          blurredByTab = false;
          try {
            onSelection({ cfi: contents.cfiFromRange(selection!.getRangeAt(0)), text });
          } catch {
            // Selection can change while a section is being replaced.
          }
        };
        const flushPending = () => {
          if (timer === null) return;
          cancelTimer();
          emitSelection();
        };
        const handleKeydown = (event: KeyboardEvent) => {
          if (event.key === 'Tab') {
            flushPending();
            tabKeyActive = true;
            clearTabTimer();
            tabResetTimer = setTimeout(() => {
              tabResetTimer = null;
              tabKeyActive = false;
            }, 0);
          } else {
            if (event.key === 'Escape') flushPending();
            clearBlurGuard();
          }
        };
        const handleWindowBlur = () => {
          if (tabKeyActive) blurredByTab = true;
        };
        const handleFocusOut = (event: FocusEvent) => {
          if (tabKeyActive && !event.relatedTarget) blurredByTab = true;
        };
        const handler = () => {
          if (disposed || !this.isContentsAlive(contents)) {
            cancelPending();
            return;
          }
          const selection = contents.window.getSelection();
          const hasRange = Boolean(selection && !selection.isCollapsed && selection.rangeCount);
          const text = hasRange ? normalizePassageText(selection!.toString()) : '';
          if (!hasRange || !text) {
            cancelTimer();
            if (shouldPreserveOnTabBlur()) return;
            onSelection(null);
            return;
          }
          blurredByTab = false;
          cancelTimer();
          timer = setTimeout(() => {
            timer = null;
            emitSelection();
          }, SELECTION_DEBOUNCE_MS);
        };
        contents.document.addEventListener('keydown', handleKeydown, true);
        contents.document.addEventListener('focusout', handleFocusOut);
        contents.document.addEventListener('focusin', clearBlurGuard);
        contents.document.addEventListener('pointerdown', clearBlurGuard);
        contents.document.addEventListener('mousedown', clearBlurGuard);
        contents.document.addEventListener('selectionchange', handler, { passive: true });
        contents.document.addEventListener('pointerup', flushPending, { passive: true });
        contents.document.addEventListener('mouseup', flushPending, { passive: true });
        contents.document.addEventListener('touchend', flushPending, { passive: true });
        contents.window.addEventListener?.('blur', handleWindowBlur);
        contents.window.addEventListener?.('focus', clearBlurGuard);
        this.pendingSelectionCancels.add(cancelPending);
        this.addContentCleanup(contents, () => {
          disposed = true;
          cancelPending();
          this.pendingSelectionCancels.delete(cancelPending);
          contents.document.removeEventListener('keydown', handleKeydown, true);
          contents.document.removeEventListener('focusout', handleFocusOut);
          contents.document.removeEventListener('focusin', clearBlurGuard);
          contents.document.removeEventListener('pointerdown', clearBlurGuard);
          contents.document.removeEventListener('mousedown', clearBlurGuard);
          contents.document.removeEventListener('selectionchange', handler);
          contents.document.removeEventListener('pointerup', flushPending);
          contents.document.removeEventListener('mouseup', flushPending);
          contents.document.removeEventListener('touchend', flushPending);
          contents.window.removeEventListener?.('blur', handleWindowBlur);
          contents.window.removeEventListener?.('focus', clearBlurGuard);
        });
      });
    }
    this.onLocation = onLocation;
    this.relocated = (location) => {
      const hadPendingTurn = this.hasPendingUserNavigation();
      const reportEntry = this.pendingReports.length > 0 ? this.pendingReports.shift()! : undefined;
      const previousCfi = hadPendingTurn
        ? (this.lastReportedUserCfi ??
          this.userNavigationStartCfi ??
          this.current?.start.cfi ??
          null)
        : (this.current?.start.cfi ?? null);
      const moved = previousCfi ? previousCfi !== location.start.cfi : !this.reflowPending;
      const isInitialRestoreReport =
        reportEntry !== undefined && reportEntry.turnSequence === 0 && this.current === null;
      const isUserNavigation = hadPendingTurn && moved && !isInitialRestoreReport;
      const origin = isUserNavigation ? this.userNavigationOrigin : 'restore';
      const returnTarget = origin === 'link' ? this.pendingLinkReturnTarget : null;
      if (this.current?.start.cfi !== location.start.cfi) {
        this.cancelPendingSelections();
        onSelection?.(null);
      }
      this.current = location;
      this.initialDisplayTarget = null;
      if (isUserNavigation) {
        this.lastReportedUserCfi = location.start.cfi;
      } else if (hadPendingTurn && !this.userNavigationStartCfi) {
        this.userNavigationStartCfi = location.start.cfi;
      }
      if (reportEntry !== undefined) {
        this.advanceResolvedTurnSequence(reportEntry.turnSequence);
      } else if (
        hadPendingTurn &&
        (!this.rendition || !this.patchedRenditions.has(this.rendition))
      ) {
        this.advanceResolvedTurnSequence(
          Math.min(this.turnSequence, this.resolvedTurnSequence + 1),
        );
      }
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      this.reportLocation(location, origin, returnTarget);
      const resized = !this.hasPendingPageTurn() && this.flushPendingViewportResize();
      if (this.reflowPending && !this.hasPendingUserNavigation()) {
        this.reflowPending = false;
        if (!resized || !this.rendition?.location?.start?.cfi) {
          this.preserveCfi(location.start.cfi, this.locationGeneration);
        }
      }
    };
    this.rendition.on('relocated', this.relocated);
    this.renderedListener = (section, view) => {
      this.handleViewRendered(section, view);
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncHighlightUnderlayStacking();
      this.syncVisibleColumnLinks();
    };
    this.removedListener = (_section, view) => {
      this.disposeHighlightView(view);
    };
    this.resizedListener = (size) => {
      this.resizeRevision += 1;
      const nextWidth = size?.width ? Math.floor(size.width) : 0;
      const nextHeight = size?.height ? Math.floor(size.height) : 0;
      if (nextWidth > 0 && nextHeight > 0) {
        this.viewportSize = { width: nextWidth, height: nextHeight };
      }
      this.cancelPendingSelections();
      this.cleanupDetachedContents();
      this.invalidateTextNodeCache();
      const manager = this.getManager();
      if (
        manager?._stageSize &&
        nextWidth > 0 &&
        nextHeight > 0 &&
        Math.floor(manager._stageSize.width) === nextWidth &&
        Math.floor(manager._stageSize.height) === nextHeight
      ) {
        this.recordAppliedLayoutState(manager);
      } else {
        this.appliedLayoutState = null;
      }
      this.syncActiveHighlights(true);
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      if (
        this.rendition &&
        !this.rendition.location?.start?.cfi &&
        !this.activeInitialDisplay &&
        this.initialDisplayTarget !== null
      ) {
        const fallbackTarget = this.initialDisplayTarget;
        void this.runDisplayOperation(() =>
          fallbackTarget ? this.rendition!.display(fallbackTarget) : this.rendition!.display(),
        ).catch(() => {});
      }
    };
    this.rendition.on('rendered', this.renderedListener);
    this.rendition.on('displayed', this.renderedListener);
    this.rendition.on('removed', this.removedListener);
    this.rendition.on('resized', this.resizedListener);
    this.contentTouchStart = (event, contents) => {
      if (contents?.document) this.registerContentFocusAndLinks(contents);
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
        if (this.touchGesture) this.touchGesture.aborted = true;
        else {
          this.touchGesture = {
            identifier: null,
            startX: 0,
            startY: 0,
            maxTravel: 0,
            startWallTime: Date.now(),
            startEventTime: null,
            aborted: true,
          };
        }
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      const touch = touches[0]!;
      const point = this.getEventViewportPoint(touch, contents);
      const eventTarget = event.target as Element | null;
      const interactiveControl = Boolean(
        eventTarget?.closest?.('input, select, textarea, [contenteditable="true"]'),
      );
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      this.selectionActive = nonCollapsed;
      if (!point) {
        this.touchGesture = null;
        return;
      }
      this.touchGesture = {
        identifier: typeof touch.identifier === 'number' ? touch.identifier : null,
        startX: point.x,
        startY: point.y,
        maxTravel: 0,
        startWallTime: Date.now(),
        startEventTime:
          typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp)
            ? event.timeStamp
            : null,
        aborted: Boolean(event.defaultPrevented) || interactiveControl || nonCollapsed,
      };
    };
    this.contentTouchMove = (event, contents) => {
      const gesture = this.touchGesture;
      if (!gesture) return;
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      const touch = touches[0]!;
      if (
        gesture.identifier !== null &&
        typeof touch.identifier === 'number' &&
        touch.identifier !== gesture.identifier
      ) {
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      if (this.hasNonCollapsedSelection(contents)) {
        gesture.aborted = true;
      }
      const point = this.getEventViewportPoint(touch, contents);
      if (!point) return;
      const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
      if (travel > gesture.maxTravel) gesture.maxTravel = travel;
    };
    this.contentTouchEnd = (event, contents) => {
      const gesture = this.touchGesture;
      if (!gesture) return;
      const remainingTouches = event.touches?.length ?? 0;
      if (remainingTouches > 0) {
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      this.touchGesture = null;
      const now = Date.now();
      const changed = event.changedTouches?.[0];
      if (
        !changed ||
        (gesture.identifier !== null &&
          typeof changed.identifier === 'number' &&
          changed.identifier !== gesture.identifier)
      ) {
        this.suppressClickUntil = now + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      const point = this.getEventViewportPoint(changed, contents);
      const deltaX = point ? point.x - gesture.startX : 0;
      const deltaY = point ? point.y - gesture.startY : 0;
      const maxTravel = Math.max(gesture.maxTravel, Math.hypot(deltaX, deltaY));
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      if (maxTravel > POINTER_DRAG_SLOP_PX || gesture.aborted || nonCollapsed) {
        this.suppressClickUntil = now + TOUCH_CLICK_SUPPRESS_MS;
      } else if (point && !event.defaultPrevented) {
        this.suppressClickUntil = 0;
      }
      if (!point || gesture.aborted || nonCollapsed || event.defaultPrevented) {
        return;
      }
      const wallElapsed = Math.max(0, now - gesture.startWallTime);
      const eventElapsed =
        gesture.startEventTime !== null &&
        typeof event.timeStamp === 'number' &&
        Number.isFinite(event.timeStamp) &&
        event.timeStamp >= gesture.startEventTime
          ? event.timeStamp - gesture.startEventTime
          : 0;
      const action = resolveReaderSwipeAction(
        deltaX,
        deltaY,
        Math.max(wallElapsed, eventElapsed),
        this.readingDirection(contents),
      );
      if (action) onTap(action);
    };
    this.contentMouseDown = (event, contents) => {
      if (contents?.document) this.registerContentFocusAndLinks(contents);
      if (typeof event.button === 'number' && event.button !== 0) return;
      this.cancelMouseClickUntil = 0;
      const point = this.getEventViewportPoint(event, contents);
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      this.selectionActive = nonCollapsed;
      this.mouseGesture = {
        startX: point?.x ?? 0,
        startY: point?.y ?? 0,
        maxTravel: 0,
        aborted: nonCollapsed,
      };
    };
    this.contentMouseMove = (event, contents) => {
      const gesture = this.mouseGesture;
      if (!gesture) return;
      if (this.hasNonCollapsedSelection(contents)) {
        gesture.aborted = true;
      }
      const point = this.getEventViewportPoint(event, contents);
      if (!point) return;
      const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
      if (travel > gesture.maxTravel) gesture.maxTravel = travel;
      if (gesture.maxTravel > POINTER_DRAG_SLOP_PX) gesture.aborted = true;
    };
    this.contentMouseUp = (event, contents) => {
      const gesture = this.mouseGesture;
      if (!gesture) return;
      this.mouseGesture = null;
      const point = this.getEventViewportPoint(event, contents);
      if (point) {
        const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
        if (travel > gesture.maxTravel) gesture.maxTravel = travel;
      }
      if (
        gesture.aborted ||
        gesture.maxTravel > POINTER_DRAG_SLOP_PX ||
        this.hasNonCollapsedSelection(contents)
      ) {
        this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
      }
    };
    this.contentClick = (event, contents) => {
      if (this.consumeSuppressedClick(event)) return;
      const eventTarget = event.target as Element | null;
      if (this.hasNonCollapsedSelection(contents)) return;
      const link = eventTarget?.closest?.('a') as HTMLAnchorElement | null;
      if (link) {
        const href = link.getAttribute('href') ?? '';
        if (isSafeEpubReference(href, 'link')) this.beginLinkedNavigation();
        return;
      }
      if (
        event.defaultPrevented ||
        eventTarget?.closest?.('button, input, select, textarea, [contenteditable="true"]')
      ) {
        return;
      }
      const frame = contents.window.frameElement;
      const tapSurface = target.closest('.reader-shell') ?? target;
      const viewport = tapSurface.getBoundingClientRect();
      if (!frame || viewport.width === 0) return;
      // EPUB.js lays out multiple pages in one iframe and scrolls it past the viewport.
      const frameRect = frame.getBoundingClientRect();
      const xRatio = (frameRect.left + event.clientX - viewport.left) / viewport.width;
      const yRatio =
        viewport.height > 0
          ? (frameRect.top + (event.clientY ?? 0) - viewport.top) / viewport.height
          : 0;
      onTap(resolveReaderTapZone(xRatio, yRatio, this.readingDirection(contents)));
    };
    this.rendition.on('touchstart', this.contentTouchStart);
    this.rendition.on('touchmove', this.contentTouchMove);
    this.rendition.on('touchend', this.contentTouchEnd);
    this.rendition.on('mousedown', this.contentMouseDown);
    this.rendition.on('mousemove', this.contentMouseMove);
    this.rendition.on('mouseup', this.contentMouseUp);
    this.rendition.on('click', this.contentClick);
    if (onKeyboardNavigation) {
      this.keyboardNavigation = onKeyboardNavigation;
      this.rendition.on('keydown', this.keyboardNavigation);
    }
    this.applyAppearance(appearance);
    const restoreGeneration = this.beginLocationOperation(false);
    await this.rendition.started;
    this.installRenditionHooks();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    this.installViewExpansion(this.rendition);
    if (cfi) {
      try {
        if (await this.displayAtGeneration(cfi, restoreGeneration)) return;
      } catch {
        // A saved CFI can name a section removed in a newer copy of the EPUB.
      }
    }
    if (serverXPath && (await this.displayXPath(serverXPath, restoreGeneration))) return;
    if (
      serverPercentage &&
      serverPercentage > 0 &&
      (await this.displayPercentage(serverPercentage, restoreGeneration))
    ) {
      return;
    }
    await this.displayAtGeneration(undefined, restoreGeneration);
  }

  private reportLocation(
    location: Location,
    origin: ReaderLocationOrigin,
    returnTarget: ReaderLinkReturnTarget | null = null,
  ): void {
    if (!this.onLocation) return;
    const start = location.start;
    const { sections, indexes, hrefs } = this.getSpine();
    const sectionCount = Math.max(1, sections.length);
    const matchedHref = indexes.has(start.href)
      ? start.href
      : (matchSpineHref(start.href, hrefs) ?? start.href);
    const sectionIndex = indexes.get(matchedHref) ?? 0;
    const pageIndex = this.pageIndex(start.displayed.page, start.displayed.total);
    const sectionProgress = pageIndex / Math.max(1, start.displayed.total);
    const semanticPercentage = (sectionIndex + sectionProgress) / sectionCount;
    const reported: ReaderLocation = {
      ...start,
      percentage: semanticPercentage,
      spineIndex: start.index,
      pageIndex,
      pageCount: start.displayed.total,
      xpath: this.cfiToXPath(start.cfi, start.index),
    };
    if (returnTarget) {
      this.onLocation(reported, origin, returnTarget);
    } else {
      this.onLocation(reported, origin);
    }
  }

  async next(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigate(() => this.rendition!.next(), true);
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigate(() => this.rendition!.prev(), true);
  }

  readingDirection(contents?: Contents): ReaderReadingDirection {
    const candidateContents = contents ?? this.getActiveContents()[0];
    const doc = candidateContents?.document;
    const explicitDirs = [
      doc?.documentElement?.getAttribute?.('dir'),
      doc?.body?.getAttribute?.('dir'),
      doc?.dir,
      (this.rendition as { settings?: { direction?: string } } | null)?.settings?.direction,
      (
        this.book as typeof this.book & {
          packaging?: { metadata?: { direction?: string | null } };
          package?: { metadata?: { direction?: string | null } };
        }
      ).packaging?.metadata?.direction,
      (
        this.book as typeof this.book & {
          package?: { metadata?: { direction?: string | null } };
        }
      ).package?.metadata?.direction,
    ];
    for (const candidate of explicitDirs) {
      const normalized = typeof candidate === 'string' ? candidate.trim().toLowerCase() : '';
      if (normalized === 'rtl') return 'rtl';
      if (normalized === 'ltr') return 'ltr';
    }
    return 'ltr';
  }

  tableOfContents(): TocItem[] {
    const { hrefs } = this.getSpine();
    const navPath = this.navigationBasePath();
    const mapItems = (items: EpubTocItem[]): TocItem[] =>
      items.map((item) => ({
        label: item.label,
        href: resolveTocHref(item.href, navPath, hrefs),
        children: mapItems(item.subitems ?? []),
      }));

    return mapItems(this.book.navigation?.toc ?? []);
  }

  spineHrefs(): string[] {
    return this.getSpine().sections.map((section) => section.href);
  }

  updateHighlights(annotations: Array<{ cfi: string }>): void {
    const nextBySection = new Map<number, string[]>();
    const seen = new Set<string>();
    for (const annotation of annotations) {
      const cfi = annotation.cfi.trim();
      if (!cfi || seen.has(cfi)) continue;
      const sectionIndex = parseCfiSectionIndex(cfi);
      if (sectionIndex === null) continue;
      seen.add(cfi);
      const bucket = nextBySection.get(sectionIndex);
      if (bucket) bucket.push(cfi);
      else nextBySection.set(sectionIndex, [cfi]);
    }

    const changedSections = new Set<number>();
    for (const [sectionIndex, prevList] of this.highlightsBySection) {
      const nextList = nextBySection.get(sectionIndex);
      if (!nextList || !sameStringList(prevList, nextList)) {
        changedSections.add(sectionIndex);
      }
    }
    for (const [sectionIndex, nextList] of nextBySection) {
      const prevList = this.highlightsBySection.get(sectionIndex);
      if (!prevList || !sameStringList(prevList, nextList)) {
        changedSections.add(sectionIndex);
      }
    }

    this.highlightsBySection = nextBySection;
    if (nextBySection.size === 0) {
      this.highlightStyleKey = null;
    }
    if (!this.rendition) return;

    const highlightStyles =
      nextBySection.size > 0
        ? this.resolvePalette(this.appearance?.mode ?? 'light').highlight
        : null;
    const styleKey = highlightStyles ? JSON.stringify(highlightStyles) : null;
    const styleChanged =
      styleKey !== null && this.highlightStyleKey !== null && this.highlightStyleKey !== styleKey;
    if (styleKey !== null) {
      this.highlightStyleKey = styleKey;
    }
    if (changedSections.size === 0 && !styleChanged) return;

    this.collectActiveViews();
    for (const [view, state] of this.activeViews) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      if (state.sectionIndex === null) continue;
      if (changedSections.has(state.sectionIndex)) {
        this.syncViewHighlights(view, state, true);
      } else if (styleChanged && nextBySection.has(state.sectionIndex)) {
        this.syncViewHighlights(view, state, false);
      }
    }
    this.syncHighlightUnderlayStacking();
  }

  getVisiblePassages(): ReaderSelection[] {
    if (!this.rendition) return [];
    const contentsList = this.getActiveContents();
    const passages: ReaderSelection[] = [];
    const seenCfis = new Set<string>();

    for (const contents of contentsList) {
      const doc = contents.document;
      if (!doc?.body) continue;
      const metrics = this.getViewportMetrics(contents);
      const pageRange = metrics === null ? this.resolveLocationRange(contents) : null;
      if (metrics === null && pageRange === null) continue;
      const candidates = Array.from(doc.body.querySelectorAll<HTMLElement>(PASSAGE_BLOCK_SELECTOR));

      for (const block of candidates) {
        if (block.querySelector(PASSAGE_BLOCK_SELECTOR)) continue;
        if (metrics !== null) {
          if (!this.isElementVisibleInViewport(block, contents, metrics)) continue;
        } else if (pageRange && typeof pageRange.intersectsNode === 'function') {
          try {
            if (!pageRange.intersectsNode(block)) continue;
          } catch {
            // Fall through when range belongs to another document.
          }
        }
        const text = normalizePassageText(block.textContent ?? '');
        if (!text) continue;
        try {
          const range = doc.createRange();
          range.selectNodeContents(block);
          const cfi = contents.cfiFromRange(range);
          if (cfi && !seenCfis.has(cfi)) {
            seenCfis.add(cfi);
            passages.push({ cfi, text });
          }
        } catch {
          // Skip blocks whose CFI range cannot be computed while unloading.
        }
      }
    }

    if (passages.length > 0) return passages;
    return this.getFallbackPagePassages(contentsList);
  }

  clearTextSelection(): void {
    this.cancelPendingSelections();
    for (const contents of this.getActiveContents()) {
      try {
        contents.window.getSelection()?.removeAllRanges();
      } catch {
        // A contents document can unload while the selection is being cleared.
      }
    }
  }

  syncVisibleColumnLinks(): void {
    if (!this.rendition) return;
    this.syncingColumnLinksDepth += 1;
    try {
      for (const contents of this.getActiveContents()) {
        const doc = contents.document;
        if (!doc) continue;
        const metrics = this.getViewportMetrics(contents);
        if (!metrics) continue;
        const links = doc.querySelectorAll<HTMLElement>(FOCUSABLE_LINK_SELECTOR);
        for (const link of links) {
          if (this.isElementVisibleInViewport(link, contents, metrics)) {
            this.restoreSavedTabIndex(link);
          } else {
            if (!link.hasAttribute(SAVED_TABINDEX_ATTR)) {
              link.setAttribute(SAVED_TABINDEX_ATTR, link.getAttribute('tabindex') ?? '');
            }
            link.setAttribute('tabindex', '-1');
          }
        }
        this.sectionTextNodeCache.get(doc)?.drainMutations?.();
      }
    } finally {
      this.syncingColumnLinksDepth = Math.max(0, this.syncingColumnLinksDepth - 1);
    }
  }

  async search(query: string, signal?: AbortSignal, limit = 100): Promise<ReaderSearchResult[]> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const normalizedQuery = normalizeReaderSearchQuery(query);
    if (!normalizedQuery || !(limit > 0)) return [];
    const results: ReaderSearchResult[] = [];
    const { sections } = this.getSpine();
    const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;

    for (const section of sections) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const remaining = limit - results.length;
      if (remaining <= 0) break;
      const wasLoaded = Boolean(section.contents);
      try {
        await section.load(request);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!section.document) continue;
        const matches = searchSectionDocument(
          section.document,
          normalizedQuery,
          (range) => section.cfiFromRange(range),
          { limit: remaining, signal },
        );
        for (const match of matches) {
          results.push({
            cfi: match.cfi,
            excerpt: match.excerpt,
            href: section.href,
            spineIndex: section.index,
          });
          if (results.length >= limit) return results;
        }
      } finally {
        if (!wasLoaded) section.unload();
      }
    }
    return results;
  }

  async display(href: string): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    const target = this.resolveDisplayTarget(href);
    await this.navigate(() => this.rendition!.display(target));
  }

  async displayCfi(cfi: string): Promise<boolean> {
    if (!this.rendition) return false;
    try {
      await this.navigate(() => this.rendition!.display(cfi));
      return true;
    } catch {
      return false;
    }
  }

  displayServerLocation(xpath: string): Promise<boolean> {
    return this.displayXPath(xpath, this.beginLocationOperation(false));
  }

  displayServerPercentage(percentage: number): Promise<boolean> {
    return this.displayPercentage(percentage, this.beginLocationOperation(false));
  }

  applyAppearance(value: Appearance): void {
    const previous = this.appearance;
    this.appearance = { ...value };
    const rendition = this.rendition;
    if (!rendition) return;
    const palette = this.resolvePalette(value.mode);
    const nextThemeKey = JSON.stringify({
      mode: value.mode,
      background: palette.background,
      text: palette.text,
      link: palette.link,
      selection: palette.selection,
      focusOuter: palette.focusOuter,
      focusInner: palette.focusInner,
      calloutTint: palette.calloutTint,
      highlight: palette.highlight,
    });

    const layoutChanged =
      previous !== null &&
      (previous.fontFamily !== value.fontFamily ||
        previous.fontSize !== value.fontSize ||
        previous.lineHeight !== value.lineHeight ||
        previous.bottomMargin !== value.bottomMargin ||
        previous.paragraphSpacing !== value.paragraphSpacing ||
        previous.alignment !== value.alignment ||
        previous.publisherStyles !== value.publisherStyles ||
        previous.hyphenation !== value.hyphenation);
    const tokensChanged = this.appliedThemeKey !== null && this.appliedThemeKey !== nextThemeKey;
    const nextCss = this.buildThemeCss(value, palette);
    const highlightsNeedUpdate =
      previous !== null &&
      this.highlightsBySection.size > 0 &&
      (previous.mode !== value.mode ||
        tokensChanged ||
        this.highlightStyleKey !== JSON.stringify(palette.highlight));
    const themeChanged =
      !previous ||
      previous.mode !== value.mode ||
      tokensChanged ||
      layoutChanged ||
      nextCss !== this.themeCss;
    if (!themeChanged && !highlightsNeedUpdate) return;

    this.appliedThemeKey = nextThemeKey;

    if (this.viewportTarget) {
      this.viewportTarget.style.background = palette.background;
      this.viewportTarget.style.colorScheme = value.mode;
    }

    this.themeCss = nextCss;
    if (themeChanged) {
      this.syncThemeCss(nextCss);
    }
    this.syncHighlightUnderlayStacking();
    if (!layoutChanged) {
      if (highlightsNeedUpdate) {
        this.syncActiveHighlights(false);
      }
      return;
    }
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    const manager = this.getManager();
    let updatedManagerLayout = false;
    if (manager?.stage && typeof manager.updateLayout === 'function') {
      manager.updateLayout();
      updatedManagerLayout = true;
      manager.views?.forEach?.((view) => {
        view?.pane?.render?.();
      });
    }
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi || this.hasPendingUserNavigation()) {
      this.syncActiveHighlights(true);
      this.syncVisibleColumnLinks();
      if (cfi && this.hasPendingUserNavigation()) {
        this.reflowPending = true;
      }
      return;
    }
    const views = (rendition as unknown as ExpandableRendition).views?.();
    if (updatedManagerLayout || !views || typeof views.forEach !== 'function') {
      this.syncActiveHighlights(true);
    }
    this.preserveCfi(cfi, this.locationGeneration);
    this.syncVisibleColumnLinks();
  }

  flushPendingNavigation(): void {
    if (!this.hasPendingUserNavigation() || !this.rendition || !this.relocated) return;
    const renditionWithInternals = this.rendition as Rendition & {
      manager?: EpubManagerLike;
      located?: (raw: unknown) => Location | undefined;
    };
    const manager = renditionWithInternals.manager;
    if (
      typeof manager?.currentLocation !== 'function' ||
      typeof renditionWithInternals.located !== 'function'
    ) {
      return;
    }
    try {
      const raw = manager.currentLocation();
      if (!Array.isArray(raw) || raw.length === 0) return;
      const located = renditionWithInternals.located(raw);
      if (!located?.start?.cfi || !located?.end?.cfi) return;
      this.pendingReports.length = 0;
      this.inFlightTurnSequences.length = 0;
      this.queuedReportTurnSequence = this.turnSequence;
      this.pendingReports.push({ id: ++this.nextReportId, turnSequence: this.turnSequence });
      this.relocated(located);
    } catch {
      // Ignore flush errors when tearing down an incomplete rendition.
    }
  }

  destroy(): void {
    this.locationGeneration += 1;
    this.resolvedTurnSequence = this.turnSequence;
    this.queuedReportTurnSequence = this.turnSequence;
    this.pageTurnTargetSequence = this.turnSequence;
    this.inFlightTurnSequences.length = 0;
    this.pendingReports.length = 0;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    for (const abort of [...this.pendingViewWaits]) {
      abort();
    }
    this.pendingViewWaits.clear();
    for (const contents of [...this.trackedContents]) {
      this.cleanupContents(contents);
    }
    this.trackedContents.clear();
    this.contentCleanups.clear();
    if (this.epubContainer) {
      this.epubContainer.removeEventListener('scroll', this.handleContainerScroll);
      this.epubContainer = null;
    }
    if (this.rendition && this.startedListener) this.rendition.off('started', this.startedListener);
    if (this.rendition && this.relocated) this.rendition.off('relocated', this.relocated);
    if (this.rendition && this.renderedListener) {
      this.rendition.off('rendered', this.renderedListener);
      this.rendition.off('displayed', this.renderedListener);
    }
    if (this.rendition && this.removedListener) this.rendition.off('removed', this.removedListener);
    if (this.rendition && this.resizedListener) this.rendition.off('resized', this.resizedListener);
    if (this.rendition && this.contentTouchStart)
      this.rendition.off('touchstart', this.contentTouchStart);
    if (this.rendition && this.contentTouchMove)
      this.rendition.off('touchmove', this.contentTouchMove);
    if (this.rendition && this.contentTouchEnd)
      this.rendition.off('touchend', this.contentTouchEnd);
    if (this.rendition && this.contentMouseDown)
      this.rendition.off('mousedown', this.contentMouseDown);
    if (this.rendition && this.contentMouseMove)
      this.rendition.off('mousemove', this.contentMouseMove);
    if (this.rendition && this.contentMouseUp) this.rendition.off('mouseup', this.contentMouseUp);
    if (this.rendition && this.contentClick) this.rendition.off('click', this.contentClick);
    if (this.rendition && this.keyboardNavigation)
      this.rendition.off('keydown', this.keyboardNavigation);
    for (const view of [...this.activeViews.keys()]) {
      this.disposeHighlightView(view);
    }
    this.resizingViews.clear();
    this.pendingSelectionCancels.clear();
    this.rendition?.destroy();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.pendingViewportResize = null;
    this.pendingManagerResize = false;
    this.viewportTarget = null;
    this.lockedScrollLeft = 0;
    this.displayOperationCount = 0;
    this.resizeRevision = 0;
    this.activeInitialDisplay = false;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.unloadedHookRegistered = false;
    this.rendition = null;
    this.startedListener = null;
    this.relocated = null;
    this.renderedListener = null;
    this.removedListener = null;
    this.resizedListener = null;
    this.contentTouchStart = null;
    this.contentTouchMove = null;
    this.contentTouchEnd = null;
    this.contentMouseDown = null;
    this.contentMouseMove = null;
    this.contentMouseUp = null;
    this.contentClick = null;
    this.keyboardNavigation = null;
    this.touchGesture = null;
    this.mouseGesture = null;
    this.selectionActive = false;
    this.suppressClickUntil = 0;
    this.cancelMouseClickUntil = 0;
    this.onLocation = null;
    this.current = null;
    this.resetUserNavigationMetadata();
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.highlightsBySection.clear();
    this.reflowPending = false;
    this.spine = null;
    this.stylesheetCache.clear();
    // EPUB.js 0.3 revokes its archive cache's keys, which are file paths.
    const book = this.book as typeof this.book & {
      archive?: { urlCache?: Record<string, string> };
      resources?: { replacementUrls?: string[] };
    };
    const urls = new Set([
      ...Object.values(book.archive?.urlCache ?? {}),
      ...(book.resources?.replacementUrls ?? []),
    ]);
    for (const url of urls) {
      if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
    }
    this.book.destroy();
  }

  private cancelPendingSelections(): void {
    for (const cancel of [...this.pendingSelectionCancels]) {
      cancel();
    }
  }

  private isContentsAlive(contents: Contents): boolean {
    if (!this.rendition || this.unloadedContents.has(contents)) return false;
    const frame =
      (contents.window?.frameElement as Node | null | undefined) ??
      this.contentsFrames.get(contents);
    const container = this.bindEpubContainer(contents);
    return !container || !frame || container.contains(frame);
  }

  private cleanupDetachedContents(): void {
    for (const contents of [...this.trackedContents]) {
      if (!this.isContentsAlive(contents)) {
        this.cleanupContents(contents);
      }
    }
  }

  private isViewAlive(view: EpubHighlightView): boolean {
    if (!this.rendition || !view.element || !view.contents || view.displayed === false) {
      return false;
    }
    const container = this.bindEpubContainer(view.contents as unknown as Contents);
    if (container && !container.contains(view.element)) return false;
    const rendition = this.rendition as unknown as {
      views?: () =>
        | EpubHighlightView[]
        | {
            indexOf?: (item: EpubHighlightView) => number;
            forEach?: (callback: (item: EpubHighlightView) => void) => void;
          };
    };
    if (typeof rendition.views === 'function') {
      const views = rendition.views();
      if (Array.isArray(views)) return views.includes(view);
      if (typeof views?.indexOf === 'function') return views.indexOf(view) !== -1;
      if (typeof views?.forEach === 'function') {
        let found = false;
        views.forEach((item) => {
          if (item === view) found = true;
        });
        return found;
      }
    }
    return true;
  }

  private resolveViewSectionIndex(
    view: EpubHighlightView,
    section?: { index?: number },
  ): number | null {
    const index =
      view.index ?? section?.index ?? view.section?.index ?? view.contents?.sectionIndex;
    return typeof index === 'number' && Number.isFinite(index) ? index : null;
  }

  private registerHighlightView(
    view: EpubHighlightView,
    section?: { index?: number },
  ): ActiveHighlightViewState {
    const sectionIndex = this.resolveViewSectionIndex(view, section);
    const contents = (view.contents as unknown as Contents | undefined) ?? null;
    if (contents) {
      this.unloadedContents.delete(contents);
      const frame = contents.window?.frameElement as Node | null | undefined;
      if (frame) this.contentsFrames.set(contents, frame);
    }
    const existing = this.activeViews.get(view);
    if (existing) {
      if (sectionIndex !== null) existing.sectionIndex = sectionIndex;
      if (contents) existing.contents = contents;
      return existing;
    }
    const onResize =
      typeof view.on === 'function'
        ? () => {
            if (this.resizingViews.has(view) || !this.isViewAlive(view)) return;
            const currentState = this.activeViews.get(view);
            if (currentState) this.syncViewHighlights(view, currentState, false);
          }
        : null;
    const state: ActiveHighlightViewState = {
      sectionIndex,
      overlay: null,
      contents,
      onResize,
    };
    this.activeViews.set(view, state);
    if (onResize) view.on?.('resized', onResize);
    return state;
  }

  private collectActiveViews(): void {
    const rendition = this.rendition as unknown as {
      views?: () =>
        EpubHighlightView[] | { forEach?: (callback: (view: EpubHighlightView) => void) => void };
    } | null;
    const views = rendition?.views?.();
    if (!views) return;
    if (Array.isArray(views)) {
      for (const view of views) {
        if (view && this.isViewAlive(view)) this.registerHighlightView(view);
      }
      return;
    }
    views.forEach?.((view: EpubHighlightView) => {
      if (view && this.isViewAlive(view)) this.registerHighlightView(view);
    });
  }

  private handleViewRendered(
    section: { index?: number } | undefined,
    view: EpubHighlightView | undefined,
  ): void {
    this.cleanupDetachedContents();
    for (const existingView of [...this.activeViews.keys()]) {
      if (existingView !== view && !this.isViewAlive(existingView)) {
        this.disposeHighlightView(existingView);
      }
    }
    if (!view || !this.isViewAlive(view)) return;
    const state = this.registerHighlightView(view, section);
    this.syncViewHighlights(view, state, true);
  }

  private syncActiveHighlights(checkResize: boolean): void {
    this.collectActiveViews();
    for (const [view, state] of [...this.activeViews.entries()]) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      this.syncViewHighlights(view, state, checkResize);
    }
  }

  private syncViewHighlights(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    checkResize: boolean,
  ): void {
    const cfis =
      state.sectionIndex !== null ? this.highlightsBySection.get(state.sectionIndex) : undefined;
    if (!view.element || !view.contents || !cfis || cfis.length === 0) {
      state.overlay?.remove();
      state.overlay = null;
      return;
    }
    if (checkResize && view.contents.resizeCheck) {
      this.resizingViews.add(view);
      try {
        view.contents.resizeCheck();
      } catch {
        // Contents.resizeCheck can throw when a document is unloading or lacks Range layout metrics.
      } finally {
        this.resizingViews.delete(view);
      }
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        return;
      }
    }
    this.renderViewHighlights(view, state, cfis);
  }

  private renderViewHighlights(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    cfis: readonly string[],
  ): void {
    const container = view.element;
    const contents = view.contents;
    if (!container || !contents) return;

    const containerRect = container.getBoundingClientRect?.();
    const iframeRect = view.iframe?.getBoundingClientRect?.();
    const offsetLeft = iframeRect && containerRect ? iframeRect.left - containerRect.left : 0;
    const offsetTop = iframeRect && containerRect ? iframeRect.top - containerRect.top : 0;
    const overlayWidth = Math.max(
      iframeRect?.width ?? 0,
      view.iframe?.scrollWidth ?? 0,
      container.scrollWidth ?? 0,
      Number.parseFloat(view.iframe?.style.width ?? '') || 0,
      Number.parseFloat(container.style.width ?? '') || 0,
    );
    const overlayHeight = Math.max(
      iframeRect?.height ?? 0,
      view.iframe?.scrollHeight ?? 0,
      container.scrollHeight ?? 0,
      Number.parseFloat(view.iframe?.style.height ?? '') || 0,
      Number.parseFloat(container.style.height ?? '') || 0,
    );
    const scrollX = contents.window?.scrollX ?? 0;
    const scrollY = contents.window?.scrollY ?? 0;

    const marks: Array<{ cfi: string; rects: DOMRect[] }> = [];
    for (const cfi of cfis) {
      let range: Range | null | undefined;
      try {
        range = contents.range(cfi);
      } catch {
        continue;
      }
      if (!range) continue;
      let rects: DOMRect[];
      try {
        rects = filterClientRects(Array.from(range.getClientRects()));
      } catch {
        continue;
      }
      if (rects.length > 0) {
        marks.push({ cfi, rects });
      }
    }

    if (marks.length === 0) {
      state.overlay?.remove();
      state.overlay = null;
      return;
    }

    const doc = container.ownerDocument;
    const overlay = state.overlay ?? doc.createElementNS(SVG_NS, 'svg');
    overlay.classList.add('turnleaf-highlight-layer');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.setAttribute('focusable', 'false');
    overlay.setAttribute('pointer-events', 'none');
    overlay.style.position = 'absolute';
    overlay.style.top = `${offsetTop}px`;
    overlay.style.left = `${offsetLeft}px`;
    overlay.style.width = overlayWidth > 0 ? `${overlayWidth}px` : '100%';
    overlay.style.height = overlayHeight > 0 ? `${overlayHeight}px` : '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.zIndex = '0';
    if (view.iframe) {
      view.iframe.style.position = 'relative';
      view.iframe.style.zIndex = '1';
      view.iframe.style.backgroundColor = 'transparent';
    }

    const highlightStyles = this.resolvePalette(this.appearance?.mode ?? 'light').highlight;
    this.highlightStyleKey = JSON.stringify(highlightStyles);

    const fragment = doc.createDocumentFragment();
    for (const mark of marks) {
      const group = doc.createElementNS(SVG_NS, 'g');
      group.classList.add('turnleaf-highlight');
      group.dataset.epubcfi = mark.cfi;
      for (const [attr, attrValue] of Object.entries(highlightStyles)) {
        group.setAttribute(attr, attrValue);
      }
      group.style.mixBlendMode = highlightStyles['mix-blend-mode'];
      for (const rect of mark.rects) {
        const node = doc.createElementNS(SVG_NS, 'rect');
        node.setAttribute('x', String(rect.left + scrollX));
        node.setAttribute('y', String(rect.top + scrollY));
        node.setAttribute('width', String(rect.width));
        node.setAttribute('height', String(rect.height));
        group.appendChild(node);
      }
      fragment.appendChild(group);
    }

    overlay.replaceChildren(fragment);
    if (overlay.parentNode !== container) {
      container.appendChild(overlay);
    }
    state.overlay = overlay;
  }

  private disposeHighlightView(view: EpubHighlightView | undefined): void {
    if (!view) return;
    this.resizingViews.delete(view);
    const state = this.activeViews.get(view);
    if (state) {
      if (state.onResize) view.off?.('resized', state.onResize);
      state.overlay?.remove();
      state.overlay = null;
      this.activeViews.delete(view);
      if (state.contents) this.cleanupContents(state.contents);
    }
    if (view.contents) this.cleanupContents(view.contents as unknown as Contents);
  }

  private async prepareContents(contents: Contents): Promise<void> {
    const readiness = this.getContentReadiness(contents);
    const frame = contents.window?.frameElement as Node | null | undefined;
    if (frame) this.contentsFrames.set(contents, frame);
    disableEpubSelectionListeners(contents as unknown as EpubRuntimeContents);
    try {
      await this.harden(contents);
      this.invalidateTextNodeCache(contents.document);
      if (!this.isContentsAlive(contents)) return;
      this.wrapContentsColumns(contents);
      this.refreshViewForContents(contents);
      this.registerContentFocusAndLinks(contents);
      this.syncVisibleColumnLinks();
    } finally {
      readiness.resolve();
    }
  }

  private async harden(contents: Contents): Promise<void> {
    await sanitizeEpubDocument(contents.document, this.stylesheetCache);
    if (this.themeCss) {
      this.applyThemeCssToDocument(contents.document, this.themeCss);
    }
  }

  private getContentReadiness(contents: Contents): ContentReadiness {
    const existing = this.contentReadiness.get(contents);
    if (existing) return existing;
    let resolve: () => void = () => {};
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const created: ContentReadiness = { promise, resolve };
    this.contentReadiness.set(contents, created);
    return created;
  }

  private installViewExpansion(rendition: Rendition): void {
    const manager = (rendition as unknown as ExpandableRendition).manager;
    if (!manager || typeof manager.createView !== 'function') return;
    if (typeof manager.clear === 'function') {
      const clear = manager.clear.bind(manager);
      manager.clear = (...args: unknown[]) => {
        for (const abort of [...this.pendingViewWaits]) {
          abort();
        }
        return clear(...args);
      };
    }
    const createView = manager.createView.bind(manager);
    manager.createView = (...args: unknown[]) => {
      const view = createView(...args);
      if (view && typeof view === 'object') {
        this.wrapViewLifecycle(view);
      }
      return view;
    };
  }

  private wrapViewLifecycle(view: ExpandableView): void {
    let destroyed = false;
    let displayInFlight = false;
    let callerAwaitsDisplay = false;
    let activeDisplaying: ExpandableRendition['displaying'] = undefined;
    let rejectDestroyed: (reason?: unknown) => void = () => {};
    const destroyedPromise = new Promise<never>((_resolve, reject) => {
      rejectDestroyed = reject;
    });
    destroyedPromise.catch(() => {});

    const abortPendingDisplay = () => {
      if (destroyed) return;
      destroyed = true;
      if (!displayInFlight) return;
      const error = createAbortedViewDisplayError();
      const expandableRendition = this.rendition as unknown as ExpandableRendition | null;
      if (expandableRendition && expandableRendition.displaying === activeDisplaying) {
        expandableRendition.displaying = undefined;
      }
      if (callerAwaitsDisplay) {
        activeDisplaying?.promise?.catch?.(() => {});
        activeDisplaying?.reject?.(error);
      } else {
        activeDisplaying?.resolve?.(undefined);
      }
      rejectDestroyed(error);
    };

    if (typeof view.destroy === 'function') {
      const destroy = view.destroy.bind(view);
      view.destroy = (...args: unknown[]) => {
        abortPendingDisplay();
        return destroy(...args);
      };
    }

    if (typeof view.display === 'function') {
      const display = view.display.bind(view);
      view.display = async (...args: unknown[]) => {
        callerAwaitsDisplay = this.displayOperationCount > 0;
        activeDisplaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
        displayInFlight = true;
        this.pendingViewWaits.add(abortPendingDisplay);
        try {
          const rawDisplayed = display(...args);
          rawDisplayed?.catch?.(() => {});
          const displayed = await Promise.race([rawDisplayed, destroyedPromise]);
          if (destroyed || !this.rendition || !view.contents) {
            throw createAbortedViewDisplayError();
          }
          const readiness = this.getContentReadiness(view.contents);
          await Promise.race([readiness.promise, destroyedPromise]);
          if (destroyed || !this.rendition || !view.contents) {
            throw createAbortedViewDisplayError();
          }
          this.expandStyledView(view);
          return displayed;
        } finally {
          displayInFlight = false;
          activeDisplaying = undefined;
          this.pendingViewWaits.delete(abortPendingDisplay);
        }
      };
    }
  }

  private expandStyledView(view: ExpandableView): void {
    if (!view.contents || view.displayed === false) return;
    const highlightView = view as unknown as EpubHighlightView;
    this.resizingViews.add(highlightView);
    try {
      (view.contents as unknown as ExpandableContents).resizeCheck?.();
      view.expand?.();
      this.invalidateVisualIndex(view.contents.document);
      view.pane?.render?.();
    } finally {
      this.resizingViews.delete(highlightView);
    }
    const highlightState = this.activeViews.get(highlightView);
    if (highlightState && this.isViewAlive(highlightView)) {
      this.syncViewHighlights(highlightView, highlightState, false);
    }
  }

  private expandActiveViews(rendition: Rendition): void {
    const views = (rendition as unknown as ExpandableRendition).views?.();
    if (!views || typeof views.forEach !== 'function') return;
    views.forEach((view) => {
      if (view && typeof view === 'object' && view.displayed !== false) {
        this.expandStyledView(view);
      }
    });
  }

  private addContentCleanup(contents: Contents, cleanup: () => void): void {
    const existing = this.contentCleanups.get(contents);
    if (existing) existing.push(cleanup);
    else this.contentCleanups.set(contents, [cleanup]);
  }

  private registerContentFocusAndLinks(contents: Contents): void {
    if (this.trackedContents.has(contents)) return;
    this.trackedContents.add(contents);
    this.bindEpubContainer(contents);
    const doc = contents.document;
    if (!doc?.addEventListener) return;

    const handleFocusIn = (event: FocusEvent) => {
      const rawTarget = event.target as Element | null;
      if (!rawTarget || rawTarget.nodeType !== 1 || rawTarget === this.aligningFocusTarget) return;
      if (rawTarget === doc.documentElement || rawTarget === doc.body) return;

      const container = this.bindEpubContainer(contents);
      if (
        container &&
        !this.isProgrammaticScrollAllowed() &&
        container.scrollLeft !== this.lockedScrollLeft
      ) {
        container.scrollLeft = this.lockedScrollLeft;
      }

      const focusTarget =
        (rawTarget.closest?.(
          'a[href], area[href], button, input, select, textarea, [tabindex]',
        ) as HTMLElement | null) ?? (rawTarget as HTMLElement);
      if (focusTarget === doc.documentElement || focusTarget === doc.body) return;

      const metrics = this.getViewportMetrics(contents);
      if (!metrics || this.isElementVisibleInViewport(focusTarget, contents, metrics)) {
        if (
          container &&
          !this.isProgrammaticScrollAllowed() &&
          container.scrollLeft !== this.lockedScrollLeft
        ) {
          container.scrollLeft = this.lockedScrollLeft;
        }
        return;
      }

      const cfi = this.cfiForElement(focusTarget, contents);
      if (!cfi || !this.rendition) return;
      void this.alignOffscreenFocus(cfi, focusTarget, contents);
    };

    const handleSelectionGuard = () => {
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      if (nonCollapsed || this.selectionActive) {
        if (this.touchGesture) this.touchGesture.aborted = true;
        if (this.mouseGesture) this.mouseGesture.aborted = true;
      }
      this.selectionActive = nonCollapsed;
    };

    const handleTouchCancel = () => {
      this.touchGesture = null;
      this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleCaptureClick = (event: MouseEvent) => {
      this.consumeSuppressedClick(event);
    };

    const handleDragStart = () => {
      if (this.mouseGesture) {
        this.mouseGesture.aborted = true;
      }
      this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleDragEnd = () => {
      this.mouseGesture = null;
      this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleActivationKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') {
        this.mouseGesture = null;
        this.cancelMouseClickUntil = 0;
        this.suppressClickUntil = 0;
      }
    };

    doc.addEventListener('click', handleCaptureClick, true);
    doc.addEventListener('dragstart', handleDragStart);
    doc.addEventListener('dragend', handleDragEnd);
    doc.addEventListener('keydown', handleActivationKeyDown, true);
    doc.addEventListener('focusin', handleFocusIn);
    doc.addEventListener('selectionchange', handleSelectionGuard);
    doc.addEventListener('touchcancel', handleTouchCancel);
    this.addContentCleanup(contents, () => {
      doc.removeEventListener('click', handleCaptureClick, true);
      doc.removeEventListener('dragstart', handleDragStart);
      doc.removeEventListener('dragend', handleDragEnd);
      doc.removeEventListener('keydown', handleActivationKeyDown, true);
      doc.removeEventListener('focusin', handleFocusIn);
      doc.removeEventListener('selectionchange', handleSelectionGuard);
      doc.removeEventListener('touchcancel', handleTouchCancel);
      if (doc.querySelectorAll) {
        for (const link of doc.querySelectorAll<HTMLElement>(`[${SAVED_TABINDEX_ATTR}]`)) {
          this.restoreSavedTabIndex(link);
        }
      }
    });
  }

  private consumeSuppressedClick(event?: Partial<Event> | null): boolean {
    if (event && typeof event === 'object' && this.suppressedClicks.has(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();
      return true;
    }
    const now = Date.now();
    const draggedMouse =
      now < this.cancelMouseClickUntil ||
      Boolean(this.mouseGesture?.aborted) ||
      (this.mouseGesture?.maxTravel ?? 0) > POINTER_DRAG_SLOP_PX;
    this.cancelMouseClickUntil = 0;
    this.mouseGesture = null;
    if (now >= this.suppressClickUntil && !draggedMouse) {
      return false;
    }
    if (event && typeof event === 'object') {
      this.suppressedClicks.add(event);
    }
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
    return true;
  }

  private hasNonCollapsedSelection(contents?: Contents): boolean {
    const selection = contents?.window?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed);
  }

  private getEventViewportPoint(
    point: { clientX?: number; clientY?: number; screenX?: number; screenY?: number },
    contents?: Contents,
  ): { x: number; y: number } | null {
    const rawX = point.clientX ?? point.screenX;
    const rawY = point.clientY ?? point.screenY ?? 0;
    if (typeof rawX !== 'number' || !Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      return null;
    }
    const frame = contents?.window?.frameElement as HTMLElement | null | undefined;
    if (frame && typeof frame.getBoundingClientRect === 'function') {
      const rect = frame.getBoundingClientRect();
      return { x: rect.left + rawX, y: rect.top + rawY };
    }
    return { x: rawX, y: rawY };
  }

  private cleanupContents(contents: Contents): void {
    this.unloadedContents.add(contents);
    this.invalidateTextNodeCache(contents.document);
    this.contentReadiness.get(contents)?.resolve();
    this.contentReadiness.delete(contents);
    const cleanups = this.contentCleanups.get(contents);
    if (cleanups) {
      for (const cleanup of cleanups) cleanup();
      this.contentCleanups.delete(contents);
    }
    this.trackedContents.delete(contents);
  }

  private restoreSavedTabIndex(element: HTMLElement): void {
    if (!element.hasAttribute(SAVED_TABINDEX_ATTR)) return;
    const saved = element.getAttribute(SAVED_TABINDEX_ATTR) ?? '';
    element.removeAttribute(SAVED_TABINDEX_ATTR);
    if (saved === '') element.removeAttribute('tabindex');
    else element.setAttribute('tabindex', saved);
  }

  private cfiForElement(element: Element, contents: Contents): string | null {
    try {
      const range = contents.document.createRange();
      range.selectNodeContents(element);
      const cfi = contents.cfiFromRange(range);
      if (cfi) return cfi;
    } catch {
      // Fall back to node CFI when element contents cannot form a range.
    }
    try {
      return contents.cfiFromNode?.(element) ?? null;
    } catch {
      return null;
    }
  }

  private async alignOffscreenFocus(
    cfi: string,
    element: HTMLElement,
    contents: Contents,
  ): Promise<void> {
    if (!this.rendition) return;
    try {
      await this.navigate(() => this.rendition!.display(cfi));
      const container = this.bindEpubContainer(contents);
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      if (element.isConnected && contents.document?.activeElement !== element) {
        this.aligningFocusTarget = element;
        try {
          element.focus({ preventScroll: true });
        } finally {
          this.aligningFocusTarget = null;
        }
      }
    } catch {
      // Ignore canceled or stale focus alignment when switching chapters.
    }
  }

  private bindEpubContainer(contents?: Contents): HTMLElement | null {
    const frameContainer = contents?.window?.frameElement?.closest?.(
      '.epub-container',
    ) as HTMLElement | null;
    const queriedContainer =
      frameContainer ?? this.viewportTarget?.querySelector<HTMLElement>('.epub-container') ?? null;
    if (queriedContainer && queriedContainer !== this.epubContainer) {
      this.epubContainer?.removeEventListener('scroll', this.handleContainerScroll);
      this.epubContainer = queriedContainer;
      this.lockedScrollLeft = queriedContainer.scrollLeft;
      queriedContainer.addEventListener('scroll', this.handleContainerScroll);
    }
    return this.epubContainer;
  }

  private isProgrammaticScrollAllowed(): boolean {
    const displaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
    return this.displayOperationCount > 0 || this.hasPendingUserNavigation() || Boolean(displaying);
  }

  private async runDisplayOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.displayOperationCount += 1;
    try {
      return await operation();
    } finally {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      this.syncVisibleColumnLinks();
    }
  }

  private getActiveContents(): Contents[] {
    const rendition = this.rendition as
      (Rendition & { getContents?: () => Contents | Contents[] }) | null;
    const fromRendition =
      typeof rendition?.getContents === 'function' ? rendition.getContents() : null;
    const list = Array.isArray(fromRendition)
      ? fromRendition
      : fromRendition
        ? [fromRendition]
        : [];
    const combined = list.length > 0 ? list : [...this.trackedContents];
    const currentIndex = this.current?.start?.index;
    if (typeof currentIndex === 'number') {
      const matching = combined.filter(
        (item) => item.sectionIndex === undefined || item.sectionIndex === currentIndex,
      );
      if (matching.length > 0) return matching;
    }
    return combined;
  }

  private getViewportMetrics(contents: Contents): {
    viewportWidth: number;
    viewportHeight: number;
    frameOffsetLeft: number;
    frameOffsetTop: number;
  } | null {
    const container = this.bindEpubContainer(contents) ?? this.viewportTarget;
    if (!container) return null;
    const viewportRect = container.getBoundingClientRect();
    const viewportWidth =
      viewportRect.width || container.clientWidth || this.viewportSize?.width || 0;
    const viewportHeight =
      viewportRect.height || container.clientHeight || this.viewportSize?.height || 0;
    if (viewportWidth <= 0) return null;

    const frame = contents.window?.frameElement as HTMLElement | null | undefined;
    if (!frame || typeof frame.getBoundingClientRect !== 'function') {
      return {
        viewportWidth,
        viewportHeight,
        frameOffsetLeft: this.epubContainer ? -this.epubContainer.scrollLeft : 0,
        frameOffsetTop: this.epubContainer ? -this.epubContainer.scrollTop : 0,
      };
    }

    const frameRect = frame.getBoundingClientRect();
    const rawLeft = frameRect.left - viewportRect.left;
    const rawTop = frameRect.top - viewportRect.top;
    const frameOffsetLeft =
      this.epubContainer &&
      this.epubContainer.scrollLeft !== 0 &&
      Math.abs(rawLeft - (frame.offsetLeft || 0)) < VIEWPORT_RECT_EPSILON
        ? (frame.offsetLeft || 0) - this.epubContainer.scrollLeft
        : rawLeft;
    const frameOffsetTop =
      this.epubContainer &&
      this.epubContainer.scrollTop !== 0 &&
      Math.abs(rawTop - (frame.offsetTop || 0)) < VIEWPORT_RECT_EPSILON
        ? (frame.offsetTop || 0) - this.epubContainer.scrollTop
        : rawTop;

    return { viewportWidth, viewportHeight, frameOffsetLeft, frameOffsetTop };
  }

  private getElementRects(element: Element): DOMRect[] {
    const clientRects =
      typeof element.getClientRects === 'function' ? Array.from(element.getClientRects()) : [];
    const nonEmpty = clientRects.filter((rect) => rect.width > 0 || rect.height > 0);
    if (nonEmpty.length > 0) return nonEmpty;
    if (typeof element.getBoundingClientRect === 'function') {
      const bounding = element.getBoundingClientRect();
      if (bounding.width > 0 || bounding.height > 0) return [bounding];
    }
    return [];
  }

  private isElementVisibleInViewport(
    element: Element,
    contents: Contents,
    precomputedMetrics?: {
      viewportWidth: number;
      viewportHeight: number;
      frameOffsetLeft: number;
      frameOffsetTop: number;
    },
  ): boolean {
    const metrics = precomputedMetrics ?? this.getViewportMetrics(contents);
    if (!metrics) return true;
    const rects = this.getElementRects(element);
    if (rects.length === 0) return false;
    const { viewportWidth, viewportHeight, frameOffsetLeft, frameOffsetTop } = metrics;
    return rects.some((rect) => {
      const left = frameOffsetLeft + rect.left;
      const right = frameOffsetLeft + rect.right;
      const horizontallyVisible =
        right > VIEWPORT_RECT_EPSILON && left < viewportWidth - VIEWPORT_RECT_EPSILON;
      if (!horizontallyVisible) return false;
      if (viewportHeight <= 0) return true;
      const top = frameOffsetTop + rect.top;
      const bottom = frameOffsetTop + rect.bottom;
      return bottom > VIEWPORT_RECT_EPSILON && top < viewportHeight - VIEWPORT_RECT_EPSILON;
    });
  }

  private resolveSingleCfiRange(cfi: string, contents?: Contents): Range | null {
    if (!cfi) return null;
    try {
      const fromContents = contents?.range?.(cfi);
      if (fromContents) return fromContents;
    } catch {
      // Try rendition range lookup next.
    }
    try {
      return this.rendition?.getRange?.(cfi) ?? null;
    } catch {
      return null;
    }
  }

  private resolveLocationRange(contents?: Contents): Range | null {
    const location = this.current ?? this.rendition?.location ?? null;
    const startCfi = location?.start?.cfi;
    if (!startCfi) return null;
    const endCfi = location?.end?.cfi ?? startCfi;
    const startRange = this.resolveSingleCfiRange(startCfi, contents);
    const endRange =
      endCfi === startCfi ? startRange : this.resolveSingleCfiRange(endCfi, contents);
    if (!startRange || !endRange) return null;
    const doc = startRange.startContainer.ownerDocument;
    if (!doc || doc !== endRange.endContainer.ownerDocument) return null;
    try {
      const range = doc.createRange();
      range.setStart(startRange.startContainer, startRange.startOffset);
      range.setEnd(endRange.endContainer, endRange.endOffset);
      return range;
    } catch {
      return null;
    }
  }

  private getFallbackPagePassages(contentsList: Contents[]): ReaderSelection[] {
    const location = this.current ?? this.rendition?.location ?? null;
    const startCfi = location?.start?.cfi ?? '';
    if (!startCfi) return [];
    const endCfi = location?.end?.cfi ?? startCfi;
    const primaryContents = contentsList[0];
    const pageRange = this.resolveLocationRange(primaryContents);
    let cfi = mergeCfiRange(startCfi, endCfi);
    let text = '';

    if (pageRange) {
      text = normalizePassageText(pageRange.toString());
      if (primaryContents?.cfiFromRange) {
        try {
          cfi = primaryContents.cfiFromRange(pageRange) || cfi;
        } catch {
          // Keep merged start..end CFI range fallback.
        }
      }
    }
    return cfi && text ? [{ cfi, text }] : [];
  }

  private observeViewport(target: HTMLElement): void {
    const initial = target.getBoundingClientRect();
    this.viewportSize = { width: Math.floor(initial.width), height: Math.floor(initial.height) };
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !this.rendition) return;
      const expandable = this.rendition as unknown as ExpandableRendition;
      if (!expandable.manager ? 'q' in expandable : expandable.manager.rendered === false) {
        return;
      }
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (!width || !height) return;
      if (this.viewportSize?.width === width && this.viewportSize.height === height) {
        this.pendingViewportResize = null;
        this.pendingManagerResize = false;
        return;
      }
      if (this.hasPendingPageTurn()) {
        this.pendingViewportResize = { width, height };
        return;
      }
      this.applyViewportResize(width, height);
    });
    this.resizeObserver.observe(target);
  }

  private applyViewportResize(width: number, height: number): void {
    if (!this.rendition) return;
    this.pendingViewportResize = null;
    this.pendingManagerResize = false;
    const stageSize = this.getManager()?._stageSize;
    const stageMatches =
      stageSize !== undefined &&
      Math.floor(stageSize.width ?? 0) === width &&
      Math.floor(stageSize.height ?? 0) === height;
    if (this.viewportSize?.width === width && this.viewportSize.height === height && stageMatches) {
      return;
    }
    this.viewportSize = { width, height };
    this.resizeRevision += 1;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.displayOperationCount += 1;
    try {
      this.rendition.resize(width, height);
    } finally {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      this.syncVisibleColumnLinks();
    }
  }

  private flushPendingViewportResize(): boolean {
    if (this.hasPendingPageTurn()) return false;
    if (this.pendingViewportResize) {
      const { width, height } = this.pendingViewportResize;
      this.pendingViewportResize = null;
      this.pendingManagerResize = false;
      this.applyViewportResize(width, height);
      return true;
    }
    if (this.pendingManagerResize) {
      this.pendingManagerResize = false;
      const rect = this.viewportTarget?.getBoundingClientRect();
      const width = Math.floor(rect?.width ?? 0);
      const height = Math.floor(rect?.height ?? 0);
      if (width > 0 && height > 0) {
        this.applyViewportResize(width, height);
        return true;
      }
      this.getManager()?.resize?.();
      return true;
    }
    return false;
  }

  private cfiToXPath(cfi: string, spineIndex: number): string | null {
    try {
      if (!this.rendition) return null;
      const range = this.rendition.getRange(cfi);
      let element =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      if (!element) return null;
      const parts: string[] = [];
      while (element && element.localName !== 'body' && element.localName !== 'html') {
        const tag = element.localName;
        let index = 1;
        for (
          let sibling = element.previousElementSibling;
          sibling;
          sibling = sibling.previousElementSibling
        ) {
          if (sibling.localName === tag) index += 1;
        }
        parts.push(`${tag}[${index}]`);
        element = element.parentElement;
      }
      return toKavitaXPath(`/${parts.reverse().join('/')}`, spineIndex);
    } catch {
      return null;
    }
  }

  private async displayAtGeneration(
    target: string | undefined,
    generation: number,
  ): Promise<boolean> {
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition) return false;
      if (!rendition.location?.start?.cfi) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      this.activeInitialDisplay = true;
      try {
        await this.runDisplayOperation(async () => {
          if (target === undefined) await rendition.display();
          else await rendition.display(target);
        });
        return this.isCurrentLocationOperation(generation);
      } catch (error) {
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (isAbortedViewDisplayError(error)) {
          if (this.resizeRevision !== resizeRevisionBefore && !rendition.location?.start?.cfi) {
            continue;
          }
          return false;
        }
        throw error;
      } finally {
        this.activeInitialDisplay = false;
      }
    }
    return false;
  }

  private async displayXPath(xpath: string, generation: number): Promise<boolean> {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation)) return false;
    const target = parseKavitaXPath(xpath);
    if (!target) return false;
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return false;
    try {
      await this.runDisplayOperation(() => rendition.display(section.href));
      if (!this.isCurrentLocationOperation(generation)) return false;
      if (target.contentXPath === '/html/body') return true;
      const contents = (rendition.getContents() as unknown as Contents[]).find(
        (item) => item.sectionIndex === target.spineIndex,
      );
      if (!contents) return false;
      const node = resolveContentXPath(contents.document, target.contentXPath);
      if (!node) return false;
      const cfi = this.cfiFromXPathNode(contents, node);
      if (!(contents.range(cfi) as Range | null)) return false;
      await this.runDisplayOperation(() => rendition.display(cfi));
      return this.isCurrentLocationOperation(generation);
    } catch {
      // A server XPath from a changed EPUB is not safe to guess around.
      return false;
    }
  }

  private cfiFromXPathNode(contents: Contents, node: Element): string {
    const walker = contents.document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (current.parentElement?.localName === 'style') continue;
      const offset = current.textContent?.search(/\S/) ?? -1;
      if (offset >= 0) {
        const range = contents.document.createRange();
        range.setStart(current, offset);
        range.collapse(true);
        return contents.cfiFromRange(range);
      }
    }
    return contents.cfiFromNode(node);
  }

  private async displayPercentage(percentage: number, generation: number): Promise<boolean> {
    if (!Number.isFinite(percentage) || !this.isCurrentLocationOperation(generation)) return false;
    const { sections } = this.getSpine();
    if (!sections.length) return false;
    const position = Math.max(0, Math.min(0.999, percentage));
    const section = sections[Math.floor(position * sections.length)];
    if (!section) return false;
    try {
      return await this.displayAtGeneration(section.href, generation);
    } catch {
      return false;
    }
  }

  private async navigate(display: () => Promise<unknown>, isPageTurn = false): Promise<void> {
    if (!isPageTurn && (this.pendingViewportResize || this.pendingManagerResize)) {
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.flushPendingViewportResize();
    }
    const generation = this.beginLocationOperation(true, isPageTurn);
    const sequence = this.turnSequence;
    this.inFlightTurnSequences.push(sequence);
    try {
      await this.runDisplayOperation(display);
    } catch (error) {
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
        this.resolvedTurnSequence = this.turnSequence;
        this.queuedReportTurnSequence = this.turnSequence;
        this.pageTurnTargetSequence = this.resolvedTurnSequence;
        this.resetUserNavigationMetadata();
        this.flushPendingViewportResize();
      }
      throw error;
    } finally {
      this.removeSequence(this.inFlightTurnSequences, sequence);
    }
  }

  private beginLocationOperation(userNavigation: boolean, isPageTurn = false): number {
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    if (userNavigation) {
      const hadPending = this.hasPendingUserNavigation();
      this.turnSequence += 1;
      if (isPageTurn) {
        this.pageTurnTargetSequence = this.turnSequence;
      }
      this.userNavigationOrigin = 'navigation';
      this.pendingLinkReturnTarget = null;
      if (!hadPending || !this.userNavigationStartCfi) {
        this.userNavigationStartCfi =
          this.current?.start.cfi ?? this.rendition?.location?.start.cfi ?? null;
      }
    } else {
      this.resolvedTurnSequence = this.turnSequence;
      this.queuedReportTurnSequence = this.turnSequence;
      this.pageTurnTargetSequence = this.turnSequence;
      this.pendingReports.length = 0;
      this.resetUserNavigationMetadata();
      this.flushPendingViewportResize();
    }
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    const start = this.current?.start ?? this.rendition?.location?.start;
    if (!start) return;
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.turnSequence += 1;
    this.userNavigationStartCfi = start.cfi;
    this.lastReportedUserCfi = null;
    this.userNavigationOrigin = 'link';
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: start.href };
  }

  private hasPendingUserNavigation(): boolean {
    return this.resolvedTurnSequence < this.turnSequence;
  }

  private hasPendingPageTurn(): boolean {
    return this.resolvedTurnSequence < this.pageTurnTargetSequence;
  }

  private resetUserNavigationMetadata(): void {
    this.userNavigationStartCfi = null;
    this.lastReportedUserCfi = null;
    this.userNavigationOrigin = 'navigation';
    this.pendingLinkReturnTarget = null;
  }

  private advanceResolvedTurnSequence(sequence: number): void {
    if (sequence > this.resolvedTurnSequence) {
      this.resolvedTurnSequence = sequence;
    }
    if (!this.hasPendingUserNavigation()) {
      this.queuedReportTurnSequence = this.turnSequence;
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.resetUserNavigationMetadata();
    }
  }

  private removeSequence(list: number[], sequence: number): void {
    const index = list.indexOf(sequence);
    if (index !== -1) list.splice(index, 1);
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private preserveCfi(cfi: string, generation: number): void {
    const rendition = this.rendition;
    if (
      !rendition ||
      !this.isCurrentLocationOperation(generation) ||
      this.hasPendingUserNavigation()
    ) {
      return;
    }
    const manager = this.getManager();
    if (!manager || !this.isLayoutUpToDate(manager)) {
      this.expandActiveViews(rendition);
    }
    void this.runDisplayOperation(() => rendition.display(cfi)).catch(() => {
      // The current passage may disappear while a reflow is being applied.
    });
  }

  private getManager(): EpubManagerLike | null {
    const rendition = this.rendition as (Rendition & { manager?: EpubManagerLike }) | null;
    return rendition?.manager ?? null;
  }

  private getAppearanceLayoutSignature(value: Appearance | null = this.appearance): string {
    if (!value) return '';
    return [
      value.fontFamily,
      value.fontSize,
      value.lineHeight,
      value.bottomMargin,
      value.paragraphSpacing,
      value.alignment,
      value.publisherStyles ? 1 : 0,
      value.hyphenation ? 1 : 0,
    ].join('|');
  }

  private isLayoutUpToDate(manager: EpubManagerLike): boolean {
    if (!this.appliedLayoutState || !manager._stageSize) return false;
    const stageWidth = Math.floor(manager._stageSize.width ?? 0);
    const stageHeight = Math.floor(manager._stageSize.height ?? 0);
    if (stageWidth <= 0 || stageHeight <= 0) return false;
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    return (
      this.appliedLayoutState.stageWidth === stageWidth &&
      this.appliedLayoutState.stageHeight === stageHeight &&
      this.appliedLayoutState.viewportWidth === viewportWidth &&
      this.appliedLayoutState.viewportHeight === viewportHeight &&
      this.appliedLayoutState.appearanceKey === this.getAppearanceLayoutSignature()
    );
  }

  private recordAppliedLayoutState(manager: EpubManagerLike): void {
    const stageWidth = Math.floor(manager._stageSize?.width ?? 0);
    const stageHeight = Math.floor(manager._stageSize?.height ?? 0);
    if (stageWidth > 0 && stageHeight > 0) {
      this.appliedLayoutState = {
        stageWidth,
        stageHeight,
        viewportWidth: this.viewportSize?.width ?? 0,
        viewportHeight: this.viewportSize?.height ?? 0,
        appearanceKey: this.getAppearanceLayoutSignature(),
      };
    } else {
      this.appliedLayoutState = null;
    }
  }

  private installRenditionHooks(): void {
    const rendition = this.rendition as
      | (Rendition & {
          manager?: EpubManagerLike;
          _layout?: EpubLayoutLike;
        })
      | null;
    if (!rendition) return;

    if (!this.patchedRenditions.has(rendition) && typeof rendition.reportLocation === 'function') {
      this.patchedRenditions.add(rendition);
      const originalReportLocation = rendition.reportLocation.bind(rendition);
      rendition.reportLocation = () => {
        let sequence = 0;
        if (this.queuedReportTurnSequence < this.turnSequence) {
          const nextUnqueued =
            Math.max(this.resolvedTurnSequence, this.queuedReportTurnSequence) + 1;
          sequence =
            this.inFlightTurnSequences.length > 1
              ? Math.min(this.turnSequence, nextUnqueued)
              : this.turnSequence;
          if (sequence > this.queuedReportTurnSequence) {
            this.queuedReportTurnSequence = sequence;
          }
        }
        const reportId = ++this.nextReportId;
        this.pendingReports.push({ id: reportId, turnSequence: sequence });
        const result = originalReportLocation();
        void Promise.resolve(result).then(() => {
          const finalize = () => {
            const index = this.pendingReports.findIndex((item) => item.id === reportId);
            if (index !== -1) {
              const [removed] = this.pendingReports.splice(index, 1);
              if (removed && removed.turnSequence > 0) {
                this.advanceResolvedTurnSequence(removed.turnSequence);
                this.flushPendingViewportResize();
              }
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => queueMicrotask(finalize));
          } else {
            queueMicrotask(finalize);
          }
        });
        return result;
      };
    }

    if (rendition._layout) {
      this.patchLayout(rendition._layout);
    }

    const manager = rendition.manager;
    if (!manager || this.patchedManagers.has(manager)) return;
    this.patchedManagers.add(manager);

    if (manager.layout) {
      this.patchLayout(manager.layout);
    }
    if (manager.mapping) {
      this.patchMapping(manager.mapping);
    }

    if (typeof manager.resize === 'function') {
      const originalResize = manager.resize.bind(manager);
      manager.resize = (width?: number, height?: number, epubcfi?: string) => {
        if (this.hasPendingPageTurn()) {
          const rect = this.viewportTarget?.getBoundingClientRect();
          const deferredWidth =
            typeof width === 'number' && width > 0
              ? Math.floor(width)
              : Math.floor(rect?.width ?? 0);
          const deferredHeight =
            typeof height === 'number' && height > 0
              ? Math.floor(height)
              : Math.floor(rect?.height ?? 0);
          if (deferredWidth > 0 && deferredHeight > 0) {
            this.pendingViewportResize = { width: deferredWidth, height: deferredHeight };
          } else {
            this.pendingManagerResize = true;
          }
          return;
        }
        originalResize(width, height, epubcfi);
      };
    }

    if (typeof manager.setLayout === 'function') {
      const originalSetLayout = manager.setLayout.bind(manager);
      manager.setLayout = (layout: EpubLayoutLike) => {
        this.patchLayout(layout);
        originalSetLayout(layout);
        this.invalidateVisualIndex();
        if (manager.mapping) this.patchMapping(manager.mapping);
      };
    }

    if (typeof manager.updateAxis === 'function') {
      const originalUpdateAxis = manager.updateAxis.bind(manager);
      manager.updateAxis = (axis: string, forceUpdate?: boolean) => {
        originalUpdateAxis(axis, forceUpdate);
        this.invalidateVisualIndex();
        if (manager.mapping) this.patchMapping(manager.mapping);
      };
    }

    if (typeof manager.updateLayout === 'function') {
      const originalUpdateLayout = manager.updateLayout.bind(manager);
      manager.updateLayout = () => {
        if (manager.layout) this.patchLayout(manager.layout);
        originalUpdateLayout();
        if (manager.layout) this.patchLayout(manager.layout);
        if (manager.mapping) this.patchMapping(manager.mapping);
        this.invalidateTextNodeCache();
        this.recordAppliedLayoutState(manager);
      };
    }

    if (
      typeof manager.currentLocation === 'function' &&
      typeof manager.paginatedLocation === 'function' &&
      typeof manager.scrolledLocation === 'function'
    ) {
      manager.currentLocation = () => {
        if (!this.isLayoutUpToDate(manager)) {
          manager.updateLayout?.();
        }
        if (manager.mapping) this.patchMapping(manager.mapping);
        if (manager.isPaginated && manager.settings?.axis === 'horizontal') {
          manager.location = manager.paginatedLocation!();
        } else {
          manager.location = manager.scrolledLocation!();
        }
        return manager.location;
      };
    }
  }

  private patchLayout(layout: EpubLayoutLike): void {
    if (this.patchedLayouts.has(layout) || typeof layout.format !== 'function') return;
    this.patchedLayouts.add(layout);
    const originalFormat = layout.format.bind(layout);
    layout.format = (contents: Contents, section?: unknown, axis?: string) => {
      if (
        this.themeCss &&
        contents?.document &&
        !contents.document.getElementById(TURNLEAF_STYLE_ID)
      ) {
        this.applyThemeCssToDocument(contents.document, this.themeCss);
      }
      this.wrapContentsColumns(contents);
      const formatted = originalFormat(contents, section, axis);
      this.invalidateVisualIndex(contents?.document);
      return formatted;
    };
  }

  private wrapContentsColumns(contents: Contents | null | undefined): void {
    if (!contents || this.patchedContents.has(contents)) {
      return;
    }
    this.patchedContents.add(contents);

    const contentsWithEvents = contents as Contents & {
      on?: ((event: string, listener: () => void) => void) | undefined;
      off?: ((event: string, listener: () => void) => void) | undefined;
    } & Record<string, unknown>;
    if (typeof contentsWithEvents.on === 'function') {
      const onContentsLayoutChange = () => {
        this.invalidateVisualIndex(contents.document);
      };
      contentsWithEvents.on('expand', onContentsLayoutChange);
      contentsWithEvents.on('resize', onContentsLayoutChange);
      this.addContentCleanup(contents, () => {
        contentsWithEvents.off?.('expand', onContentsLayoutChange);
        contentsWithEvents.off?.('resize', onContentsLayoutChange);
      });
    }

    for (const methodName of [
      'expand',
      'resizeCheck',
      'scaler',
      'fit',
      'css',
      'addClass',
      'removeClass',
      'addStylesheet',
      'addStylesheetRules',
    ]) {
      const originalMethod = contentsWithEvents[methodName];
      if (typeof originalMethod === 'function' && !('_isMockFunction' in originalMethod)) {
        const boundMethod = (originalMethod as (...args: unknown[]) => unknown).bind(contents);
        contentsWithEvents[methodName] = (...args: unknown[]) => {
          const result = boundMethod(...args);
          this.invalidateVisualIndex(contents.document);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return Promise.resolve(result).finally(() => {
              this.invalidateVisualIndex(contents.document);
            });
          }
          return result;
        };
      }
    }

    if (typeof contents.columns !== 'function') {
      return;
    }
    const originalColumns = contents.columns.bind(contents);
    contents.columns = (
      width: number,
      height: number,
      columnWidth: number,
      gap: number,
      dir: string,
    ) => {
      originalColumns(width, height, columnWidth, gap, dir);
      this.invalidateVisualIndex(contents.document);
      const appearance = this.appearance;
      const content = (contents.content ?? contents.document?.body) as HTMLElement | undefined;
      if (!appearance || !content?.style) return;

      const writingMode =
        typeof (contents as Contents & { writingMode?: () => string }).writingMode === 'function'
          ? contents.writingMode('')
          : '';
      const isVertical = typeof writingMode === 'string' && writingMode.startsWith('vertical');
      if (isVertical) return;

      content.style.setProperty('padding-top', '0.5rem', 'important');
      content.style.setProperty('padding-right', '0px', 'important');
      content.style.setProperty('padding-bottom', `${appearance.bottomMargin}px`, 'important');
      content.style.setProperty('padding-left', '0px', 'important');

      if (content.style.getPropertyValue('-webkit-column-gap')) {
        content.style.setProperty('-webkit-column-gap', '0px');
      }
      content.style.setProperty('column-gap', '0px');

      const layout = this.getManager()?.layout;
      if (layout) {
        layout.gap = 0;
        if (layout.props) layout.props.gap = 0;
      }
    };
  }

  private refreshViewForContents(contents: Contents): void {
    const manager = this.getManager();
    if (!manager?.views?.forEach || !manager.layout?.format) return;
    manager.views.forEach((view) => {
      if (view?.contents !== contents || view.displayed === false) return;
      const highlightView = view as unknown as EpubHighlightView;
      this.resizingViews.add(highlightView);
      try {
        manager.layout!.format!(contents, view.section, view.axis);
        view.expand?.();
        this.invalidateVisualIndex(contents.document);
        view.pane?.render?.();
      } finally {
        this.resizingViews.delete(highlightView);
      }
      const highlightState = this.activeViews.get(highlightView);
      if (highlightState && this.isViewAlive(highlightView)) {
        this.syncViewHighlights(highlightView, highlightState, true);
      }
    });
  }

  private patchMapping(mapping: EpubMappingLike): void {
    if (this.patchedMappings.has(mapping)) return;
    this.patchedMappings.add(mapping);

    mapping.splitTextNodeIntoRanges = (node: Node, splitter?: string): Range[] =>
      splitUntrimmedTextNodeIntoRanges(node, splitter);

    mapping.findTextStartRange = (node: Node, start: number, end: number): Range =>
      findTextStartRangeBinary(
        node,
        start,
        end,
        mapping.horizontal !== false,
        mapping.direction ?? 'ltr',
      );

    mapping.findTextEndRange = (node: Node, start: number, end: number): Range =>
      findTextEndRangeBinary(
        node,
        start,
        end,
        mapping.horizontal !== false,
        mapping.direction ?? 'ltr',
      );

    const resolvePageSpan = (start: number, end: number): number => {
      const layout = mapping.layout ?? this.getManager()?.layout;
      const layoutSpan = layout?.delta || layout?.columnWidth || layout?.pageWidth || 0;
      if (layoutSpan > 0) return layoutSpan;
      return end > start ? end - start : 0;
    };

    mapping.findStart = (root: Node, start: number, end: number): Range => {
      const doc = root.ownerDocument ?? (root as Document);
      const elementRoot =
        root.nodeType === Node.ELEMENT_NODE ? (root as Element) : (doc.body ?? doc.documentElement);
      if (!elementRoot) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        elementRoot,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end),
        'start',
      );
      if (!pageRanges) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      return pageRanges.start;
    };

    mapping.findEnd = (root: Node, start: number, end: number): Range => {
      const doc = root.ownerDocument ?? (root as Document);
      const elementRoot =
        root.nodeType === Node.ELEMENT_NODE ? (root as Element) : (doc.body ?? doc.documentElement);
      if (!elementRoot) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        elementRoot,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end),
        'end',
      );
      if (!pageRanges) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      return pageRanges.end;
    };

    mapping.page = (
      contents: Contents,
      cfiBase: string,
      start: number,
      end: number,
    ): EpubCfiPair | undefined => {
      const doc = contents?.document;
      const root = doc?.body;
      if (!doc || !root) return undefined;

      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        root,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end),
        'both',
      );
      if (!pageRanges) {
        const startRange = doc.createRange();
        startRange.selectNodeContents(root);
        const endRange = doc.createRange();
        endRange.selectNodeContents(root);
        return mapping.rangePairToCfiPair(cfiBase, { start: startRange, end: endRange });
      }

      return mapping.rangePairToCfiPair(cfiBase, pageRanges);
    };
  }

  private resolvePageRanges(
    doc: Document,
    root: Element,
    start: number,
    end: number,
    horizontal: boolean,
    direction: string,
    pageSpan: number,
    mode: 'start' | 'end' | 'both',
    allowRebuild = true,
  ): { start: Range; end: Range } | null {
    const sectionCache = this.getSectionCacheEntry(doc, root);
    const { nodes } = sectionCache;
    if (nodes.length === 0) return null;

    const probeRange = doc.createRange();
    let index = sectionCache.visualIndex;
    if (
      !index ||
      index.horizontal !== horizontal ||
      index.direction !== direction ||
      index.pageSpan !== pageSpan ||
      !this.isVisualIndexFresh(doc, root, index, probeRange)
    ) {
      index = buildSectionVisualIndex(
        nodes,
        horizontal,
        direction,
        pageSpan,
        captureDocumentLayoutSignature(doc, root),
        probeRange,
      );
      sectionCache.visualIndex = index;
    }

    if (index.entries.length === 0) {
      const firstNode = nodes[0]!;
      const lastNode = nodes[nodes.length - 1]!;
      const startRange =
        mode === 'end'
          ? doc.createRange()
          : findTextStartRangeBinary(firstNode, start, end, horizontal, direction);
      const endRange =
        mode === 'start'
          ? startRange
          : findTextEndRangeBinary(lastNode, start, end, horizontal, direction);
      return { start: startRange, end: endRange };
    }

    const { queryStart, queryEnd } = projectQueryInterval(start, end, horizontal, direction);
    const hasSpan = queryEnd > queryStart;
    const hi = lowerBoundFloat64(index.sortedAxisStarts, (value) =>
      hasSpan ? value >= queryEnd : value > queryEnd,
    );
    const lo = lowerBoundFloat64(index.prefixMaxEnds.subarray(0, hi), (value) =>
      hasSpan ? value > queryStart : value >= queryStart,
    );

    const overlapping: VisualTextNodeEntry[] = [];
    for (let i = lo; i < hi; i += 1) {
      const axisEnd = index.sortedAxisEnds[i]!;
      const axisStart = index.sortedAxisStarts[i]!;
      if (hasSpan ? axisEnd > queryStart || axisStart >= queryStart : axisEnd >= queryStart) {
        overlapping.push(index.sortedEntries[i]!);
      }
    }

    if (allowRebuild && overlapping.length > 0) {
      let staleCandidate = false;
      const stride = overlapping.length > 64 ? Math.ceil(overlapping.length / 32) : 1;
      for (let i = 0; i < overlapping.length; i += stride) {
        const candidate = overlapping[i]!;
        if (
          !rectsApproximatelyEqual(measureTextNodeRect(candidate.node, probeRange), candidate.rect)
        ) {
          staleCandidate = true;
          break;
        }
      }
      if (!staleCandidate && stride > 1) {
        const lastCandidate = overlapping[overlapping.length - 1]!;
        if (
          !rectsApproximatelyEqual(
            measureTextNodeRect(lastCandidate.node, probeRange),
            lastCandidate.rect,
          )
        ) {
          staleCandidate = true;
        }
      }
      if (staleCandidate) {
        sectionCache.visualIndex = null;
        return this.resolvePageRanges(
          doc,
          root,
          start,
          end,
          horizontal,
          direction,
          pageSpan,
          mode,
          false,
        );
      }
    }

    if (overlapping.length > 0 && index.isDomMonotone) {
      let minDomEntry = overlapping[0]!;
      let maxDomEntry = overlapping[0]!;
      for (let i = 1; i < overlapping.length; i += 1) {
        const entry = overlapping[i]!;
        if (entry.domIndex < minDomEntry.domIndex) minDomEntry = entry;
        if (entry.domIndex > maxDomEntry.domIndex) maxDomEntry = entry;
      }
      const startRange =
        mode === 'end'
          ? doc.createRange()
          : findTextStartRangeBinary(minDomEntry.node, start, end, horizontal, direction);
      const endRange =
        mode === 'start'
          ? startRange
          : findTextEndRangeBinary(maxDomEntry.node, start, end, horizontal, direction);
      return { start: startRange, end: endRange };
    }

    if (overlapping.length > 0) {
      const visualRanges = this.resolveOverlappingVisualRanges(
        overlapping,
        queryStart,
        queryEnd,
        horizontal,
        direction,
        mode,
      );
      if (visualRanges) return visualRanges;
    }

    const fallbackStartEntry =
      hi < index.sortedEntries.length
        ? index.sortedEntries[hi]!
        : this.findMaxAxisEndEntry(index.sortedEntries, index.sortedEntries.length);
    const fallbackEndEntry =
      hi > 0 ? this.findMaxAxisEndEntry(index.sortedEntries, hi) : index.sortedEntries[0]!;
    const startRange =
      mode === 'end'
        ? doc.createRange()
        : findTextStartRangeBinary(fallbackStartEntry.node, start, end, horizontal, direction);
    const endRange =
      mode === 'start'
        ? startRange
        : findTextEndRangeBinary(fallbackEndEntry.node, start, end, horizontal, direction);
    return { start: startRange, end: endRange };
  }

  private collectOverlappingEntryWords(
    entry: VisualTextNodeEntry,
    queryStart: number,
    queryEnd: number,
    horizontal: boolean,
    direction: string,
  ): VisualWordCandidate[] {
    const hasSpan = queryEnd > queryStart;
    const wordRanges = splitUntrimmedTextNodeIntoRanges(entry.node);
    let loWord = 0;
    let hiWord = wordRanges.length;

    if (hasSpan && wordRanges.length > 32) {
      let sawZeroRect = false;
      const lower = lowerBoundRanges(wordRanges, (rect) => {
        if (isZeroRect(rect)) {
          sawZeroRect = true;
          return true;
        }
        return projectAxisInterval(rect, horizontal, direction).axisEnd > queryStart;
      });
      if (!sawZeroRect) {
        const upper = lowerBoundRanges(wordRanges, (rect) => {
          if (isZeroRect(rect)) {
            sawZeroRect = true;
            return false;
          }
          return projectAxisInterval(rect, horizontal, direction).axisStart >= queryEnd;
        });
        if (!sawZeroRect && lower <= upper) {
          loWord = lower;
          hiWord = upper;
        }
      }
    }

    const candidates: VisualWordCandidate[] = [];
    for (let wordIndex = loWord; wordIndex < hiWord; wordIndex += 1) {
      const range = wordRanges[wordIndex]!;
      const rect = range.getBoundingClientRect();
      if (isZeroRect(rect)) continue;
      const { axisStart, axisEnd } = projectAxisInterval(rect, horizontal, direction);
      const overlapsPage = hasSpan
        ? axisStart < queryEnd && axisEnd > queryStart
        : axisStart <= queryEnd && axisEnd >= queryStart;
      if (!overlapsPage) continue;
      candidates.push({
        range,
        rect,
        axisStart,
        axisEnd,
        domIndex: entry.domIndex,
        wordIndex,
      });
    }
    return candidates;
  }

  private resolveOverlappingVisualRanges(
    overlapping: VisualTextNodeEntry[],
    queryStart: number,
    queryEnd: number,
    horizontal: boolean,
    direction: string,
    mode: 'start' | 'end' | 'both',
  ): { start: Range; end: Range } | null {
    const cachedWords = new Map<VisualTextNodeEntry, VisualWordCandidate[]>();
    const getWords = (entry: VisualTextNodeEntry): VisualWordCandidate[] => {
      const existing = cachedWords.get(entry);
      if (existing) return existing;
      const computed = this.collectOverlappingEntryWords(
        entry,
        queryStart,
        queryEnd,
        horizontal,
        direction,
      );
      cachedWords.set(entry, computed);
      return computed;
    };

    let bestStrictStart: VisualWordCandidate | null = null;
    let bestStraddleStart: VisualWordCandidate | null = null;
    let bestEnd: VisualWordCandidate | null = null;

    if (mode !== 'end') {
      const startOrder =
        overlapping.length > 1
          ? [...overlapping].sort((a, b) =>
              horizontal
                ? a.rect.top - b.rect.top || a.axisStart - b.axisStart || a.domIndex - b.domIndex
                : a.axisStart - b.axisStart || a.domIndex - b.domIndex,
            )
          : overlapping;

      for (const entry of startOrder) {
        if (
          bestStrictStart &&
          (horizontal
            ? entry.rect.top > bestStrictStart.rect.bottom + 2
            : entry.axisStart > bestStrictStart.axisStart + 2)
        ) {
          break;
        }
        for (const candidate of getWords(entry)) {
          if (candidate.axisStart >= queryStart) {
            if (
              !bestStrictStart ||
              compareVisualWordStart(candidate, bestStrictStart, horizontal, direction) < 0
            ) {
              bestStrictStart = candidate;
            }
          } else if (
            !bestStraddleStart ||
            compareVisualWordStart(candidate, bestStraddleStart, horizontal, direction) < 0
          ) {
            bestStraddleStart = candidate;
          }
        }
      }
    }

    if (mode !== 'start') {
      const endOrder =
        overlapping.length > 1
          ? [...overlapping].sort((a, b) =>
              horizontal
                ? b.rect.bottom - a.rect.bottom || b.axisEnd - a.axisEnd || b.domIndex - a.domIndex
                : b.axisEnd - a.axisEnd || b.domIndex - a.domIndex,
            )
          : overlapping;

      for (const entry of endOrder) {
        if (
          bestEnd &&
          (horizontal
            ? entry.rect.bottom < bestEnd.rect.top - 2
            : entry.axisEnd < bestEnd.axisEnd - 2)
        ) {
          break;
        }
        for (const candidate of getWords(entry)) {
          if (!bestEnd || compareVisualWordEnd(candidate, bestEnd, horizontal, direction) > 0) {
            bestEnd = candidate;
          }
        }
      }
    }

    const chosenStart = bestStrictStart ?? bestStraddleStart;
    if (mode === 'start') {
      return chosenStart ? { start: chosenStart.range, end: chosenStart.range } : null;
    }
    if (mode === 'end') {
      return bestEnd ? { start: bestEnd.range, end: bestEnd.range } : null;
    }
    if (!chosenStart || !bestEnd) return null;
    return {
      start: chosenStart.range,
      end: chosenStart.range === bestEnd.range ? bestEnd.range.cloneRange() : bestEnd.range,
    };
  }

  private findMaxAxisEndEntry(entries: VisualTextNodeEntry[], limit: number): VisualTextNodeEntry {
    let best = entries[0]!;
    for (let i = 1; i < limit; i += 1) {
      const candidate = entries[i]!;
      if (
        candidate.axisEnd > best.axisEnd ||
        (candidate.axisEnd === best.axisEnd && candidate.domIndex > best.domIndex)
      ) {
        best = candidate;
      }
    }
    return best;
  }

  private isVisualIndexFresh(
    doc: Document,
    root: Element,
    index: SectionVisualIndex,
    probeRange: Range,
  ): boolean {
    if (hasRunningDocumentAnimations(doc)) return false;
    if (index.layoutSignature !== captureDocumentLayoutSignature(doc, root)) return false;
    const count = index.entries.length;
    if (count === 0) return true;
    const sampleIndices =
      count <= 5
        ? Array.from({ length: count }, (_, idx) => idx)
        : [0, count >>> 2, count >>> 1, (count * 3) >>> 2, count - 1];
    let prevIdx = -1;
    for (const sampleIdx of sampleIndices) {
      if (sampleIdx === prevIdx) continue;
      prevIdx = sampleIdx;
      const sample = index.entries[sampleIdx]!;
      if (!rectsApproximatelyEqual(measureTextNodeRect(sample.node, probeRange), sample.rect)) {
        return false;
      }
    }
    return true;
  }

  private attachSectionLayoutObservers(doc: Document, entry: CachedSectionTextNodes): void {
    const cleanups: Array<() => void> = [];
    const invalidateIndex = () => {
      entry.visualIndex = null;
    };

    const observeTarget = doc.documentElement ?? entry.root;
    if (typeof MutationObserver === 'function' && observeTarget) {
      const handleRecords = (records: MutationRecord[]) => {
        let shouldInvalidateIndex = false;
        let shouldRebuildNodes = false;
        for (const record of records) {
          if (record.type === 'attributes') {
            const attr = record.attributeName?.toLowerCase() ?? '';
            if (attr === SAVED_TABINDEX_ATTR) continue;
            if (
              attr === 'tabindex' &&
              this.syncingColumnLinksDepth > 0 &&
              !documentStylesMentionTabIndex(doc)
            ) {
              continue;
            }
            shouldInvalidateIndex = true;
            if (attr === 'hidden') {
              shouldRebuildNodes = true;
            }
          } else if (record.type === 'characterData') {
            shouldInvalidateIndex = true;
            const parentTag = record.target.parentElement?.localName.toLowerCase() ?? '';
            if (parentTag !== 'style') {
              shouldRebuildNodes = true;
            }
          } else {
            shouldInvalidateIndex = true;
            shouldRebuildNodes = true;
          }
        }
        if (shouldRebuildNodes) {
          entry.nodesDirty = true;
        }
        if (shouldInvalidateIndex) {
          entry.visualIndex = null;
        }
      };
      const mutationObserver = new MutationObserver(handleRecords);
      mutationObserver.observe(observeTarget, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      entry.drainMutations = () => {
        const pending = mutationObserver.takeRecords();
        if (pending.length > 0) {
          handleRecords(pending);
        }
      };
      cleanups.push(() => {
        mutationObserver.disconnect();
        entry.drainMutations = null;
      });
    }

    if (typeof ResizeObserver === 'function') {
      const observedSizes = new WeakMap<Element, { width: number; height: number }>();
      const recordElementSize = (el: Element): { width: number; height: number } => {
        const htmlEl = el as HTMLElement;
        return {
          width: Math.round(htmlEl.scrollWidth || htmlEl.clientWidth || 0),
          height: Math.round(htmlEl.scrollHeight || htmlEl.clientHeight || 0),
        };
      };
      const resizeObserver = new ResizeObserver((entries) => {
        for (const resizeEntry of entries) {
          const target = resizeEntry.target;
          const nextSize = recordElementSize(target);
          const prevSize = observedSizes.get(target);
          observedSizes.set(target, nextSize);
          if (
            !prevSize ||
            prevSize.width !== nextSize.width ||
            prevSize.height !== nextSize.height
          ) {
            entry.visualIndex = null;
          }
        }
      });
      const targets =
        doc.documentElement && doc.documentElement !== entry.root
          ? [doc.documentElement, entry.root]
          : [entry.root];
      for (const target of targets) {
        observedSizes.set(target, recordElementSize(target));
        resizeObserver.observe(target);
      }
      cleanups.push(() => resizeObserver.disconnect());
    }

    if (typeof doc.addEventListener === 'function') {
      const docEvents = [
        'load',
        'error',
        'toggle',
        'focusin',
        'focusout',
        'transitionrun',
        'transitionstart',
        'transitionend',
        'transitioncancel',
        'animationstart',
        'animationiteration',
        'animationend',
        'animationcancel',
      ];
      for (const eventName of docEvents) {
        doc.addEventListener(eventName, invalidateIndex, true);
      }
      cleanups.push(() => {
        for (const eventName of docEvents) {
          doc.removeEventListener(eventName, invalidateIndex, true);
        }
      });
    }

    const win = doc.defaultView;
    if (win && typeof win.addEventListener === 'function') {
      const winEvents = ['resize', 'hashchange', 'popstate', 'orientationchange'];
      for (const eventName of winEvents) {
        win.addEventListener(eventName, invalidateIndex);
      }
      win.visualViewport?.addEventListener?.('resize', invalidateIndex);
      cleanups.push(() => {
        for (const eventName of winEvents) {
          win.removeEventListener(eventName, invalidateIndex);
        }
        win.visualViewport?.removeEventListener?.('resize', invalidateIndex);
      });
    }

    const fonts = (
      doc as Document & {
        fonts?: {
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      }
    ).fonts;
    if (fonts && typeof fonts.addEventListener === 'function') {
      fonts.addEventListener('loadingdone', invalidateIndex);
      fonts.addEventListener('loadingerror', invalidateIndex);
      cleanups.push(() => {
        fonts.removeEventListener?.('loadingdone', invalidateIndex);
        fonts.removeEventListener?.('loadingerror', invalidateIndex);
      });
    }

    entry.cleanup = () => {
      for (const fn of cleanups) {
        fn();
      }
    };
  }

  private getSectionCacheEntry(doc: Document, root: Element): CachedSectionTextNodes {
    const cached = this.sectionTextNodeCache.get(doc);
    if (cached && cached.root === root) {
      cached.drainMutations?.();
      const connected =
        !cached.nodesDirty &&
        (cached.nodes.length === 0
          ? (root.textContent?.trim().length ?? 0) === 0
          : root.contains(cached.nodes[0]!) &&
            root.contains(cached.nodes[cached.nodes.length - 1]!));
      if (connected) {
        return cached;
      }
      cached.nodes = collectEligibleSectionTextNodes(doc, root);
      cached.nodesDirty = false;
      cached.visualIndex = null;
      return cached;
    }

    cached?.cleanup?.();
    const entry: CachedSectionTextNodes = {
      root,
      nodes: collectEligibleSectionTextNodes(doc, root),
      nodesDirty: false,
      visualIndex: null,
      drainMutations: null,
      cleanup: null,
    };
    this.attachSectionLayoutObservers(doc, entry);
    this.sectionTextNodeCache.set(doc, entry);
    return entry;
  }

  private invalidateVisualIndex(doc?: Document | null): void {
    if (doc) {
      const entry = this.sectionTextNodeCache.get(doc);
      if (entry) entry.visualIndex = null;
      return;
    }
    for (const entry of this.sectionTextNodeCache.values()) {
      entry.visualIndex = null;
    }
  }

  private invalidateTextNodeCache(doc?: Document | null): void {
    if (doc) {
      const existing = this.sectionTextNodeCache.get(doc);
      existing?.cleanup?.();
      this.sectionTextNodeCache.delete(doc);
      return;
    }
    for (const existing of this.sectionTextNodeCache.values()) {
      existing.cleanup?.();
    }
    this.sectionTextNodeCache.clear();
  }

  private buildThemeCss(value: Appearance, palette: ResolvedReaderPalette): string {
    const family =
      value.fontFamily === 'book'
        ? 'Iowan Old Style, Georgia, serif'
        : value.fontFamily === 'accessible'
          ? 'Atkinson Hyperlegible, Verdana, sans-serif'
          : 'Avenir Next, Segoe UI, sans-serif';
    const hyphens = value.hyphenation ? 'auto' : 'none';
    const shouldResetDescendantColors = value.mode === 'dark' || !value.publisherStyles;
    const darkCalloutTint =
      value.mode === 'dark' && value.publisherStyles ? palette.calloutTint : null;
    const bodyTextAlign = value.publisherStyles ? value.alignment : `${value.alignment} !important`;
    const paragraphRule = value.publisherStyles
      ? `p { margin-bottom: ${value.paragraphSpacing}em; hyphens: ${hyphens}; }`
      : `p { margin-bottom: ${value.paragraphSpacing}em !important; text-align: ${value.alignment} !important; hyphens: ${hyphens} !important; }`;
    const linkSubtreeRule = shouldResetDescendantColors
      ? `a, a * { color: ${palette.link} !important; background-color: transparent !important; }`
      : `a, a * { color: ${palette.link} !important; }`;
    const rules = [
      `html { background: transparent !important; background-color: transparent !important; color-scheme: ${value.mode}; box-sizing: border-box; touch-action: pan-y; }`,
      `body { color: ${palette.text} !important; background: transparent !important; background-color: transparent !important; font-family: ${family} !important; font-size: ${value.fontSize}px !important; line-height: ${value.lineHeight} !important; text-align: ${bodyTextAlign}; padding: 0.5rem 0 ${value.bottomMargin}px 0 !important; box-sizing: border-box; touch-action: pan-y; }`,
      paragraphRule,
    ];
    if (shouldResetDescendantColors) {
      rules.push(
        `${DESCENDANT_COLOR_RESET_SELECTOR} { color: ${palette.text} !important; background-color: transparent !important; }`,
      );
    }
    if (darkCalloutTint) {
      rules.push(`blockquote, aside, pre, th { background-color: ${darkCalloutTint} !important; }`);
    }
    rules.push(
      'img, svg, video, canvas, table, pre, blockquote { max-width: 100% !important; }',
      'img { height: auto !important; }',
      `a { color: ${palette.link} !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }`,
      linkSubtreeRule,
      `a:link, a:visited, a:hover, a:active { color: ${palette.link} !important; text-decoration: underline !important; text-decoration-line: underline !important; }`,
      `a:focus-visible { outline: 3px solid ${palette.focusOuter} !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px ${palette.focusInner} !important; border-radius: 2px; }`,
      `::selection { background: ${palette.selection} !important; }`,
    );
    return rules.join('\n');
  }

  private syncThemeCss(css: string): void {
    const rawContents = (this.rendition?.getContents?.() ?? []) as unknown;
    const list = Array.isArray(rawContents) ? rawContents : [rawContents];
    const documents = new Set<Document>();
    const apply = (doc: Document | null | undefined) => {
      if (doc && !documents.has(doc)) {
        documents.add(doc);
        this.applyThemeCssToDocument(doc, css);
      }
    };
    for (const item of [...list, ...this.trackedContents]) {
      apply((item as Contents | null | undefined)?.document);
    }
    (this.rendition as unknown as ExpandableRendition | null)?.views?.()?.forEach?.((view) => {
      if (view && typeof view === 'object' && view.displayed !== false) {
        apply(view.contents?.document);
      }
    });
  }

  private applyThemeCssToDocument(document: Document | null | undefined, css: string): void {
    if (!document) return;
    let style = document.getElementById(TURNLEAF_STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      const head =
        document.head ??
        document.documentElement?.insertBefore(
          document.createElement('head'),
          document.documentElement.firstChild,
        );
      if (!head) return;
      style = document.createElement('style');
      style.id = TURNLEAF_STYLE_ID;
      head.appendChild(style);
    }
    if (style.textContent !== css) {
      style.textContent = css;
      this.invalidateVisualIndex(document);
    }
  }

  private getSpine(): NonNullable<ReaderSession['spine']> {
    if (this.spine) return this.spine;
    const sections: SpineSection[] = [];
    const indexes = new Map<string, number>();
    const spineHrefs: string[] = [];
    this.book.spine.each((section: SpineSection) => {
      if (!indexes.has(section.href)) indexes.set(section.href, sections.length);
      sections.push(section);
      spineHrefs.push(section.href);
    });
    const hrefs = createSpineHrefLookup(spineHrefs);
    this.spine = { sections, indexes, hrefs };
    return this.spine;
  }

  private navigationBasePath(): string {
    const packaging = (
      this.book as typeof this.book & {
        packaging?: { navPath?: string | false; ncxPath?: string | false };
      }
    ).packaging;
    const navPath = typeof packaging?.navPath === 'string' ? packaging.navPath.trim() : '';
    if (navPath) return navPath;
    const ncxPath = typeof packaging?.ncxPath === 'string' ? packaging.ncxPath.trim() : '';
    return ncxPath;
  }

  private resolveDisplayTarget(href: string): string {
    const trimmed = href.trim();
    if (!trimmed) return href;
    if (trimmed.startsWith('#')) {
      const spineById = (
        this.book.spine as typeof this.book.spine & {
          spineById?: Record<string, number | undefined>;
        }
      ).spineById;
      if (spineById && spineById[trimmed.slice(1)] !== undefined) {
        return trimmed;
      }
    }
    const { hrefs } = this.getSpine();
    const currentHref = this.current?.start.href ?? this.rendition?.location?.start.href ?? null;
    return resolveDisplayHref(trimmed, this.navigationBasePath(), hrefs, currentHref);
  }

  private pageIndex(page: number, total: number): number {
    const container = this.epubContainer;
    if (total > 1 && container && container.clientWidth > 0 && container.scrollLeft > 0) {
      const scrolledPage = Math.min(
        total - 1,
        Math.round(container.scrollLeft / container.clientWidth),
      );
      return Math.max(0, page - 1, scrolledPage);
    }
    return Math.max(0, page - 1);
  }

  private resolvePalette(mode: ReadingMode): ResolvedReaderPalette {
    const root = document.documentElement;
    const theme = root.dataset.theme ?? '';
    const cacheKey = `${mode}\0${theme}\0${root.dataset.mode ?? ''}\0${root.getAttribute('style') ?? ''}`;
    const cached = this.paletteCache.get(cacheKey);
    if (cached) return cached;
    const computed = getComputedStyle(root);
    const resolved = resolveReaderPalette(mode, (token) => computed.getPropertyValue(token), {
      eink: theme === 'eink',
    });
    this.paletteCache.set(cacheKey, resolved);
    return resolved;
  }

  private syncHighlightUnderlayStacking(): void {
    const root = this.viewportTarget;
    if (!root) return;
    for (const svg of root.querySelectorAll<SVGElement>('.epub-view > svg')) {
      svg.style.zIndex = '0';
    }
    for (const frame of root.querySelectorAll<HTMLElement>('.epub-view > iframe')) {
      frame.style.position = 'relative';
      frame.style.zIndex = '1';
      frame.style.backgroundColor = 'transparent';
    }
  }
}
