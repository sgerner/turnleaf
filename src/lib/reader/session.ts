import ePub, { type Book, type Contents, type Location, type Rendition } from 'epubjs';
import type { RenditionOptions } from 'epubjs/types/rendition';
import { activeElement } from '../a11y/modal-focus';
import type { Appearance, ReadingMode } from './appearance';
import { resolveReaderPalette, type ResolvedReaderPalette } from './color-contrast';
import {
  MAX_STORED_EXCERPT_LENGTH,
  buildDocumentTextMap,
  extractSelectionContext,
  findExcerptMatchInDocument,
  findExcerptRangeInDocument,
  getEpubCfiConstructor,
  normalizeSpineHref,
  normalizeWhitespace,
  parseRuntimeCfi,
  recordRangeInTextMap,
  validateAndClampReadingCfi,
  validateHighlightRangeInDocument,
  type ClaimedTextSpan,
  type DocumentTextMap,
  type EpubCfiConstructor,
  type ReaderAnnotationDisplayResult,
  type ReaderCfiDisplayStatus,
  type ReaderHighlightInput,
  type ReaderHighlightResolution,
  type RenderedEpubView,
  type RuntimeParsedCfi,
} from './cfi-anchors';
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

export {
  findExcerptRangeInDocument,
  type ReaderAnnotationDisplayResult,
  type ReaderCfiDisplayStatus,
  type ReaderHighlightInput,
  type ReaderHighlightResolution,
};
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
  href?: string;
  prefix?: string;
  suffix?: string;
}

export interface ReaderIllustration {
  src: string;
  alt: string;
  caption: string;
  naturalWidth: number;
  naturalHeight: number;
  revokeOnClose: boolean;
}

export interface ResolvedAnnotationLocation {
  href: string;
  spineIndex: number;
  percentage: number;
}

export function parseCfiSpineIndex(cfi: string): number | null {
  const trimmed = cfi.trim();
  if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(8, -1);
  const base = inner.split('!', 1)[0] ?? '';
  const steps = base.split('/').filter(Boolean);
  const spineStep = steps[1];
  if (!spineStep) return null;
  const match = spineStep.match(/^(\d+)(?:\[.*\])?$/);
  if (!match?.[1]) return null;
  const stepNumber = Number(match[1]);
  if (!Number.isInteger(stepNumber) || stepNumber < 2 || stepNumber % 2 !== 0) return null;
  return stepNumber / 2 - 1;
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
  if (
    target?.closest?.('button, a, input, select, textarea, audio, video, [contenteditable="true"]')
  ) {
    return null;
  }
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') return 'previous';
  if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') return 'next';
  return null;
}

interface SpineSection {
  id?: string | null;
  idref?: string | null;
  cfiBase?: string;
  href: string;
  index: number;
  url?: string | undefined;
  document?: Document | undefined;
  contents?: Element | undefined;
  output?: string | undefined;
  hooks?: EpubSpineHooks | undefined;
  load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
  render?: ((request?: (url: string) => Promise<Document>) => Promise<string>) | undefined;
  cfiFromRange: (range: Range) => string;
  unload: () => void;
}

interface EpubSpineContentHook {
  context?: unknown;
  register?:
    | ((callback: (document: Document, section: SpineSection) => Promise<void> | void) => void)
    | undefined;
  deregister?: ((callback: (...args: unknown[]) => unknown) => void) | undefined;
  list?: (() => unknown) | undefined;
  trigger?: ((...args: unknown[]) => Promise<unknown> | unknown) | undefined;
}

interface EpubSpineSerializeHook {
  register?:
    | ((callback: (output: string, section: SpineSection) => Promise<void> | void) => void)
    | undefined;
  trigger?: ((...args: unknown[]) => Promise<unknown> | unknown) | undefined;
}

interface EpubSpineHooks {
  content?: EpubSpineContentHook | undefined;
  serialize?: EpubSpineSerializeHook | undefined;
}

interface EpubArchiveLike {
  urlCache?: Record<string, string> | undefined;
  getText?: ((url: string) => Promise<string> | undefined) | undefined;
  createUrl?:
    ((url: string, options?: { base64?: boolean | undefined }) => Promise<string>) | undefined;
}

interface EpubResourcesLike {
  urls?: unknown;
  cssUrls?: unknown;
  replacementUrls?: unknown;
  settings?:
    | {
        replacements?: string | undefined;
        archive?: EpubArchiveLike | undefined;
        resolver?: ((href: string) => string) | undefined;
        request?: ((path: string, type: string) => Promise<string> | undefined) | undefined;
      }
    | undefined;
  substitute?: ((content: string, url?: string) => string) | undefined;
  createUrl?: ((url: string) => Promise<string>) | undefined;
  replaceCss?: ((archive?: unknown, resolver?: unknown) => Promise<unknown>) | undefined;
  createCssFile?:
    | ((href: string, archive?: unknown, resolver?: unknown) => Promise<string | undefined>)
    | undefined;
}

export interface EpubBookLike {
  archived?: boolean | undefined;
  archive?: EpubArchiveLike | undefined;
  loaded?:
    | {
        resources?: Promise<unknown> | undefined;
        spine?: Promise<unknown> | undefined;
      }
    | undefined;
  resources?: EpubResourcesLike | undefined;
  spine?:
    | {
        hooks?: EpubSpineHooks | undefined;
        spineItems?: SpineSection[] | undefined;
        get?: ((target?: unknown) => SpineSection | null | undefined) | undefined;
        each?: ((visit: (section: SpineSection) => void) => void) | undefined;
      }
    | undefined;
}

interface EpubTocItem {
  label: string;
  href: string;
  subitems?: EpubTocItem[];
}

const TURNLEAF_STYLE_ID = 'epubjs-inserted-css-turnleaf';

interface ActiveDisplayContext {
  generation: number;
  signal: AbortSignal;
  isAborted: () => boolean;
}

type PaginatedRenditionOptions = RenditionOptions & {
  gap?: number;
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SELECTION_DEBOUNCE_MS = 120;

interface EpubRuntimeContents {
  document: Document;
  window: Window;
  cfiBase?: string;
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
  section?: { index?: number; href?: string; cfiBase?: string };
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: EpubRuntimeContents;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
}

interface ActiveHighlightViewState {
  sectionIndex: number | null;
  sectionHref: string;
  candidateSignature: string;
  overlay: SVGSVGElement | null;
  contents: Contents | null;
  onResize: (() => void) | null;
}

interface ViewHighlightCandidate {
  annotation: ReaderHighlightInput;
  parsed: RuntimeParsedCfi | null;
  authoritative: boolean;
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

function buildHighlightCandidateSignature(
  candidates: ReadonlyArray<{ annotation: ReaderHighlightInput }>,
): string {
  if (candidates.length === 0) return '';
  return candidates
    .map(({ annotation }) =>
      [
        annotation.id ?? '',
        annotation.cfi.trim(),
        annotation.href ?? '',
        annotation.excerpt ?? '',
        annotation.prefix ?? '',
        annotation.suffix ?? '',
      ].join('\u001f'),
    )
    .join('\u001e');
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
  iframe?: unknown;
  element?: { style?: { visibility?: string } | undefined } | undefined;
  stopExpanding?: boolean | undefined;
  load?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  render?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  display?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  hide?: ((...args: unknown[]) => unknown) | undefined;
  destroy?: ((...args: unknown[]) => unknown) | undefined;
  expand?: ((force?: boolean) => void) | undefined;
  width?: (() => unknown) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface ActiveRenditionDisplay {
  readonly target: string | undefined;
  readonly generation: number;
  readonly isAborted: () => boolean;
  readonly shouldSuppressReportLocation: () => boolean;
  readonly managerPromises: Promise<unknown>[];
  readonly pendingViews: Set<() => void>;
}

interface RenditionViewCollection {
  forEach?: ((callback: (view: ExpandableView) => void) => void) | undefined;
}

interface QueuedRenditionTask {
  task?: ((...args: unknown[]) => unknown) | undefined;
  args?: IArguments | unknown[] | undefined;
  deferred?:
    | {
        resolve?: ((value?: unknown) => void) | undefined;
        reject?: ((reason?: unknown) => void) | undefined;
      }
    | undefined;
  promise?: Promise<unknown> | undefined;
}

interface AbortedDisplayGuard {
  target: string | undefined;
  collapsedTargetCfi: string | null;
  targetSectionHref: string | null;
  preDisplayCfi: string | null;
  preDisplayHref: string;
  preDisplayLocation: Location | null;
  abortedAtGeneration: number;
  standaloneAbort: boolean;
  restoredAtGeneration: number | null;
  settled: boolean;
}

interface ExpandableRendition {
  q?:
    | {
        _q?: QueuedRenditionTask[] | undefined;
        enqueue?: ((...args: unknown[]) => Promise<unknown>) | undefined;
      }
    | undefined;
  _display?: ((...args: unknown[]) => unknown) | undefined;
  reportLocation?: ((...args: unknown[]) => unknown) | undefined;
  located?: ((location: unknown) => Location | undefined) | undefined;
  emit?: ((event: string, ...args: unknown[]) => unknown) | undefined;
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
        display?: ((...args: unknown[]) => unknown) | undefined;
        clear?: ((...args: unknown[]) => unknown) | undefined;
        createView?: ((...args: unknown[]) => ExpandableView) | undefined;
        currentLocation?: (() => unknown) | undefined;
      }
    | undefined;
  views?: (() => RenditionViewCollection | null | undefined) | undefined;
}

const ABORTED_VIEW_DISPLAY = 'TurnleafViewDisplayAborted';
const ABORTED_SPINE_SANITIZE = 'TurnleafSpineSanitizeAborted';

function createAbortedViewDisplayError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = ABORTED_VIEW_DISPLAY;
  return error;
}

function isAbortedViewDisplayError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_VIEW_DISPLAY;
}

function createAbortedSpineSanitizeError(): Error {
  const error = new Error('EPUB chapter sanitization aborted before serialization.');
  error.name = ABORTED_SPINE_SANITIZE;
  return error;
}

function isAbortedSpineSanitizeError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_SPINE_SANITIZE;
}

type EpubReferenceKind = 'link' | 'media' | 'resource' | 'stylesheet';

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

const MAX_STYLESHEET_CACHE_ENTRIES = 32;
export const MAX_STYLESHEET_IMPORT_DEPTH = 4;
export const MAX_STYLESHEET_IMPORT_COUNT = 16;
export const MAX_CSS_INPUT_LENGTH = 512 * 1024;
export const MAX_CSS_FUNCTION_DEPTH = 32;
export const MAX_CSS_TOKEN_BUDGET = 200_000;
const MAX_CSS_DATA_URI_LENGTH = MAX_CSS_INPUT_LENGTH * 3 + 128;

const SAFE_DATA_IMAGE = /^data:image\/(?:gif|jpe?g|png|webp|avif);base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_FONT =
  /^data:(?:font\/(?:woff2?|ttf|otf|sfnt|collection|opentype|truetype)|application\/(?:font-woff2?|font-sfnt|vnd\.ms-opentype|x-font-(?:ttf|truetype|opentype|otf|woff)))(?:;charset=[a-z0-9._-]+)?;base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_MEDIA =
  /^data:(?:audio\/(?:aac|flac|mp3|mp4|mpeg|ogg|opus|vorbis|wav|wave|webm|x-aac|x-aiff|x-flac|x-m4a|x-pn-wav|x-wav|vnd\.wave)|video\/(?:mp4|ogg|quicktime|webm|x-m4v));base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_STYLESHEET = /^data:text\/css(?:;charset=[^;,\r\n]+)?(?:;base64)?,/i;
const BASE64_PAYLOAD = /^[a-z0-9+/=\t\r\n ]*$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CSS_CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CSS_REQUIRES_TOKENIZATION = /[@(<>\\\u0000-\u0008\u000b-\u001f\u007f]|\/\*/;
const EPUB_ARCHIVE_ORIGIN = 'https://epub.turnleaf.invalid';
const EPUBJS_THEME_STYLE_PREFIX = 'epubjs-inserted-css-';
const AUTHOR_COLOR_PROPERTIES = new Set(['color', 'background', 'background-color']);
const DESCENDANT_COLOR_RESET_SELECTOR =
  ':where(body *:not(a):not(a *):not(svg):not(svg *):not(img):not(video):not(canvas))';

/**
 * Local-only Content Security Policy prepended into every sanitized EPUB chapter `<head>`
 * before `Section.render()` serializes `iframe.srcdoc` (intersecting with parent `index.html`):
 * - Restrictive defaults retained: `default-src 'none'`, `script-src 'none'` (alongside iframe
 *   `sandbox="allow-same-origin"` without `allow-scripts`), `connect-src 'none'`, `frame-src 'none'`,
 *   `object-src 'none'`, `form-action 'none'`, `manifest-src 'none'`, and `worker-src 'none'`.
 * - `base-uri 'self'`: required for `epub.js` `replaceBase` (`<base href="${origin}${section.url}">`)
 *   on Android (`https://localhost`) and iOS (`capacitor://localhost`), blocking external `<base>`.
 * - `style-src 'self' 'unsafe-inline' data: blob:`: required for sanitized `<style>` blocks, author
 *   inline `style` attributes when `publisherStyles` is enabled, `epub.js` theme & column pagination
 *   styles, and sanitized `blob:`/`data:` manifest stylesheets.
 * - `font-src`, `img-src`, and `media-src` `'self' data: blob:`: required for packaged EPUB fonts,
 *   raster/SVG images, and `<audio>`/`<video>` media unpacked into same-origin `blob:` or allowlisted
 *   base64 `data:` URLs while blocking all remote `http:`/`https:` targets.
 */
export const EPUB_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'self'",
  "connect-src 'none'",
  "font-src 'self' data: blob:",
  "form-action 'none'",
  "frame-src 'none'",
  "img-src 'self' data: blob:",
  "manifest-src 'none'",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "worker-src 'none'",
].join('; ');
const PASSAGE_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';
const FOCUSABLE_LINK_SELECTOR = 'a[href], area[href]';
const SAVED_TABINDEX_ATTR = 'data-turnleaf-tabindex';
const VIEWPORT_RECT_EPSILON = 0.5;
const POINTER_DRAG_THRESHOLD_PX = 8;
const RECENT_SCROLL_GUARD_MS = 200;
const HORIZONTAL_CLIP_OVERFLOWS = new Set(['auto', 'scroll', 'hidden', 'clip']);
const SVG_DIMENSION_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i;

function computeHorizontalBoxBorders(element: Element, win: Window): number {
  const style = win.getComputedStyle(element);
  return (
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.marginRight) || 0) +
    (Number.parseFloat(style.marginLeft) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0) +
    (Number.parseFloat(style.borderLeftWidth) || 0)
  );
}

export function measureClampedContentsTextWidth(contents: {
  document?: Document | null;
  content?: HTMLElement | null;
  window?: Window | null;
}): number {
  const doc = contents.document;
  const content = contents.content ?? doc?.body ?? null;
  if (!doc || !content) return 0;
  const win = contents.window ?? doc.defaultView ?? window;
  const borderWidth = computeHorizontalBoxBorders(content, win);

  const clipContainers = new Set<Element>();
  for (const element of content.querySelectorAll('*')) {
    const overflowX = win.getComputedStyle(element).overflowX;
    if (HORIZONTAL_CLIP_OVERFLOWS.has(overflowX)) {
      clipContainers.add(element);
    }
  }

  let rawWidth: number;
  if (clipContainers.size === 0) {
    const range = doc.createRange();
    range.selectNodeContents(content);
    rawWidth = range.getBoundingClientRect().width;
  } else {
    const ancestors = new Set<Element>([content]);
    for (const clip of clipContainers) {
      for (
        let parent = clip.parentElement;
        parent && parent !== content;
        parent = parent.parentElement
      ) {
        ancestors.add(parent);
      }
    }

    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    const includeRect = (rect: DOMRect | DOMRectReadOnly) => {
      if (rect.width <= 0 && rect.height <= 0) return;
      if (rect.left < minLeft) minLeft = rect.left;
      if (rect.right > maxRight) maxRight = rect.right;
    };
    const range = doc.createRange();
    const visitChildren = (parent: Element) => {
      let runStart: ChildNode | null = null;
      let runEnd: ChildNode | null = null;
      const flushRun = () => {
        if (!runStart || !runEnd) return;
        range.setStartBefore(runStart);
        range.setEndAfter(runEnd);
        includeRect(range.getBoundingClientRect());
        runStart = null;
        runEnd = null;
      };
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const childElement = child as Element;
          if (clipContainers.has(childElement)) {
            flushRun();
            includeRect(childElement.getBoundingClientRect());
            continue;
          }
          if (ancestors.has(childElement)) {
            flushRun();
            visitChildren(childElement);
            continue;
          }
        }
        if (!runStart) runStart = child;
        runEnd = child;
      }
      flushRun();
    };
    visitChildren(content);
    rawWidth = maxRight > minLeft ? maxRight - minLeft : 0;
  }

  return Math.round(rawWidth + borderWidth);
}

const epubContentsClass = (
  ePub as unknown as {
    Contents?: {
      prototype?: {
        textWidth?: (this: Contents) => number;
      };
    };
  }
).Contents;
if (epubContentsClass?.prototype) {
  epubContentsClass.prototype.textWidth = function clampedContentsTextWidth(
    this: Contents,
  ): number {
    return measureClampedContentsTextWidth(
      this as unknown as {
        document?: Document | null;
        content?: HTMLElement | null;
        window?: Window | null;
      },
    );
  };
}

function createEpubElement<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tagName: K,
): HTMLElementTagNameMap[K] {
  const namespace = document.documentElement?.namespaceURI;
  return (
    namespace ? document.createElementNS(namespace, tagName) : document.createElement(tagName)
  ) as HTMLElementTagNameMap[K];
}

function isSameOriginBlobUrl(value: string, baseURI?: string): boolean {
  if (!value.toLowerCase().startsWith('blob:')) return false;
  const inner = value.slice(5).trim();
  if (inner.toLowerCase().startsWith('nodedata:')) return true;
  try {
    const innerUrl = new URL(inner);
    const normalizedBase = baseURI?.toLowerCase().startsWith('blob:') ? baseURI.slice(5) : baseURI;
    const reference =
      normalizedBase &&
      !normalizedBase.startsWith('about:') &&
      !normalizedBase.toLowerCase().startsWith('nodedata:')
        ? new URL(normalizedBase)
        : typeof window !== 'undefined'
          ? new URL(window.location.href)
          : null;
    if (['capacitor:', 'ionic:', 'file:'].includes(innerUrl.protocol)) {
      return reference
        ? innerUrl.protocol === reference.protocol && innerUrl.host === reference.host
        : ['localhost', ''].includes(innerUrl.hostname);
    }
    if (!['http:', 'https:'].includes(innerUrl.protocol)) return false;
    if (reference && reference.origin !== 'null' && innerUrl.origin === reference.origin) {
      return true;
    }
    return ['localhost', '127.0.0.1', '[::1]'].includes(innerUrl.hostname);
  } catch {
    return false;
  }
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
  return UNSAFE_CONTROL_CHARACTER.test(value);
}

function decodedReference(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || hasUnsafeControl(trimmed)) return null;
  if (!trimmed.includes('%')) return trimmed;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return hasUnsafeControl(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function isSafeEpubReference(
  value: string,
  kind: EpubReferenceKind,
  baseURI?: string | undefined,
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^data:/i.test(trimmed)) {
    if (kind === 'resource') {
      return SAFE_DATA_IMAGE.test(trimmed) || SAFE_DATA_FONT.test(trimmed);
    }
    if (kind === 'media') {
      return SAFE_DATA_MEDIA.test(trimmed);
    }
    return kind === 'stylesheet' && decodeDataStylesheet(trimmed) !== null;
  }
  const decoded = decodedReference(trimmed);
  if (!decoded) return false;
  if (decoded.startsWith('#')) return true;
  if (kind !== 'link' && decoded.toLowerCase().startsWith('blob:')) {
    return isSameOriginBlobUrl(decoded, baseURI);
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(decoded)) return false;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return false;
  return true;
}

function sanitizeSrcset(value: string, baseURI?: string | undefined): string | null {
  const candidates = value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const match = candidate.match(/^(\S+)(?:\s+(.+))?$/);
      if (!match?.[1] || !isSafeEpubReference(match[1], 'resource', baseURI)) return null;
      return match[2] ? `${match[1]} ${match[2]}` : match[1];
    })
    .filter((candidate): candidate is string => candidate !== null);
  return candidates.length ? candidates.join(', ') : null;
}

type CssTokenType =
  | 'at-keyword'
  | 'bad-string'
  | 'bad-url'
  | 'brace-close'
  | 'brace-open'
  | 'cdc'
  | 'cdo'
  | 'comma'
  | 'comment'
  | 'function'
  | 'ident'
  | 'other'
  | 'paren-close'
  | 'paren-open'
  | 'semicolon'
  | 'string'
  | 'url'
  | 'whitespace';

interface CssToken {
  type: CssTokenType;
  value: string;
  raw: string;
}

function preprocessCssInput(raw: string): string {
  return raw.replace(/\r\n|\r|\f/g, '\n').replaceAll('\0', '\uFFFD');
}

function isCssWhitespace(character: string | undefined): boolean {
  return character === ' ' || character === '\t' || character === '\n';
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code >= 0x80
  );
}

function isIdentCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
}

function isNonPrintableCssCode(code: number): boolean {
  return code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
}

function isValidCssEscape(input: string, index: number): boolean {
  return input[index] === '\\' && input[index + 1] !== '\n';
}

function wouldStartCssIdent(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const first = input.charCodeAt(index);
  if (first === 0x2d) {
    if (index + 1 >= input.length) return false;
    const second = input.charCodeAt(index + 1);
    return isIdentStartCode(second) || second === 0x2d || isValidCssEscape(input, index + 1);
  }
  if (isIdentStartCode(first)) return true;
  if (first === 0x5c) return isValidCssEscape(input, index);
  return false;
}

function consumeCssEscapedCodePoint(
  input: string,
  slashIndex: number,
): { value: string; next: number } {
  let cursor = slashIndex + 1;
  if (cursor >= input.length) return { value: '\uFFFD', next: cursor };
  const firstCode = input.charCodeAt(cursor);
  if (isHexDigitCode(firstCode)) {
    let hexEnd = cursor + 1;
    while (
      hexEnd < input.length &&
      hexEnd - cursor < 6 &&
      isHexDigitCode(input.charCodeAt(hexEnd))
    ) {
      hexEnd += 1;
    }
    const codePoint = Number.parseInt(input.slice(cursor, hexEnd), 16);
    cursor = hexEnd;
    if (isCssWhitespace(input[cursor])) cursor += 1;
    if (
      !Number.isFinite(codePoint) ||
      codePoint === 0 ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint > 0x10ffff
    ) {
      return { value: '\uFFFD', next: cursor };
    }
    return { value: String.fromCodePoint(codePoint), next: cursor };
  }
  const codePoint = input.codePointAt(cursor)!;
  const step = codePoint > 0xffff ? 2 : 1;
  return { value: String.fromCodePoint(codePoint), next: cursor + step };
}

function consumeCssIdentSequence(
  input: string,
  startIndex: number,
): { value: string; next: number } {
  let cursor = startIndex;
  let value = '';
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    const codePoint = input.codePointAt(cursor)!;
    if (!isIdentCode(codePoint)) break;
    value += String.fromCodePoint(codePoint);
    cursor += codePoint > 0xffff ? 2 : 1;
  }
  return { value, next: cursor };
}

function consumeCssStringToken(
  input: string,
  quoteIndex: number,
): { token: CssToken; next: number } {
  const quote = input[quoteIndex]!;
  let cursor = quoteIndex + 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === quote) {
      cursor += 1;
      return {
        token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\n') {
      return {
        token: { type: 'bad-string', value: '', raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (cursor + 1 >= input.length) {
        cursor += 1;
        break;
      }
      if (input[cursor + 1] === '\n') {
        cursor += 2;
        continue;
      }
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
    next: cursor,
  };
}

function consumeBadCssUrlRemnants(input: string, startIndex: number): number {
  let cursor = startIndex;
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      cursor = consumeCssEscapedCodePoint(input, cursor).next;
    } else if (input[cursor] === ')') {
      return cursor + 1;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

function consumeCssUrlToken(
  input: string,
  afterOpenParenIndex: number,
  tokenStartIndex: number,
): { token: CssToken; next: number } {
  let cursor = afterOpenParenIndex;
  while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    const code = input.charCodeAt(cursor);
    if (ch === ')') {
      cursor += 1;
      return {
        token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (isCssWhitespace(ch)) {
      while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
      if (cursor >= input.length) {
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      if (input[cursor] === ')') {
        cursor += 1;
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      cursor = consumeBadCssUrlRemnants(input, cursor);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '"' || ch === "'" || ch === '(' || isNonPrintableCssCode(code)) {
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (isValidCssEscape(input, cursor)) {
        const escaped = consumeCssEscapedCodePoint(input, cursor);
        value += escaped.value;
        cursor = escaped.next;
        continue;
      }
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
    next: cursor,
  };
}

/**
 * Tokenizes CSS per W3C CSS Syntax Module Level 3 (§3.3 + §4) so escaped function names
 * (`\75 rl`), escaped at-keywords (`@\69 mport`), escaped URL schemes (`ht\74ps\3a //`),
 * string line continuations, and string vs. comment boundaries are normalized before
 * applying the EPUB resource allowlist.
 */
function tokenizeCss(
  rawInput: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): CssToken[] {
  consumeCssInputBudget(rawInput, budget);
  const input = preprocessCssInput(rawInput);
  const tokens: CssToken[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    consumeCssWorkBudget(budget);
    const ch = input[cursor]!;
    if (ch === '/' && input[cursor + 1] === '*') {
      const closeIndex = input.indexOf('*/', cursor + 2);
      const next = closeIndex === -1 ? input.length : closeIndex + 2;
      tokens.push({ type: 'comment', value: '', raw: input.slice(cursor, next) });
      cursor = next;
      continue;
    }
    if (isCssWhitespace(ch)) {
      let next = cursor + 1;
      while (next < input.length && isCssWhitespace(input[next])) next += 1;
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'whitespace', value: raw, raw });
      cursor = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const parsed = consumeCssStringToken(input, cursor);
      tokens.push(parsed.token);
      cursor = parsed.next;
      continue;
    }
    if (ch === '<' && input.startsWith('<!--', cursor)) {
      tokens.push({ type: 'cdo', value: '<!--', raw: '<!--' });
      cursor += 4;
      continue;
    }
    if (ch === '-' && (input.startsWith('-->', cursor) || input.startsWith('--!>', cursor))) {
      const length = input[cursor + 2] === '!' ? 4 : 3;
      const raw = input.slice(cursor, cursor + length);
      tokens.push({ type: 'cdc', value: raw, raw });
      cursor += length;
      continue;
    }
    if (ch === '@' && wouldStartCssIdent(input, cursor + 1)) {
      const ident = consumeCssIdentSequence(input, cursor + 1);
      tokens.push({
        type: 'at-keyword',
        value: ident.value,
        raw: input.slice(cursor, ident.next),
      });
      cursor = ident.next;
      continue;
    }
    if (wouldStartCssIdent(input, cursor)) {
      const ident = consumeCssIdentSequence(input, cursor);
      if (input[ident.next] === '(') {
        const afterParen = ident.next + 1;
        if (ident.value.toLowerCase() === 'url') {
          let peek = afterParen;
          while (peek < input.length && isCssWhitespace(input[peek])) peek += 1;
          const nextChar = input[peek];
          if (nextChar !== '"' && nextChar !== "'") {
            const urlResult = consumeCssUrlToken(input, afterParen, cursor);
            tokens.push(urlResult.token);
            cursor = urlResult.next;
            continue;
          }
        }
        tokens.push({
          type: 'function',
          value: ident.value,
          raw: input.slice(cursor, afterParen),
        });
        cursor = afterParen;
        continue;
      }
      tokens.push({ type: 'ident', value: ident.value, raw: input.slice(cursor, ident.next) });
      cursor = ident.next;
      continue;
    }
    if (ch === '#') {
      let next = cursor + 1;
      while (next < input.length) {
        if (isValidCssEscape(input, next)) {
          next = consumeCssEscapedCodePoint(input, next).next;
        } else if (isIdentCode(input.codePointAt(next)!)) {
          next += input.codePointAt(next)! > 0xffff ? 2 : 1;
        } else {
          break;
        }
      }
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'other', value: raw, raw });
      cursor = next;
      continue;
    }
    const singleType: CssTokenType =
      ch === '('
        ? 'paren-open'
        : ch === ')'
          ? 'paren-close'
          : ch === '{'
            ? 'brace-open'
            : ch === '}'
              ? 'brace-close'
              : ch === ';'
                ? 'semicolon'
                : ch === ','
                  ? 'comma'
                  : 'other';
    tokens.push({ type: singleType, value: ch, raw: ch });
    cursor += 1;
  }

  return tokens;
}

function escapeCssString(value: string): string {
  let escaped = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character === '\\' || character === '"') {
      escaped += `\\${character}`;
    } else if (character === '<') {
      escaped += '\\3c ';
    } else if (code <= 0x1f || code === 0x7f) {
      escaped += `\\${code.toString(16)} `;
    } else {
      escaped += character;
    }
  }
  return escaped;
}

function isCssTrivia(token: CssToken | undefined): boolean {
  return token?.type === 'whitespace' || token?.type === 'comment';
}

class CssComplexityLimitError extends Error {
  constructor() {
    super('CSS complexity limit exceeded.');
    this.name = 'CssComplexityLimitError';
  }
}

export interface CssSanitizeBudget {
  chars: number;
  steps: number;
  imports: number;
}

function createCssSanitizeBudget(): CssSanitizeBudget {
  return { chars: 0, steps: 0, imports: 0 };
}

function consumeCssInputBudget(rawInput: string, budget: CssSanitizeBudget): void {
  if (rawInput.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  budget.chars += rawInput.length;
  if (budget.chars > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssWorkBudget(budget: CssSanitizeBudget, count = 1): void {
  budget.steps += count;
  if (budget.steps > MAX_CSS_TOKEN_BUDGET) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssImportBudget(budget: CssSanitizeBudget, nextDepth: number): void {
  if (nextDepth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  budget.imports += 1;
  if (budget.imports > MAX_STYLESHEET_IMPORT_COUNT) {
    throw new CssComplexityLimitError();
  }
}

function precomputeBalancedParens(
  tokens: readonly CssToken[],
  budget: CssSanitizeBudget,
): Int32Array {
  consumeCssWorkBudget(budget, tokens.length);
  const closeIndices = new Int32Array(tokens.length);
  closeIndices.fill(-1);
  const openStack: number[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === 'function' || token.type === 'paren-open') {
      if (openStack.length >= MAX_CSS_FUNCTION_DEPTH) {
        throw new CssComplexityLimitError();
      }
      openStack.push(index);
    } else if (token.type === 'paren-close' && openStack.length > 0) {
      const openIndex = openStack.pop()!;
      closeIndices[openIndex] = index;
    }
  }

  for (const unclosedIndex of openStack) {
    closeIndices[unclosedIndex] = tokens.length;
  }

  return closeIndices;
}

interface ParsedCssImport {
  target: string | null;
  mediaStart: number;
  mediaEnd: number;
  hasBlock: boolean;
  next: number;
}

function consumeCssImportStatement(
  tokens: readonly CssToken[],
  atIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
): ParsedCssImport {
  const preludeStart = atIndex + 1;
  let preludeEnd = preludeStart;
  let cursor = preludeStart;
  let parenDepth = 0;
  let hasBlock = false;

  while (cursor < endIndex) {
    const current = tokens[cursor]!;
    if (parenDepth === 0) {
      if (current.type === 'semicolon') {
        preludeEnd = cursor;
        cursor += 1;
        break;
      }
      if (current.type === 'brace-close') {
        preludeEnd = cursor;
        break;
      }
      if (current.type === 'brace-open') {
        hasBlock = true;
        let braceDepth = 1;
        cursor += 1;
        while (cursor < endIndex && braceDepth > 0) {
          if (tokens[cursor]!.type === 'brace-open') braceDepth += 1;
          else if (tokens[cursor]!.type === 'brace-close') braceDepth -= 1;
          cursor += 1;
        }
        break;
      }
    }
    if (current.type === 'function' || current.type === 'paren-open') parenDepth += 1;
    else if (current.type === 'paren-close' && parenDepth > 0) parenDepth -= 1;
    cursor += 1;
    preludeEnd = cursor;
  }

  if (hasBlock) {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: true, next: cursor };
  }

  let p = preludeStart;
  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  const first = p < preludeEnd ? tokens[p] : undefined;
  let target: string;
  if (first?.type === 'string' || first?.type === 'url') {
    target = first.value;
    p += 1;
  } else if (first?.type === 'function' && first.value.toLowerCase() === 'url') {
    const closeIdx = closeIndices[p]!;
    const innerEnd = Math.min(closeIdx, preludeEnd);
    let significant: CssToken | undefined;
    let significantCount = 0;
    for (let k = p + 1; k < innerEnd; k += 1) {
      const entry = tokens[k]!;
      if (!isCssTrivia(entry)) {
        significant = entry;
        significantCount += 1;
      }
    }
    if (significantCount === 1 && significant?.type === 'string') {
      target = significant.value;
      p = closeIdx < preludeEnd ? closeIdx + 1 : preludeEnd;
    } else {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  } else {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
  }

  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  for (let m = p; m < preludeEnd; m += 1) {
    const token = tokens[m]!;
    if (token.type === 'bad-string' || token.type === 'bad-url' || token.type === 'at-keyword') {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  }

  return { target, mediaStart: p, mediaEnd: preludeEnd, hasBlock: false, next: cursor };
}

type CssResourceResolver = (reference: string) => string | null;

function normalizeCssDataUri(trimmed: string): string {
  const comma = trimmed.indexOf(',');
  if (comma < 0) return trimmed;
  return `${trimmed.slice(0, comma + 1)}${trimmed.slice(comma + 1).replace(/[\t\r\n ]+/g, '')}`;
}

function defaultCssResourceResolver(
  reference: string,
  baseURI?: string | undefined,
): string | null {
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  return decodedReference(trimmed);
}

function sanitizeImageSetTokenRange(
  fnName: string,
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  const groupRanges: Array<[number, number]> = [];
  let groupStart = startIndex;
  let depth = 0;
  for (let idx = startIndex; idx < endIndex; idx += 1) {
    const token = tokens[idx]!;
    if (depth === 0 && token.type === 'comma') {
      groupRanges.push([groupStart, idx]);
      groupStart = idx + 1;
      continue;
    }
    if (token.type === 'function' || token.type === 'paren-open') depth += 1;
    else if (token.type === 'paren-close' && depth > 0) depth -= 1;
  }
  groupRanges.push([groupStart, endIndex]);

  const safeCandidates: string[] = [];
  for (const [rangeStart, rangeEnd] of groupRanges) {
    let idx = rangeStart;
    while (idx < rangeEnd && isCssTrivia(tokens[idx])) idx += 1;
    const head = idx < rangeEnd ? tokens[idx] : undefined;
    if (!head) continue;
    if (head.type === 'string') {
      const resolved = resolveResource(head.value);
      if (!resolved) continue;
      const rest = sanitizeCssTokenRange(
        tokens,
        idx + 1,
        rangeEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth,
        importDepth,
        budget,
      ).trim();
      const normalizedUrl = `url("${escapeCssString(resolved)}")`;
      safeCandidates.push(rest ? `${normalizedUrl} ${rest}` : normalizedUrl);
      continue;
    }
    const sanitizedGroup = sanitizeCssTokenRange(
      tokens,
      idx,
      rangeEnd,
      closeIndices,
      baseURI,
      resolveResource,
      functionDepth,
      importDepth,
      budget,
    ).trim();
    if (!sanitizedGroup || /^none(?:\s|$)/i.test(sanitizedGroup)) continue;
    safeCandidates.push(sanitizedGroup);
  }

  return safeCandidates.length > 0 ? `${fnName}(${safeCandidates.join(', ')})` : 'none';
}

function sanitizeCssTokenRange(
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  let output = '';
  let index = startIndex;

  while (index < endIndex) {
    consumeCssWorkBudget(budget);
    const token = tokens[index]!;
    if (token.type === 'comment' || token.type === 'cdo' || token.type === 'cdc') {
      output += ' ';
      index += 1;
      continue;
    }
    if (token.type === 'bad-url') {
      output += 'none';
      index += 1;
      continue;
    }
    if (token.type === 'bad-string') {
      output += '""';
      index += 1;
      continue;
    }
    if (token.type === 'string') {
      output += `"${escapeCssString(token.value)}"`;
      index += 1;
      continue;
    }
    if (token.type === 'url') {
      const resolved = resolveResource(token.value);
      output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
      index += 1;
      continue;
    }
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      const parsed = consumeCssImportStatement(tokens, index, endIndex, closeIndices);
      index = parsed.next;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        const media =
          parsed.mediaStart < parsed.mediaEnd
            ? sanitizeCssTokenRange(
                tokens,
                parsed.mediaStart,
                parsed.mediaEnd,
                closeIndices,
                baseURI,
                resolveResource,
                functionDepth,
                nextImportDepth,
                budget,
              ).trim()
            : '';
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          const sanitizedEmbedded =
            embedded !== null
              ? sanitizePlainOrTokenizedCss(
                  embedded,
                  baseURI,
                  resolveResource,
                  false,
                  budget,
                  nextImportDepth,
                ).trim()
              : '';
          if (sanitizedEmbedded) {
            output += media ? `@media ${media} {\n${sanitizedEmbedded}\n}` : sanitizedEmbedded;
          }
        } else {
          const safeImport = decodedReference(rawTarget);
          if (safeImport) {
            output += `@import "${escapeCssString(safeImport)}"${media ? ` ${media}` : ''};`;
          }
        }
      }
      continue;
    }
    if (token.type === 'function') {
      const fnName = token.value.toLowerCase();
      const closeIdx = closeIndices[index]!;
      const innerStart = index + 1;
      const innerEnd = Math.min(closeIdx, endIndex);
      index = closeIdx < endIndex ? closeIdx + 1 : endIndex;
      if (fnName === 'url' || fnName === 'src') {
        let significant: CssToken | undefined;
        let significantCount = 0;
        for (let k = innerStart; k < innerEnd; k += 1) {
          const entry = tokens[k]!;
          if (!isCssTrivia(entry)) {
            significant = entry;
            significantCount += 1;
          }
        }
        if (significantCount === 1 && significant?.type === 'string') {
          const resolved = resolveResource(significant.value);
          output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
        } else {
          output += 'none';
        }
        continue;
      }
      if (fnName === 'image-set' || fnName === '-webkit-image-set') {
        output += sanitizeImageSetTokenRange(
          fnName,
          tokens,
          innerStart,
          innerEnd,
          closeIndices,
          baseURI,
          resolveResource,
          functionDepth + 1,
          importDepth,
          budget,
        );
        continue;
      }
      if (fnName === 'expression') {
        output += 'none';
        continue;
      }
      const sanitizedInner = sanitizeCssTokenRange(
        tokens,
        innerStart,
        innerEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth + 1,
        importDepth,
        budget,
      );
      output += `${token.raw}${sanitizedInner})`;
      continue;
    }
    if (
      token.type === 'other' &&
      token.value === '<' &&
      (index + 1 >= endIndex || tokens[index + 1]?.value === '/')
    ) {
      output += '< ';
      index += 1;
      continue;
    }
    if (
      token.type === 'ident' &&
      (AUTHOR_COLOR_PROPERTIES.has(token.value.toLowerCase()) ||
        token.value.toLowerCase() === 'important')
    ) {
      output += token.value;
      index += 1;
      continue;
    }
    output += token.raw;
    index += 1;
  }

  return output;
}

function sanitizeCssTokens(
  tokens: readonly CssToken[],
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  importDepth = 0,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  const closeIndices = precomputeBalancedParens(tokens, budget);
  return sanitizeCssTokenRange(
    tokens,
    0,
    tokens.length,
    closeIndices,
    baseURI,
    resolveResource,
    0,
    importDepth,
    budget,
  );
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
    if (ch === '\\' && index + 1 < input.length) {
      index += 2;
      continue;
    }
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

function stripTrailingImportant(value: string, budget: CssSanitizeBudget): string {
  type ValueSpan = {
    kind: 'ws' | 'comment' | 'bang' | 'ident' | 'other';
    value?: string | undefined;
    start: number;
    end: number;
  };
  const spans: ValueSpan[] = [];
  let index = 0;
  while (index < value.length) {
    consumeCssWorkBudget(budget);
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
    if (wouldStartCssIdent(value, index)) {
      const ident = consumeCssIdentSequence(value, index);
      spans.push({ kind: 'ident', value: ident.value, start: index, end: ident.next });
      index = ident.next;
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
    (identSpan.value ?? value.slice(identSpan.start, identSpan.end)).toLowerCase() !== 'important'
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

function stripImportantColorDeclarations(
  css: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  if (!css.includes('!')) {
    if (css.length > 0) {
      consumeCssWorkBudget(budget, Math.max(1, Math.ceil(css.length / 64)));
    }
    return css;
  }
  const out: string[] = [];
  let index = 0;
  let atDeclarationStart = true;

  while (index < css.length) {
    consumeCssWorkBudget(budget);
    if (atDeclarationStart) {
      const propStart = skipCssWhitespaceAndComments(css, index);
      const propIdent = wouldStartCssIdent(css, propStart)
        ? consumeCssIdentSequence(css, propStart)
        : null;
      if (propIdent && propIdent.next > propStart) {
        const colonIdx = skipCssWhitespaceAndComments(css, propIdent.next);
        if (css[colonIdx] === ':' && css[colonIdx + 1] !== ':') {
          const delimIdx = scanCssSegmentEnd(css, colonIdx + 1);
          if (css[delimIdx] === '{') {
            out.push(css.slice(index, delimIdx + 1));
            index = delimIdx + 1;
            atDeclarationStart = true;
            continue;
          }
          const propName = propIdent.value.toLowerCase();
          const rawValue = css.slice(colonIdx + 1, delimIdx);
          const cleanedValue = AUTHOR_COLOR_PROPERTIES.has(propName)
            ? stripTrailingImportant(rawValue, budget)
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

async function sanitizeCssWithImports(
  rawCss: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  resolveImport: (
    safeTarget: string,
    nextDepth: number,
    budget: CssSanitizeBudget,
  ) => Promise<string | null>,
  isAborted?: (() => boolean) | undefined,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): Promise<string | null> {
  if (isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || rawCss.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(rawCss)) {
    consumeCssInputBudget(rawCss, budget);
    return stripImportantColorDeclarations(rawCss, budget);
  }
  const tokens = tokenizeCss(rawCss, budget);
  const closeIndices = precomputeBalancedParens(tokens, budget);
  if (
    !tokens.some((token) => token.type === 'at-keyword' && token.value.toLowerCase() === 'import')
  ) {
    return stripImportantColorDeclarations(
      sanitizeCssTokenRange(
        tokens,
        0,
        tokens.length,
        closeIndices,
        baseURI,
        resolveResource,
        0,
        importDepth,
        budget,
      ),
      budget,
    );
  }
  let output = '';
  let chunkStart = 0;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      if (index > chunkStart) {
        output += sanitizeCssTokenRange(
          tokens,
          chunkStart,
          index,
          closeIndices,
          baseURI,
          resolveResource,
          0,
          importDepth,
          budget,
        );
      }
      const parsed = consumeCssImportStatement(tokens, index, tokens.length, closeIndices);
      index = parsed.next;
      chunkStart = index;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (isAborted?.()) {
        throw createAbortedSpineSanitizeError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        let importedCss: string | null = null;
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          if (embedded !== null) {
            importedCss = await sanitizeCssWithImports(
              embedded,
              baseURI,
              resolveResource,
              resolveImport,
              isAborted,
              budget,
              nextImportDepth,
            );
          }
        } else {
          const safeTarget = decodedReference(rawTarget);
          if (safeTarget !== null && !/^data:/i.test(safeTarget)) {
            importedCss = await resolveImport(safeTarget, nextImportDepth, budget);
          }
        }
        if (isAborted?.()) {
          throw createAbortedSpineSanitizeError();
        }
        if (importedCss) {
          const media =
            parsed.mediaStart < parsed.mediaEnd
              ? sanitizeCssTokenRange(
                  tokens,
                  parsed.mediaStart,
                  parsed.mediaEnd,
                  closeIndices,
                  baseURI,
                  resolveResource,
                  0,
                  nextImportDepth,
                  budget,
                ).trim()
              : '';
          output += media ? `@media ${media} {\n${importedCss}\n}` : importedCss;
        }
      }
      continue;
    }
    index += 1;
  }
  if (chunkStart < tokens.length) {
    output += sanitizeCssTokenRange(
      tokens,
      chunkStart,
      tokens.length,
      closeIndices,
      baseURI,
      resolveResource,
      0,
      importDepth,
      budget,
    );
  }
  return stripImportantColorDeclarations(output, budget);
}

function sanitizePlainOrTokenizedCss(
  value: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  stripImportantColors = true,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): string {
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || value.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(value)) {
    consumeCssInputBudget(value, budget);
    if (!stripImportantColors) {
      if (value.length > 0) {
        consumeCssWorkBudget(budget, Math.max(1, Math.ceil(value.length / 64)));
      }
      return value;
    }
    return stripImportantColorDeclarations(value, budget);
  }
  const sanitized = sanitizeCssTokens(
    tokenizeCss(value, budget),
    baseURI,
    resolveResource,
    importDepth,
    budget,
  );
  return stripImportantColors ? stripImportantColorDeclarations(sanitized, budget) : sanitized;
}

export function sanitizeCss(value: string, baseURI?: string | undefined): string {
  try {
    return sanitizePlainOrTokenizedCss(value, baseURI, (reference) =>
      defaultCssResourceResolver(reference, baseURI),
    );
  } catch (error) {
    if (error instanceof CssComplexityLimitError) return '';
    throw error;
  }
}

function isLocalUrlObject(url: URL, referenceBaseURI?: string): boolean {
  if (url.protocol === 'blob:') return isSameOriginBlobUrl(url.href, referenceBaseURI);
  if (['file:', 'capacitor:', 'ionic:'].includes(url.protocol)) return true;
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (
    typeof window !== 'undefined' &&
    window.location.origin !== 'null' &&
    url.origin === window.location.origin
  ) {
    return true;
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function resolveDocumentBaseUri(document: Document, fallbackWindow?: Window | null): string {
  const baseUri = document.baseURI;
  if (baseUri && baseUri !== 'about:blank') return baseUri;
  const winHref = fallbackWindow?.location?.href;
  if (winHref && winHref !== 'about:blank') return winHref;
  return typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
}

function isLocalContentUrl(
  value: string,
  document: Document,
  fallbackWindow?: Window | null,
): boolean {
  try {
    const baseURI = resolveDocumentBaseUri(document, fallbackWindow);
    return isLocalUrlObject(new URL(value, baseURI), baseURI);
  } catch {
    return false;
  }
}

function extractIllustrationText(element: Element): { alt: string; caption: string } {
  const resolveAriaLabelledBy = (): string => {
    const ids = (element.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/).filter(Boolean);
    if (ids.length === 0) return '';
    const ownerDoc = element.ownerDocument;
    return ids
      .map((id) => ownerDoc?.getElementById(id)?.textContent ?? '')
      .filter(Boolean)
      .join(' ');
  };
  let rawAlt = '';
  if (element.localName === 'img') {
    rawAlt =
      element.getAttribute('alt') ?? element.getAttribute('aria-label') ?? resolveAriaLabelledBy();
  } else if (element.localName === 'svg') {
    const ariaLabel = element.getAttribute('aria-label') ?? '';
    const labelledBy = resolveAriaLabelledBy();
    const titleText = element.querySelector('title')?.textContent ?? '';
    const descText = element.querySelector('desc')?.textContent ?? '';
    rawAlt = ariaLabel || labelledBy || titleText || descText;
  }
  const figure = element.closest('figure');
  const rawCaption = figure?.querySelector('figcaption')?.textContent ?? '';
  return {
    alt: normalizePassageText(rawAlt),
    caption: normalizePassageText(rawCaption),
  };
}

function parseSvgPixelAttribute(value: string | null): number {
  if (!value) return 0;
  const match = value.match(SVG_DIMENSION_PATTERN);
  if (!match?.[1]) return 0;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function measureSvgDimensions(svg: Element): { naturalWidth: number; naturalHeight: number } {
  let viewBoxWidth = 0;
  let viewBoxHeight = 0;
  const viewBoxAttr = svg.getAttribute('viewBox');
  if (viewBoxAttr) {
    const parts = viewBoxAttr
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part));
    if (
      parts.length === 4 &&
      parts.every((part) => Number.isFinite(part)) &&
      (parts[2] ?? 0) > 0 &&
      (parts[3] ?? 0) > 0
    ) {
      viewBoxWidth = parts[2]!;
      viewBoxHeight = parts[3]!;
    }
  }
  const attrWidth = parseSvgPixelAttribute(svg.getAttribute('width'));
  const attrHeight = parseSvgPixelAttribute(svg.getAttribute('height'));
  const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
  const rectWidth = rect && rect.width > 0 ? rect.width : 0;
  const rectHeight = rect && rect.height > 0 ? rect.height : 0;
  return {
    naturalWidth: Math.max(1, Math.round(viewBoxWidth || attrWidth || rectWidth || 800)),
    naturalHeight: Math.max(1, Math.round(viewBoxHeight || attrHeight || rectHeight || 600)),
  };
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

async function inlineLocalSvgImages(
  svg: Element,
  sourceDoc: Document,
  sourceWindow?: Window | null,
): Promise<void> {
  const images = [...svg.querySelectorAll('image')];
  await Promise.all(
    images.map(async (image) => {
      const hrefAttr = image.hasAttribute('href')
        ? 'href'
        : image.hasAttribute('xlink:href')
          ? 'xlink:href'
          : null;
      if (!hrefAttr) return;
      const rawHref = image.getAttribute(hrefAttr) ?? '';
      if (!rawHref || SAFE_DATA_IMAGE.test(rawHref.trim())) return;
      if (
        !isSafeEpubReference(rawHref, 'resource') ||
        !isLocalContentUrl(rawHref, sourceDoc, sourceWindow)
      ) {
        image.removeAttribute('href');
        image.removeAttribute('xlink:href');
        return;
      }
      try {
        const resolved = new URL(rawHref, resolveDocumentBaseUri(sourceDoc, sourceWindow));
        const response = await fetch(resolved);
        if (!response.ok) return;
        const blob = await response.blob();
        if (!blob.type.toLowerCase().startsWith('image/')) {
          image.removeAttribute('href');
          image.removeAttribute('xlink:href');
          return;
        }
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl && SAFE_DATA_IMAGE.test(dataUrl)) {
          image.setAttribute('href', dataUrl);
          if (image.hasAttribute('xlink:href')) image.setAttribute('xlink:href', dataUrl);
        }
      } catch {
        // Keep safe local reference if fetch is unavailable in test environments.
      }
    }),
  );
}

function decodeDataStylesheet(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length > MAX_CSS_DATA_URI_LENGTH || !SAFE_DATA_STYLESHEET.test(trimmed)) {
    return null;
  }
  const separator = trimmed.indexOf(',');
  const metadata = trimmed.slice(0, separator).toLowerCase();
  const body = trimmed.slice(separator + 1);
  try {
    if (metadata.endsWith(';base64')) {
      if (!BASE64_PAYLOAD.test(body)) return null;
      const decoded = atob(body.replace(/[\t\r\n ]+/g, ''));
      return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
    }
    if (hasUnsafeControl(body)) return null;
    const decoded = decodeURIComponent(body);
    return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

export interface StylesheetResolveContext {
  depth?: number | undefined;
  budget?: CssSanitizeBudget | undefined;
}
export type StylesheetCache = Map<string, Promise<string | null>>;
export type StylesheetResolver = (
  href: string,
  document: Document,
  context?: StylesheetResolveContext | undefined,
) => Promise<string | null>;

function rememberCachedStylesheet(
  key: string,
  loader: () => Promise<string | null>,
  cache: StylesheetCache,
): Promise<string | null> {
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  let rawRequest: Promise<string | null>;
  try {
    rawRequest = loader();
  } catch (error) {
    if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
      return Promise.reject(error);
    }
    return Promise.resolve(null);
  }
  const request = rawRequest.then(
    (stylesheet) => {
      if (stylesheet === null && cache.get(key) === request) {
        cache.delete(key);
      }
      return stylesheet;
    },
    (error: unknown) => {
      if (cache.get(key) === request) {
        cache.delete(key);
      }
      if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
        throw error;
      }
      return null;
    },
  );
  if (cache.size >= MAX_STYLESHEET_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, request);
  return request;
}

function resolveSameHostUrl(reference: string, baseUrl: URL): URL | null {
  try {
    const resolved = new URL(reference, baseUrl);
    return resolved.protocol === baseUrl.protocol && resolved.host === baseUrl.host
      ? resolved
      : null;
  } catch {
    return null;
  }
}

async function resolveLocalStylesheet(
  stylesheetUrl: URL,
  visited: ReadonlySet<string>,
  depth = 0,
  cssBudget: CssSanitizeBudget = createCssSanitizeBudget(),
): Promise<string | null> {
  if (depth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  let raw: string;
  try {
    const response = await fetch(stylesheetUrl);
    if (!response.ok) return null;
    raw = await response.text();
  } catch {
    return null;
  }
  return sanitizeCssWithImports(
    raw,
    stylesheetUrl.href,
    (reference) => defaultCssResourceResolver(reference, stylesheetUrl.href),
    async (safeTarget, nextDepth, nextBudget) => {
      if (
        nextDepth > MAX_STYLESHEET_IMPORT_DEPTH ||
        nextBudget.imports > MAX_STYLESHEET_IMPORT_COUNT
      ) {
        throw new CssComplexityLimitError();
      }
      if (safeTarget.toLowerCase().startsWith('blob:')) {
        if (!isSameOriginBlobUrl(safeTarget, stylesheetUrl.href)) return null;
        const importedBlobUrl = new URL(safeTarget);
        if (visited.has(importedBlobUrl.href)) return null;
        return resolveLocalStylesheet(
          importedBlobUrl,
          new Set([...visited, importedBlobUrl.href]),
          nextDepth,
          nextBudget,
        );
      }
      if (stylesheetUrl.protocol === 'blob:') return null;
      const importedUrl = resolveSameHostUrl(safeTarget, stylesheetUrl);
      if (!importedUrl || !isLocalUrlObject(importedUrl, stylesheetUrl.href)) return null;
      if (visited.has(importedUrl.href)) return null;
      return resolveLocalStylesheet(
        importedUrl,
        new Set([...visited, importedUrl.href]),
        nextDepth,
        nextBudget,
      );
    },
    undefined,
    cssBudget,
    depth,
  );
}

async function loadLocalStylesheet(url: URL, cache: StylesheetCache): Promise<string | null> {
  const key = url.href;
  return rememberCachedStylesheet(key, () => resolveLocalStylesheet(url, new Set([key])), cache);
}

function archiveDirectoryOf(pathname: string): string {
  const slashIndex = pathname.lastIndexOf('/');
  return slashIndex >= 0 ? pathname.slice(0, slashIndex + 1) : '/';
}

function relativeArchivePath(fromDirectory: string, toPath: string): string {
  const fromSegments = fromDirectory.split('/').filter(Boolean);
  const toSegments = toPath.split('/').slice(1);
  const toDirectories = toSegments.slice(0, -1);
  const filename = toSegments.at(-1) ?? '';
  let shared = 0;
  while (
    shared < fromSegments.length &&
    shared < toDirectories.length &&
    fromSegments[shared] === toDirectories[shared]
  ) {
    shared += 1;
  }
  const upward = Array.from({ length: fromSegments.length - shared }, () => '..');
  return [...upward, ...toDirectories.slice(shared), filename].filter(Boolean).join('/');
}

function resolveArchiveUrl(reference: string, basePath: string): URL | null {
  try {
    const base = new URL(basePath.startsWith('/') ? basePath : `/${basePath}`, EPUB_ARCHIVE_ORIGIN);
    const resolved = new URL(reference, base);
    return resolved.origin === EPUB_ARCHIVE_ORIGIN ? resolved : null;
  } catch {
    return null;
  }
}

interface ArchivedStylesheetOptions {
  baseURI?: string | undefined;
  lookupAssetUrl?: ((archivePathname: string) => string | undefined) | undefined;
  assetUrlCacheKey?: string | undefined;
  isAborted?: (() => boolean) | undefined;
}

function rewriteArchivedCssResource(
  reference: string,
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  options?: ArchivedStylesheetOptions | undefined,
): string | null {
  const baseURI = options?.baseURI;
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  const decoded = decodedReference(trimmed);
  if (!decoded) return null;
  if (decoded.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(decoded)) return decoded;
  const assetUrl = resolveArchiveUrl(decoded, stylesheetPath);
  if (!assetUrl) return null;
  const cachedUrl =
    options?.lookupAssetUrl?.(assetUrl.pathname) ??
    archive.urlCache?.[assetUrl.pathname] ??
    archive.urlCache?.[assetUrl.pathname.slice(1)];
  if (cachedUrl !== undefined) {
    return isSafeEpubReference(cachedUrl, 'resource', baseURI) ? cachedUrl : null;
  }
  return sectionDirectory !== null
    ? relativeArchivePath(sectionDirectory, assetUrl.pathname)
    : null;
}

async function resolveArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  visited: ReadonlySet<string>,
  depth = 0,
  options?: ArchivedStylesheetOptions | undefined,
  cssBudget: CssSanitizeBudget = createCssSanitizeBudget(),
): Promise<string | null> {
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (depth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  if (!archive.getText) {
    return null;
  }
  let raw: string | undefined;
  try {
    raw = await archive.getText(stylesheetPath);
  } catch {
    return null;
  }
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (typeof raw !== 'string') return null;

  return sanitizeCssWithImports(
    raw,
    options?.baseURI,
    (reference) =>
      rewriteArchivedCssResource(reference, archive, stylesheetPath, sectionDirectory, options),
    async (safeTarget, nextDepth, nextBudget) => {
      if (options?.isAborted?.()) {
        throw createAbortedSpineSanitizeError();
      }
      if (
        nextDepth > MAX_STYLESHEET_IMPORT_DEPTH ||
        nextBudget.imports > MAX_STYLESHEET_IMPORT_COUNT
      ) {
        throw new CssComplexityLimitError();
      }
      const importedUrl = resolveArchiveUrl(safeTarget, stylesheetPath);
      if (!importedUrl || visited.has(importedUrl.pathname)) {
        return null;
      }
      return resolveArchivedStylesheet(
        archive,
        importedUrl.pathname,
        sectionDirectory,
        new Set([...visited, importedUrl.pathname]),
        nextDepth,
        options,
        nextBudget,
      );
    },
    options?.isAborted,
    cssBudget,
    depth,
  );
}

async function loadArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  cache: StylesheetCache,
  options?: ArchivedStylesheetOptions | undefined,
): Promise<string | null> {
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (!archive.getText) return null;
  const archiveUrlEntries = Object.entries(archive.urlCache ?? {});
  const hasCachedUrls = archiveUrlEntries.length > 0;
  const mode = options?.lookupAssetUrl ? 'manifest' : hasCachedUrls ? 'cached' : 'rel';
  const usesMutableAssetUrls = Boolean(options?.lookupAssetUrl || archiveUrlEntries.length > 0);
  const assetUrlCacheKey = usesMutableAssetUrls
    ? JSON.stringify([options?.assetUrlCacheKey ?? null, archiveUrlEntries])
    : '';
  const key = `archive:${mode}:${sectionDirectory ?? 'blob'}->${stylesheetPath}:${assetUrlCacheKey}`;
  return rememberCachedStylesheet(
    key,
    () =>
      resolveArchivedStylesheet(
        archive,
        stylesheetPath,
        sectionDirectory,
        new Set([stylesheetPath]),
        0,
        options,
      ),
    cache,
  );
}

const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML';
const MOZILLA_PARSERERROR_NAMESPACE = 'http://www.mozilla.org/newlayout/xml/parsererror.xml';

const FORBIDDEN_EPUB_ELEMENTS = new Set([
  'animate',
  'animatemotion',
  'animatetransform',
  'annotation-xml',
  'applet',
  'embed',
  'foreignobject',
  'form',
  'frame',
  'frameset',
  'handler',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'parsererror',
  'plaintext',
  'portal',
  'script',
  'set',
  'sourcetext',
  'template',
  'textarea',
  'xmp',
]);

function isParserErrorElement(element: Element): boolean {
  const localName = element.localName?.toLowerCase() ?? '';
  const tagName = element.tagName?.toLowerCase() ?? '';
  return (
    localName === 'parsererror' ||
    tagName === 'parsererror' ||
    tagName.endsWith(':parsererror') ||
    element.namespaceURI === MOZILLA_PARSERERROR_NAMESPACE
  );
}

function hasDocumentParserError(document: Document): boolean {
  if (!document.documentElement) return true;
  if (isParserErrorElement(document.documentElement)) return true;
  for (const element of document.querySelectorAll('*')) {
    if (isParserErrorElement(element)) return true;
  }
  return false;
}

function resetDocumentToEmptyShell(document: Document): void {
  for (const child of [...document.childNodes]) {
    document.removeChild(child);
  }
  const cleanHtml =
    document.contentType === 'text/html'
      ? document.createElement('html')
      : document.createElementNS(XHTML_NAMESPACE, 'html');
  const cleanHead =
    document.contentType === 'text/html'
      ? document.createElement('head')
      : document.createElementNS(XHTML_NAMESPACE, 'head');
  const cleanPolicy =
    document.contentType === 'text/html'
      ? document.createElement('meta')
      : document.createElementNS(XHTML_NAMESPACE, 'meta');
  cleanPolicy.setAttribute('http-equiv', 'Content-Security-Policy');
  cleanPolicy.setAttribute('content', EPUB_CONTENT_SECURITY_POLICY);
  cleanHead.appendChild(cleanPolicy);
  const cleanBody =
    document.contentType === 'text/html'
      ? document.createElement('body')
      : document.createElementNS(XHTML_NAMESPACE, 'body');
  cleanHtml.appendChild(cleanHead);
  cleanHtml.appendChild(cleanBody);
  document.appendChild(cleanHtml);
}

function enclosingForeignNamespace(element: Element): string | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const tag = parent.localName.toLowerCase();
    if (tag === 'svg' && parent.namespaceURI === SVG_NAMESPACE) return SVG_NAMESPACE;
    if (tag === 'math' && parent.namespaceURI === MATHML_NAMESPACE) return MATHML_NAMESPACE;
  }
  return null;
}

function normalizeXmlElementNamespaces(document: Document): void {
  if (document.contentType === 'text/html' || !document.documentElement) return;
  for (const element of [...document.querySelectorAll('*')]) {
    if (!element.isConnected) continue;
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag)) {
      element.remove();
      continue;
    }
    const foreignContainer = enclosingForeignNamespace(element);
    const ns = element.namespaceURI;
    if (foreignContainer === SVG_NAMESPACE) {
      if (ns !== SVG_NAMESPACE) {
        element.remove();
      }
      continue;
    }
    if (foreignContainer === MATHML_NAMESPACE) {
      if (ns !== MATHML_NAMESPACE && ns !== SVG_NAMESPACE) {
        element.remove();
      }
      continue;
    }
    if (ns === XHTML_NAMESPACE || ns === SVG_NAMESPACE || ns === MATHML_NAMESPACE) {
      continue;
    }
    const replacement = document.createElementNS(XHTML_NAMESPACE, tag);
    for (const attribute of [...element.attributes]) {
      if (attribute.name === 'xmlns' || attribute.name.startsWith('xmlns:')) continue;
      try {
        replacement.setAttribute(attribute.localName || attribute.name, attribute.value);
      } catch {
        // Drop invalid XML-only qualified attribute names during namespace normalization.
      }
    }
    while (element.firstChild) {
      replacement.appendChild(element.firstChild);
    }
    element.parentNode?.replaceChild(replacement, element);
  }
}

function sanitizeXmlToHtmlHazards(document: Document): void {
  const doctype = document.doctype;
  if (doctype && new XMLSerializer().serializeToString(doctype) !== '<!DOCTYPE html>') {
    doctype.parentNode?.replaceChild(
      document.implementation.createDocumentType('html', '', ''),
      doctype,
    );
  }

  const walker = document.createTreeWalker(
    document,
    NodeFilter.SHOW_COMMENT |
      NodeFilter.SHOW_PROCESSING_INSTRUCTION |
      NodeFilter.SHOW_CDATA_SECTION,
  );
  const unsafeNodes: Node[] = [];
  let current = walker.nextNode();
  while (current) {
    unsafeNodes.push(current);
    current = walker.nextNode();
  }
  for (const node of unsafeNodes) {
    if (node.nodeType === Node.CDATA_SECTION_NODE) {
      node.parentNode?.replaceChild(document.createTextNode(node.nodeValue ?? ''), node);
    } else {
      node.parentNode?.removeChild(node);
    }
  }

  normalizeXmlElementNamespaces(document);
}

function getAttributeCaseInsensitive(element: Element, targetName: string): string | null {
  const direct = element.getAttribute(targetName);
  if (direct !== null) return direct;
  for (const attribute of element.attributes) {
    if (
      attribute.name.toLowerCase() === targetName ||
      attribute.localName.toLowerCase() === targetName
    ) {
      return attribute.value;
    }
  }
  return null;
}

function isStylesheetLink(element: Element): element is HTMLLinkElement {
  return (
    element.localName.toLowerCase() === 'link' &&
    (getAttributeCaseInsensitive(element, 'rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .includes('stylesheet')
  );
}

async function sanitizeStylesheets(
  document: Document,
  resolveStylesheet: StylesheetResolver,
): Promise<void> {
  const links = [...document.querySelectorAll('*')].filter(isStylesheetLink);
  await Promise.all(
    links.map(async (link) => {
      const href = (getAttributeCaseInsensitive(link, 'href') ?? '').trim();
      if (!href) {
        link.remove();
        return;
      }
      const placeholder = document.createComment('');
      link.replaceWith(placeholder);
      let stylesheet: string | null;
      try {
        if (SAFE_DATA_STYLESHEET.test(href) && href.length > MAX_CSS_DATA_URI_LENGTH) {
          throw new CssComplexityLimitError();
        }
        const embedded = decodeDataStylesheet(href);
        stylesheet =
          embedded !== null
            ? await sanitizeCssWithImports(
                embedded,
                document.baseURI,
                (reference) => defaultCssResourceResolver(reference, document.baseURI),
                (safeTarget, nextDepth, nextBudget) =>
                  resolveStylesheet(safeTarget, document, {
                    depth: nextDepth,
                    budget: nextBudget,
                  }),
              )
            : await resolveStylesheet(href, document);
      } catch (error) {
        if (!(error instanceof CssComplexityLimitError)) {
          placeholder.remove();
          throw error;
        }
        stylesheet = null;
      }
      if (stylesheet?.trim()) {
        const style = createEpubElement(document, 'style');
        style.textContent = stylesheet;
        placeholder.replaceWith(style);
      } else {
        placeholder.remove();
      }
    }),
  );
}

function installEpubContentPolicy(document: Document): void {
  const head =
    document.head ??
    [...document.documentElement.children].find(
      (element) => element.localName.toLowerCase() === 'head',
    ) ??
    document.documentElement.insertBefore(
      createEpubElement(document, 'head'),
      document.documentElement.firstChild,
    );
  const existing = [...head.children].find(
    (element) =>
      element.localName.toLowerCase() === 'meta' &&
      getAttributeCaseInsensitive(element, 'http-equiv')?.toLowerCase() ===
        'content-security-policy' &&
      getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY,
  );
  if (existing) {
    if (head.firstElementChild !== existing) head.prepend(existing);
    return;
  }
  const policy = createEpubElement(document, 'meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', EPUB_CONTENT_SECURITY_POLICY);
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

function stripReservedEpubStyleIds(document: Document): void {
  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    for (const attribute of [...element.attributes]) {
      if (
        (attribute.name.toLowerCase() === 'id' || attribute.localName.toLowerCase() === 'id') &&
        attribute.value.startsWith(EPUBJS_THEME_STYLE_PREFIX)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  });
}

function assertSafeHtmlReparse(document: Document): void {
  if (
    document.contentType === 'text/html' ||
    typeof XMLSerializer === 'undefined' ||
    typeof DOMParser === 'undefined'
  ) {
    return;
  }
  const serialized = new XMLSerializer().serializeToString(document);
  const reparsed = new DOMParser().parseFromString(serialized, 'text/html');
  if (hasDocumentParserError(reparsed)) {
    throw new Error('EPUB XHTML failed HTML reparse safety verification.');
  }
  const firstHeadChild = reparsed.head?.firstElementChild;
  if (
    !firstHeadChild ||
    firstHeadChild.localName.toLowerCase() !== 'meta' ||
    getAttributeCaseInsensitive(firstHeadChild, 'http-equiv')?.toLowerCase() !==
      'content-security-policy' ||
    getAttributeCaseInsensitive(firstHeadChild, 'content') !== EPUB_CONTENT_SECURITY_POLICY
  ) {
    throw new Error('EPUB Content-Security-Policy meta lost during HTML reparse.');
  }

  let baseCount = 0;
  let policyCount = 0;
  for (const element of reparsed.querySelectorAll('*')) {
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag) || tag === 'link') {
      throw new Error(`Unsafe element <${tag}> survived XHTML-to-HTML reparse.`);
    }
    if (tag === 'base') {
      baseCount += 1;
      const href = getAttributeCaseInsensitive(element, 'href') ?? '';
      if (baseCount > 1 || !isSafeBaseReference(href, document)) {
        throw new Error('Unsafe <base> element survived XHTML-to-HTML reparse.');
      }
    }
    if (tag === 'meta') {
      const httpEquiv = getAttributeCaseInsensitive(element, 'http-equiv');
      if (httpEquiv !== null) {
        if (
          element.parentElement === reparsed.head &&
          httpEquiv.toLowerCase() === 'content-security-policy' &&
          getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY
        ) {
          policyCount += 1;
        } else {
          throw new Error('Unsafe <meta http-equiv> survived XHTML-to-HTML reparse.');
        }
      }
      if (getAttributeCaseInsensitive(element, 'name')?.toLowerCase() === 'referrer') {
        throw new Error('Unsafe <meta name="referrer"> survived XHTML-to-HTML reparse.');
      }
    }
    if (tag === 'style') {
      const styleId = getAttributeCaseInsensitive(element, 'id') ?? '';
      const isThemeStyle = styleId.startsWith(EPUBJS_THEME_STYLE_PREFIX);
      const cssText = element.textContent ?? '';
      const checked = sanitizePlainOrTokenizedCss(
        cssText,
        document.baseURI,
        (reference) => defaultCssResourceResolver(reference, document.baseURI),
        !isThemeStyle,
      );
      if (!isThemeStyle && /@import/i.test(checked) && cssText !== checked) {
        throw new Error('Unsanitized CSS @import survived XHTML-to-HTML reparse.');
      }
    }
    for (const attribute of element.attributes) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
      if (
        name === SAVED_TABINDEX_ATTR ||
        localName === SAVED_TABINDEX_ATTR ||
        name === 'data-turnleaf-sanitized' ||
        localName === 'data-turnleaf-sanitized' ||
        name.startsWith('on') ||
        localName.startsWith('on') ||
        name === 'ping' ||
        localName === 'ping' ||
        name === 'srcdoc' ||
        localName === 'srcdoc' ||
        name === 'xml:base'
      ) {
        throw new Error(`Unsafe attribute "${attribute.name}" survived XHTML-to-HTML reparse.`);
      }
      if (
        name === 'srcset' ||
        localName === 'srcset' ||
        name === 'imagesrcset' ||
        localName === 'imagesrcset'
      ) {
        if (sanitizeSrcset(attribute.value, document.baseURI) !== attribute.value) {
          throw new Error('Unsafe srcset survived XHTML-to-HTML reparse.');
        }
        continue;
      }
      if (name === 'style' || localName === 'style') {
        const checkedStyle = sanitizePlainOrTokenizedCss(
          attribute.value,
          document.baseURI,
          (reference) => defaultCssResourceResolver(reference, document.baseURI),
        );
        if (!checkedStyle) {
          throw new Error('Unsafe inline style survived XHTML-to-HTML reparse.');
        }
        continue;
      }
      if (!RESOURCE_ATTRIBUTES.has(name) && !RESOURCE_ATTRIBUTES.has(localName)) continue;
      if (tag === 'base') continue;
      const isHref = name === 'href' || localName === 'href';
      const isSrc = name === 'src' || localName === 'src';
      const isMediaSource =
        isSrc &&
        (tag === 'audio' ||
          tag === 'video' ||
          (tag === 'source' &&
            ['audio', 'video'].includes(element.parentElement?.localName.toLowerCase() ?? '')));
      const kind: EpubReferenceKind =
        isHref && (tag === 'a' || tag === 'area') ? 'link' : isMediaSource ? 'media' : 'resource';
      if (!isSafeEpubReference(attribute.value, kind, document.baseURI)) {
        throw new Error(
          `Unsafe resource reference "${attribute.name}" survived XHTML-to-HTML reparse.`,
        );
      }
    }
  }
  if (policyCount !== 1) {
    throw new Error('Duplicate or missing EPUB Content-Security-Policy meta after HTML reparse.');
  }
}

export async function sanitizeEpubDocument(
  document: Document,
  stylesheetCache: StylesheetCache = new Map(),
  resolveStylesheet?: StylesheetResolver | undefined,
): Promise<void> {
  if (hasDocumentParserError(document)) {
    resetDocumentToEmptyShell(document);
    throw new Error('EPUB document contains XML parser error.');
  }
  sanitizeXmlToHtmlHazards(document);
  if (!document.documentElement) {
    resetDocumentToEmptyShell(document);
    throw new Error('EPUB document root element is missing.');
  }
  const effectiveResolver: StylesheetResolver =
    resolveStylesheet ??
    ((href, currentDocument, context) => {
      if (!isLocalContentUrl(href, currentDocument)) {
        return Promise.resolve(null);
      }
      const targetUrl = new URL(href, currentDocument.baseURI);
      if (context?.depth !== undefined || context?.budget !== undefined) {
        return resolveLocalStylesheet(
          targetUrl,
          new Set([targetUrl.href]),
          context.depth ?? 0,
          context.budget,
        );
      }
      return loadLocalStylesheet(targetUrl, stylesheetCache);
    });

  let seenSafeBase = false;
  let seenPolicy = false;
  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    if (!element.isConnected) return;
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag)) {
      element.remove();
      return;
    }
    if (tag === 'title') {
      const titleText = element.textContent ?? '';
      if (!titleText) {
        element.remove();
      } else if (element.localName !== 'title') {
        const ns = element.namespaceURI;
        const normalizedTitle = ns
          ? document.createElementNS(ns, 'title')
          : document.createElement('title');
        normalizedTitle.textContent = titleText;
        element.replaceWith(normalizedTitle);
      } else if (
        element.childNodes.length !== 1 ||
        element.firstChild?.nodeType !== Node.TEXT_NODE
      ) {
        element.textContent = titleText;
      }
      return;
    }
    if (tag === 'base') {
      const href = getAttributeCaseInsensitive(element, 'href') ?? '';
      if (seenSafeBase || !isSafeBaseReference(href, document)) {
        element.remove();
      } else {
        seenSafeBase = true;
      }
      return;
    }
    if (tag === 'meta') {
      const httpEquiv = getAttributeCaseInsensitive(element, 'http-equiv');
      if (httpEquiv !== null) {
        if (
          !seenPolicy &&
          element.parentElement?.localName.toLowerCase() === 'head' &&
          httpEquiv.toLowerCase() === 'content-security-policy' &&
          getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY
        ) {
          seenPolicy = true;
          return;
        }
        element.remove();
        return;
      }
      if (getAttributeCaseInsensitive(element, 'name')?.toLowerCase() === 'referrer') {
        element.remove();
        return;
      }
    }
    if (tag === 'link' && !isStylesheetLink(element)) {
      element.remove();
      return;
    }

    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
      if (
        name === SAVED_TABINDEX_ATTR ||
        localName === SAVED_TABINDEX_ATTR ||
        name === 'data-turnleaf-sanitized' ||
        localName === 'data-turnleaf-sanitized' ||
        name.startsWith('on') ||
        localName.startsWith('on') ||
        name === 'ping' ||
        localName === 'ping' ||
        name === 'srcdoc' ||
        localName === 'srcdoc' ||
        name === 'xml:base'
      ) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (
        name === 'srcset' ||
        localName === 'srcset' ||
        name === 'imagesrcset' ||
        localName === 'imagesrcset'
      ) {
        const safeSrcset = sanitizeSrcset(attribute.value, document.baseURI);
        if (!safeSrcset) element.removeAttribute(attribute.name);
        else if (safeSrcset !== attribute.value) element.setAttribute(attribute.name, safeSrcset);
        continue;
      }
      if (name === 'style' || localName === 'style') {
        const safeStyle = sanitizeCss(attribute.value, document.baseURI);
        if (!safeStyle) element.removeAttribute(attribute.name);
        else if (safeStyle !== attribute.value) element.setAttribute(attribute.name, safeStyle);
        continue;
      }
      if (!RESOURCE_ATTRIBUTES.has(name) && !RESOURCE_ATTRIBUTES.has(localName)) continue;
      const isHref = name === 'href' || localName === 'href';
      const isSrc = name === 'src' || localName === 'src';
      const isStylesheet = isHref && tag === 'link';
      const isMediaSource =
        isSrc &&
        (tag === 'audio' ||
          tag === 'video' ||
          (tag === 'source' &&
            ['audio', 'video'].includes(element.parentElement?.localName.toLowerCase() ?? '')));
      const kind =
        isHref && (tag === 'a' || tag === 'area')
          ? 'link'
          : isStylesheet
            ? 'stylesheet'
            : isMediaSource
              ? 'media'
              : 'resource';
      if (!isSafeEpubReference(attribute.value, kind, document.baseURI)) {
        element.removeAttribute(attribute.name);
        if (isStylesheet) element.remove();
      }
    }
  });

  installEpubContentPolicy(document);

  const inlineStyles = [...document.querySelectorAll('*')].filter(
    (element): element is HTMLElement => element.localName.toLowerCase() === 'style',
  );
  const stylesheetsTask = sanitizeStylesheets(document, effectiveResolver);
  if (inlineStyles.length > 0) {
    await Promise.all(
      inlineStyles.map(async (style) => {
        const currentStyle = style.textContent ?? '';
        const styleId = getAttributeCaseInsensitive(style, 'id') ?? '';
        if (styleId.startsWith(EPUBJS_THEME_STYLE_PREFIX) && style.localName === 'style') {
          if (!currentStyle.trim()) {
            if (document.contentType !== 'text/html' && style.childNodes.length === 0) {
              style.textContent = ' ';
            }
            return;
          }
          let safeThemeStyle: string;
          try {
            safeThemeStyle = sanitizePlainOrTokenizedCss(
              currentStyle,
              document.baseURI,
              (reference) => defaultCssResourceResolver(reference, document.baseURI),
              false,
            );
          } catch (error) {
            if (!(error instanceof CssComplexityLimitError)) throw error;
            safeThemeStyle = '';
          }
          if (
            safeThemeStyle !== currentStyle ||
            style.childNodes.length !== 1 ||
            style.firstChild?.nodeType !== Node.TEXT_NODE
          ) {
            style.textContent =
              !safeThemeStyle.trim() && document.contentType !== 'text/html' ? ' ' : safeThemeStyle;
          }
          return;
        }
        let stylesheetText = currentStyle;
        if (
          currentStyle === '' &&
          document.contentType === 'text/html' &&
          style.localName === 'style'
        ) {
          try {
            const cssRules = (style as HTMLStyleElement).sheet?.cssRules;
            if (cssRules?.length) {
              stylesheetText = Array.from(cssRules, (rule) => rule.cssText).join('\n');
            }
          } catch {
            // An unreadable CSSOM stylesheet is dropped below rather than trusted.
          }
        }
        let safeStyle: string;
        try {
          safeStyle =
            (await sanitizeCssWithImports(
              stylesheetText,
              document.baseURI,
              (reference) => defaultCssResourceResolver(reference, document.baseURI),
              (safeTarget, nextDepth, nextBudget) =>
                effectiveResolver(safeTarget, document, {
                  depth: nextDepth,
                  budget: nextBudget,
                }),
            )) ?? '';
        } catch (error) {
          if (!(error instanceof CssComplexityLimitError)) throw error;
          safeStyle = '';
        }
        if (!safeStyle.trim()) {
          style.remove();
        } else if (style.localName !== 'style') {
          const ns = style.namespaceURI;
          const normalizedStyle = ns
            ? document.createElementNS(ns, 'style')
            : createEpubElement(document, 'style');
          const media = getAttributeCaseInsensitive(style, 'media');
          if (media) normalizedStyle.setAttribute('media', media);
          normalizedStyle.textContent = safeStyle;
          style.replaceWith(normalizedStyle);
        } else if (
          safeStyle !== currentStyle ||
          style.childNodes.length !== 1 ||
          style.firstChild?.nodeType !== Node.TEXT_NODE
        ) {
          style.textContent = safeStyle;
        }
      }),
    );
  }
  await stylesheetsTask;
  installEpubContentPolicy(document);
  try {
    assertSafeHtmlReparse(document);
  } catch (error) {
    resetDocumentToEmptyShell(document);
    throw error;
  }
}

type AnySpineHookFn = (...hookArgs: unknown[]) => unknown;

function normalizeError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string' && error.trim()) return new Error(error);
  return new Error(fallbackMessage);
}

function toAsyncSafeSpineHookFn(
  task: AnySpineHookFn,
  wrappedMap: WeakMap<AnySpineHookFn, AnySpineHookFn>,
): AnySpineHookFn {
  const existing = wrappedMap.get(task);
  if (existing) return existing;
  const wrapped: AnySpineHookFn = function (this: unknown, ...hookArgs: unknown[]): unknown {
    try {
      return task.apply(this, hookArgs);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  wrappedMap.set(task, wrapped);
  wrappedMap.set(wrapped, wrapped);
  return wrapped;
}

function clearSpineSectionState(section: unknown): void {
  if (!section || typeof section !== 'object') return;
  const target = section as {
    unload?: (() => void) | undefined;
    document?: unknown;
    contents?: unknown;
    output?: unknown;
  };
  if (typeof target.unload === 'function') {
    try {
      target.unload();
    } catch {
      // Clear partial fields explicitly below if unload throws.
    }
  }
  target.document = undefined;
  target.contents = undefined;
  target.output = undefined;
}

interface SpineSanitizerRegistration {
  task: AnySpineHookFn;
  rawTask: AnySpineHookFn;
  sanitizedDocuments: WeakSet<Document>;
  isAborted?: (() => boolean) | undefined;
  onError?: ((error: Error) => void) | undefined;
}

interface SpineHookGuardState {
  originalRegister: NonNullable<EpubSpineContentHook['register']>;
  wrappedTasks: WeakMap<AnySpineHookFn, AnySpineHookFn>;
  sanitizers: Set<SpineSanitizerRegistration>;
  guardedSections: WeakSet<object>;
  guardedSpines: WeakSet<object>;
  guardedSerializeHooks: WeakSet<object>;
}

const spineHookGuards = new WeakMap<object, SpineHookGuardState>();

function assertSpineGuardReady(
  contentHook: EpubSpineContentHook,
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
): void {
  if (typeof contentHook.list !== 'function') {
    throw new Error('EPUB spine content hook list is unavailable.');
  }
  const registered = contentHook.list();
  if (!Array.isArray(registered)) {
    throw new Error('EPUB spine content hook list is invalid.');
  }
  for (const entry of sanitizers) {
    if (entry.isAborted?.()) {
      throw createAbortedSpineSanitizeError();
    }
    if (!registered.includes(entry.task)) {
      throw new Error('EPUB spine content sanitizer hook was removed before render.');
    }
  }
}

function assertSpineDocumentCompleted(
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
  doc: unknown,
  section?: unknown,
): void {
  for (const entry of sanitizers) {
    if (entry.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    if (
      !doc ||
      typeof doc !== 'object' ||
      hasDocumentParserError(doc as Document) ||
      !entry.sanitizedDocuments.has(doc as Document)
    ) {
      clearSpineSectionState(section);
      throw new Error('EPUB chapter was not sanitized before serialization.');
    }
  }
}

function reportSpineGuardError(
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
  error: unknown,
  fallbackMessage: string,
): Error {
  if (isAbortedSpineSanitizeError(error)) {
    return error as Error;
  }
  const normalized = normalizeError(error, fallbackMessage);
  for (const entry of sanitizers) {
    entry.onError?.(normalized);
  }
  return normalized;
}

function guardSectionForSpineHook(
  section: unknown,
  contentHook: EpubSpineContentHook,
  guard: SpineHookGuardState,
): void {
  if (!section || typeof section !== 'object' || guard.guardedSections.has(section)) return;
  const target = section as SpineSection;
  if (typeof target.load !== 'function' && typeof target.render !== 'function') return;
  guard.guardedSections.add(section);

  if (typeof target.load === 'function') {
    const originalLoad = target.load;
    target.load = async function (
      this: SpineSection,
      request: (url: string) => Promise<Document>,
    ): Promise<unknown> {
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        const loaded = await originalLoad.call(this, request);
        if (this.document !== undefined || 'hooks' in this) {
          assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
          if (this.document?.documentElement && this.contents !== this.document.documentElement) {
            this.contents = this.document.documentElement;
            return this.contents;
          }
        }
        return loaded;
      } catch (error) {
        clearSpineSectionState(this);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB chapter was not sanitized before serialization.',
        );
      }
    };
  }

  if (typeof target.render === 'function') {
    target.render = async function (
      this: SpineSection,
      request?: (url: string) => Promise<Document>,
    ): Promise<string> {
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        const loadedContents = await this.load(request as (url: string) => Promise<Document>);
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        const rootElement = this.document?.documentElement;
        const serializeTarget = rootElement ?? (loadedContents as Element | undefined);
        if (!serializeTarget || (rootElement && loadedContents && loadedContents !== rootElement)) {
          this.contents = rootElement;
        }
        if (!rootElement) {
          throw new Error('EPUB chapter was not sanitized before serialization.');
        }
        const serialized = new XMLSerializer().serializeToString(rootElement);
        this.output = serialized;
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        if (typeof this.hooks?.serialize?.trigger === 'function') {
          await this.hooks.serialize.trigger(this.output, this);
        }
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        return this.output ?? serialized;
      } catch (error) {
        clearSpineSectionState(this);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB chapter failed pre-serialization verification.',
        );
      }
    };
  }
}

function guardBookSpineSections(
  book: EpubBookLike,
  contentHook: EpubSpineContentHook,
  guard: SpineHookGuardState,
): void {
  const spine = book.spine;
  if (!spine || typeof spine !== 'object') return;
  if (Array.isArray(spine.spineItems)) {
    for (const section of spine.spineItems) {
      guardSectionForSpineHook(section, contentHook, guard);
    }
  }
  const serializeHook = spine.hooks?.serialize;
  if (
    serializeHook &&
    typeof serializeHook === 'object' &&
    typeof serializeHook.trigger === 'function' &&
    !guard.guardedSerializeHooks.has(serializeHook)
  ) {
    guard.guardedSerializeHooks.add(serializeHook);
    const originalSerializeTrigger = serializeHook.trigger;
    serializeHook.trigger = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const section = args[1] as SpineSection | undefined;
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        if (
          section &&
          typeof section === 'object' &&
          ('document' in section || 'hooks' in section)
        ) {
          assertSpineDocumentCompleted(guard.sanitizers, section.document, section);
        }
        const result = await originalSerializeTrigger.apply(this, args);
        assertSpineGuardReady(contentHook, guard.sanitizers);
        if (
          section &&
          typeof section === 'object' &&
          ('document' in section || 'hooks' in section)
        ) {
          assertSpineDocumentCompleted(guard.sanitizers, section.document, section);
        }
        return result;
      } catch (error) {
        clearSpineSectionState(section);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB spine serialize guard rejected unsanitized chapter.',
        );
      }
    };
  }
  if (!guard.guardedSpines.has(spine)) {
    guard.guardedSpines.add(spine);
    if (typeof spine.get === 'function') {
      const originalGet = spine.get;
      spine.get = function (this: unknown, target?: unknown): SpineSection | null | undefined {
        const section = originalGet.call(this, target);
        if (section) {
          guardSectionForSpineHook(section, contentHook, guard);
        }
        return section;
      };
    }
  }
}

export interface EpubSpineSanitizerOptions {
  isAborted?: (() => boolean) | undefined;
  onError?: ((error: Error) => void) | undefined;
  sanitizedDocuments?: WeakSet<Document> | undefined;
}

export interface InstalledEpubSpineSanitizer {
  contentHook: EpubSpineContentHook;
  hookTask: AnySpineHookFn;
}

export function registerEpubSpineSanitizer(
  book: EpubBookLike,
  stylesheetCache: StylesheetCache = new Map(),
  options?: EpubSpineSanitizerOptions | undefined,
): InstalledEpubSpineSanitizer {
  const toRegistrationError = (error: unknown, fallbackMessage: string): Error => {
    const normalized = normalizeError(error, fallbackMessage);
    options?.onError?.(normalized);
    return normalized;
  };

  if (!book || typeof book !== 'object' || !book.spine || typeof book.spine !== 'object') {
    throw toRegistrationError(null, 'EPUB spine content sanitizer hook is unavailable.');
  }
  const hooks = book.spine.hooks;
  const contentHook = hooks && typeof hooks === 'object' ? hooks.content : undefined;
  if (
    !contentHook ||
    typeof contentHook !== 'object' ||
    typeof contentHook.register !== 'function'
  ) {
    throw toRegistrationError(null, 'EPUB spine content sanitizer hook is unavailable.');
  }
  if (typeof contentHook.trigger !== 'function') {
    throw toRegistrationError(null, 'EPUB spine content trigger hook is invalid.');
  }
  if (typeof contentHook.list !== 'function') {
    throw toRegistrationError(null, 'EPUB spine content hook list is unavailable.');
  }

  let guard = spineHookGuards.get(contentHook);
  if (!guard) {
    const originalRegister = contentHook.register;
    const wrappedTasks = new WeakMap<AnySpineHookFn, AnySpineHookFn>();
    const sanitizers = new Set<SpineSanitizerRegistration>();
    try {
      const existingHooks = contentHook.list();
      if (!Array.isArray(existingHooks)) {
        throw new Error('EPUB spine content hook list is invalid.');
      }
      for (let index = 0; index < existingHooks.length; index += 1) {
        const entry = existingHooks[index];
        if (typeof entry === 'function') {
          existingHooks[index] = toAsyncSafeSpineHookFn(entry as AnySpineHookFn, wrappedTasks);
        }
      }
    } catch (error) {
      throw toRegistrationError(error, 'EPUB spine content sanitizer hook registration failed.');
    }

    const createdGuard: SpineHookGuardState = {
      originalRegister,
      wrappedTasks,
      sanitizers,
      guardedSections: new WeakSet<object>(),
      guardedSpines: new WeakSet<object>(),
      guardedSerializeHooks: new WeakSet<object>(),
    };
    guard = createdGuard;
    spineHookGuards.set(contentHook, createdGuard);

    contentHook.register = function (this: unknown, ...entries: unknown[]): void {
      const wrappedEntries = entries.map((entry) => {
        if (typeof entry === 'function') {
          return toAsyncSafeSpineHookFn(entry as AnySpineHookFn, wrappedTasks);
        }
        if (Array.isArray(entry)) {
          return entry.map((nested) =>
            typeof nested === 'function'
              ? toAsyncSafeSpineHookFn(nested as AnySpineHookFn, wrappedTasks)
              : nested,
          );
        }
        return entry;
      });
      (originalRegister as (...registerArgs: unknown[]) => void).apply(this, wrappedEntries);
    } as EpubSpineContentHook['register'];

    if (typeof contentHook.deregister === 'function') {
      const originalDeregister = contentHook.deregister;
      contentHook.deregister = function (this: unknown, fn: AnySpineHookFn): void {
        for (const entry of sanitizers) {
          if (fn === entry.rawTask || fn === entry.task) return;
        }
        originalDeregister.call(this, wrappedTasks.get(fn) ?? fn);
      };
    }

    const originalTrigger = contentHook.trigger;
    contentHook.trigger = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const section = args[1];
      if (section && typeof section === 'object') {
        guardSectionForSpineHook(section, contentHook, createdGuard);
      }
      try {
        assertSpineGuardReady(contentHook, sanitizers);
        const result = await originalTrigger.apply(this, args);
        const doc = args[0];
        if (doc && typeof doc === 'object') {
          assertSpineDocumentCompleted(sanitizers, doc, section);
          if (
            section &&
            typeof section === 'object' &&
            (doc as Document).documentElement &&
            (section as SpineSection).contents !== undefined &&
            (section as SpineSection).contents !== (doc as Document).documentElement
          ) {
            (section as SpineSection).contents = (doc as Document).documentElement;
          }
        }
        return result;
      } catch (error) {
        clearSpineSectionState(section);
        throw reportSpineGuardError(sanitizers, error, 'EPUB spine content sanitizer failed.');
      }
    };
  }

  const sanitizedDocuments = options?.sanitizedDocuments ?? new WeakSet<Document>();

  const sanitizeSpineContent = async (document: Document, section: SpineSection): Promise<void> => {
    if (options?.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    try {
      stripReservedEpubStyleIds(document);
      await sanitizeEpubDocument(
        document,
        stylesheetCache,
        async (href, currentDocument, context) => {
          if (options?.isAborted?.()) {
            throw createAbortedSpineSanitizeError();
          }
          const isNestedImport = context?.depth !== undefined || context?.budget !== undefined;
          if (href.toLowerCase().startsWith('blob:')) {
            if (!isSameOriginBlobUrl(href, currentDocument.baseURI)) return null;
            const blobUrl = new URL(href);
            return isNestedImport
              ? resolveLocalStylesheet(
                  blobUrl,
                  new Set([blobUrl.href]),
                  context.depth ?? 0,
                  context.budget,
                )
              : loadLocalStylesheet(blobUrl, stylesheetCache);
          }
          const sectionPath = section?.url ?? section?.href;
          if (book.archive?.getText && sectionPath) {
            const sectionUrl = resolveArchiveUrl(sectionPath, '/');
            const stylesheetUrl = sectionUrl ? resolveArchiveUrl(href, sectionUrl.pathname) : null;
            if (!stylesheetUrl || !sectionUrl) return null;
            return isNestedImport
              ? resolveArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(sectionUrl.pathname),
                  new Set([stylesheetUrl.pathname]),
                  context.depth ?? 0,
                  { baseURI: currentDocument.baseURI, isAborted: options?.isAborted },
                  context.budget,
                )
              : loadArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(sectionUrl.pathname),
                  stylesheetCache,
                  { baseURI: currentDocument.baseURI, isAborted: options?.isAborted },
                );
          }
          if (book.archived) {
            return null;
          }
          if (isLocalContentUrl(href, currentDocument)) {
            const localUrl = new URL(href, currentDocument.baseURI);
            return isNestedImport
              ? resolveLocalStylesheet(
                  localUrl,
                  new Set([localUrl.href]),
                  context.depth ?? 0,
                  context.budget,
                )
              : loadLocalStylesheet(localUrl, stylesheetCache);
          }
          return null;
        },
      );
    } catch (error) {
      clearSpineSectionState(section);
      throw error;
    }
    if (options?.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    if (section && typeof section === 'object' && document.documentElement) {
      section.contents = document.documentElement;
    }
    sanitizedDocuments.add(document);
  };

  const wrappedSanitize = toAsyncSafeSpineHookFn(
    sanitizeSpineContent as AnySpineHookFn,
    guard.wrappedTasks,
  );

  try {
    const existingList = contentHook.list();
    if (!Array.isArray(existingList)) {
      throw new Error('EPUB spine content hook list is invalid.');
    }
    guard.originalRegister.call(
      contentHook,
      wrappedSanitize as (document: Document, section: SpineSection) => Promise<void>,
    );
    const registered = contentHook.list();
    if (!Array.isArray(registered) || !registered.includes(wrappedSanitize)) {
      throw new Error('EPUB spine content sanitizer hook failed to register.');
    }
  } catch (error) {
    throw toRegistrationError(error, 'EPUB spine content sanitizer hook registration failed.');
  }

  guard.sanitizers.add({
    task: wrappedSanitize,
    rawTask: sanitizeSpineContent as AnySpineHookFn,
    sanitizedDocuments,
    isAborted: options?.isAborted,
    onError: options?.onError,
  });

  const activeGuard = guard;
  guardBookSpineSections(book, contentHook, activeGuard);
  void book.loaded?.spine?.then(
    () => {
      guardBookSpineSections(book, contentHook, activeGuard);
    },
    () => {},
  );

  return { contentHook, hookTask: wrappedSanitize };
}

const interceptedBookProperties = new WeakMap<object, Map<string, (value: unknown) => void>>();

function interceptBookProperty(
  book: object,
  property: 'archive' | 'resources' | 'spine',
  onAssign: (value: unknown) => void,
): boolean {
  let handlers = interceptedBookProperties.get(book);
  if (handlers?.has(property)) {
    handlers.set(property, onAssign);
    onAssign((book as Record<string, unknown>)[property]);
    return true;
  }
  if (!handlers) {
    handlers = new Map();
    interceptedBookProperties.set(book, handlers);
  }
  handlers.set(property, onAssign);
  let currentValue = (book as Record<string, unknown>)[property];
  if (currentValue !== undefined) onAssign(currentValue);
  try {
    Object.defineProperty(book, property, {
      configurable: true,
      enumerable: true,
      get: () => currentValue,
      set: (nextValue: unknown) => {
        currentValue = nextValue;
        handlers?.get(property)?.(nextValue);
      },
    });
    return true;
  } catch {
    return false;
  }
}

function collapseCfiRangeToStart(cfi: string): string {
  if (!cfi.startsWith('epubcfi(') || !cfi.endsWith(')') || !cfi.includes(',')) return cfi;
  const inner = cfi.slice(8, -1);
  const parts = inner.split(',');
  return parts.length === 3 ? `epubcfi(${parts[0]}${parts[1]})` : cfi;
}

function parseNumericCfiTokens(cfi: string): number[] | null {
  const collapsed = collapseCfiRangeToStart(cfi);
  if (!collapsed.startsWith('epubcfi(') || !collapsed.endsWith(')')) return null;
  const inner = collapsed.slice(8, -1);
  const [base, local = ''] = inner.split('!');
  if (!base) return null;
  const tokens: number[] = [];
  for (const part of [base, local]) {
    if (!part) continue;
    const [stepsPart = '', offsetPart] = part.split(':');
    for (const raw of stepsPart.split('/').filter(Boolean)) {
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num)) return null;
      tokens.push(num);
    }
    tokens.push(offsetPart !== undefined ? Number.parseInt(offsetPart, 10) || 0 : 0);
  }
  return tokens;
}

function compareFallbackCfi(a: string, b: string): number | null {
  const tokensA = parseNumericCfiTokens(a);
  const tokensB = parseNumericCfiTokens(b);
  if (!tokensA || !tokensB) return null;
  const len = Math.max(tokensA.length, tokensB.length);
  for (let i = 0; i < len; i += 1) {
    const va = tokensA[i] ?? 0;
    const vb = tokensB[i] ?? 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

function raceWithAbort<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  let pending: Promise<T>;
  try {
    pending = Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error);
  }
  void pending.catch(() => {});
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([pending, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly createdBlobUrls = new Set<string>();
  private readonly authorStyleMedia = new WeakMap<Element, string | null>();
  private readonly authorInlineStyles = new WeakMap<Element, string>();
  private readonly sanitizedDocuments = new WeakSet<Document>();
  private readonly patchedSpineHooks = new WeakMap<object, AnySpineHookFn>();
  private readonly patchedSections = new WeakSet<object>();
  private installedSpineContentHook: EpubSpineContentHook | null = null;
  private installedSpineHookTask: AnySpineHookFn | null = null;
  private spineSanitizerError: Error | null = null;
  private rejectSpineSanitizerFailed: ((error: Error) => void) | null = null;
  private readonly spineSanitizerFailedPromise: Promise<never>;
  private destroyed = false;
  private bookDestroyed = false;
  private resolveDestroyed: (() => void) | null = null;
  private readonly destroyedPromise = new Promise<void>((resolve) => {
    this.resolveDestroyed = resolve;
  });
  private readonly contentReadiness = new WeakMap<Contents, ContentReadiness>();
  private readonly patchedRenditions = new WeakSet<Rendition>();
  private readonly expandedManagers = new WeakSet<object>();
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
  private userNavigationPending = false;
  private userNavigationDispatched = false;
  private userNavigationStartCfi: string | null = null;
  private userNavigationOrigin: ReaderLocationOrigin = 'navigation';
  private pendingLinkReturnTarget: ReaderLinkReturnTarget | null = null;
  private readonly paletteCache = new Map<string, ResolvedReaderPalette>();
  private themeCss = '';
  private reflowPending = false;
  private appearance: Appearance | null = null;
  private highlightStyleKey: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private pendingViewportResize: { width: number; height: number } | null = null;
  private viewportTarget: HTMLElement | null = null;
  private renditionStarted = false;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private internalDisplayDepth = 0;
  private executingRenditionDisplay: ActiveRenditionDisplay | null = null;
  private reportingLocationOwner: ActiveRenditionDisplay | null = null;
  private readonly pendingInternalDisplayCancels = new Set<() => void>();
  private readonly pendingPageTurnCancels = new Set<() => void>();
  private pendingAbortRestoreCfi: string | null = null;
  private inFlightDisplayCount = 0;
  private activeDisplayAbort: AbortController | null = null;
  private standaloneAbortGeneration: number | null = null;
  private activeDisplayGeneration = 0;
  private activePageTurnGeneration = 0;
  private activeDisplayTarget: string | null = null;
  private activeDisplaySectionHref: string | null = null;
  private suppressAbortedReportLocation = false;
  private readonly abortedDisplayGuards = new Set<AbortedDisplayGuard>();
  private destroying = false;
  private aligningFocusTarget: Element | null = null;

  private renderedListener:
    ((section?: { index?: number; href?: string }, view?: EpubHighlightView) => void) | null = null;
  private removedListener: ((section?: unknown, view?: EpubHighlightView) => void) | null = null;
  private resizedListener: ((size?: { width?: number; height?: number }) => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private storedHighlights: ReaderHighlightInput[] = [];
  private reportedMissingHighlightIds = new Set<string>();
  private onHighlightResolution: ((resolution: ReaderHighlightResolution) => void) | null = null;
  private appliedThemeKey: string | null = null;

  private readonly activeViews = new Map<EpubHighlightView, ActiveHighlightViewState>();
  private readonly resizingViews = new Set<EpubHighlightView>();
  private readonly pendingSelectionCancels = new Set<() => void>();
  private readonly unloadedContents = new WeakSet<Contents>();
  private readonly contentsFrames = new WeakMap<Contents, Node>();
  private pointerGesture: { startX: number; startY: number; moved: boolean } | null = null;
  private lastContentScrollAt = 0;
  private illustrationGeneration = 0;
  private onIllustration:
    ((illustration: ReaderIllustration, opener: HTMLElement | null) => void) | null = null;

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

  constructor(private readonly bookUrl: string | ArrayBuffer) {
    this.spineSanitizerFailedPromise = new Promise<never>((_, reject) => {
      this.rejectSpineSanitizerFailed = reject;
    });
    this.spineSanitizerFailedPromise.catch(() => {});

    this.book = ePub(bookUrl);
    const book = this.book as unknown as EpubBookLike & object;
    interceptBookProperty(book, 'archive', (archive) => {
      this.installArchiveUrlTracker(archive);
    });
    interceptBookProperty(book, 'resources', (resources) => {
      this.installResourceCssSanitizer(resources);
    });
    void book.loaded?.resources?.then(
      (loadedResources) => {
        this.installResourceCssSanitizer(loadedResources ?? book.resources);
      },
      () => {},
    );
    const bookWithReplacements = book as {
      replacements?: () => Promise<unknown>;
      spine?: {
        hooks?: {
          serialize?: {
            register?: (
              fn: (output: string, section: { output?: string; url?: string }) => void,
            ) => void;
          };
        };
      };
      resources?: EpubResourcesLike & { replacements?: () => Promise<unknown> };
    };
    if (typeof bookWithReplacements.replacements === 'function') {
      bookWithReplacements.replacements = async () => {
        if (this.destroyed || this.spineSanitizerError || !bookWithReplacements.resources) {
          return [];
        }
        bookWithReplacements.spine?.hooks?.serialize?.register?.((output, section) => {
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          if (typeof bookWithReplacements.resources?.substitute !== 'function') {
            return;
          }
          section.output = bookWithReplacements.resources.substitute(output, section.url ?? '');
        });
        if (typeof bookWithReplacements.resources.replacements === 'function') {
          await bookWithReplacements.resources.replacements();
        }
        if (
          this.destroyed ||
          this.spineSanitizerError ||
          typeof bookWithReplacements.resources?.replaceCss !== 'function'
        ) {
          return [];
        }
        return bookWithReplacements.resources.replaceCss();
      };
    }

    this.installSpineSanitizer(book);
    interceptBookProperty(book, 'spine', () => {
      if (this.destroyed) return;
      this.installSpineSanitizer(book);
    });
    void book.loaded?.spine?.then(
      () => {
        if (this.destroyed) return;
        this.installSpineSanitizer(book);
      },
      () => {},
    );
  }

  private recordSpineSanitizerFailure(error: unknown, abortImmediately: boolean): Error {
    const normalized = normalizeError(
      error,
      'EPUB spine content sanitizer hook could not be installed.',
    );
    this.spineSanitizerError ??= normalized;
    this.rejectSpineSanitizerFailed?.(this.spineSanitizerError);
    (
      this.rendition as unknown as { starting?: { resolve?: () => void } } | null
    )?.starting?.resolve?.();
    if (abortImmediately) {
      this.destroy();
    }
    return this.spineSanitizerError;
  }

  private installSpineSanitizerOnBookTarget(
    targetBook: EpubBookLike,
  ): InstalledEpubSpineSanitizer | null {
    const contentHook = targetBook.spine?.hooks?.content;
    if (contentHook && typeof contentHook === 'object') {
      const existingTask = this.patchedSpineHooks.get(contentHook);
      if (existingTask) {
        if (
          typeof contentHook.register !== 'function' ||
          typeof contentHook.trigger !== 'function' ||
          typeof contentHook.list !== 'function'
        ) {
          this.recordSpineSanitizerFailure(
            new Error('EPUB spine content sanitizer hook is unavailable.'),
            true,
          );
          return null;
        }
        try {
          const registered = contentHook.list();
          if (!Array.isArray(registered) || !registered.includes(existingTask)) {
            this.recordSpineSanitizerFailure(
              new Error('EPUB spine content sanitizer hook was cleared before render.'),
              true,
            );
            return null;
          }
        } catch (error) {
          this.recordSpineSanitizerFailure(error, true);
          return null;
        }
        return { contentHook, hookTask: existingTask };
      }
    }

    try {
      const installed = registerEpubSpineSanitizer(targetBook, this.stylesheetCache, {
        isAborted: () => this.destroyed,
        sanitizedDocuments: this.sanitizedDocuments,
        onError: (error) => {
          this.recordSpineSanitizerFailure(error, false);
        },
      });
      this.patchedSpineHooks.set(installed.contentHook, installed.hookTask);
      return installed;
    } catch (error) {
      this.recordSpineSanitizerFailure(error, true);
      return null;
    }
  }

  private installSpineSanitizer(book: EpubBookLike): void {
    const installed = this.installSpineSanitizerOnBookTarget(book);
    if (!installed) return;
    this.installedSpineContentHook = installed.contentHook;
    this.installedSpineHookTask = installed.hookTask;
  }

  private guardSpineSections(book: EpubBookLike, explicitSections?: SpineSection[]): void {
    const sections: SpineSection[] = explicitSections
      ? [...explicitSections]
      : Array.isArray(book.spine?.spineItems)
        ? [...book.spine.spineItems]
        : this.spine
          ? [...this.spine.sections]
          : [];

    for (const section of sections) {
      if (!section || typeof section !== 'object') continue;
      if ('hooks' in section) {
        const sectionHook = section.hooks?.content;
        if (
          !sectionHook ||
          typeof sectionHook !== 'object' ||
          typeof sectionHook.register !== 'function' ||
          typeof sectionHook.trigger !== 'function' ||
          typeof sectionHook.list !== 'function'
        ) {
          throw this.recordSpineSanitizerFailure(
            new Error('EPUB section content sanitizer hook is unavailable.'),
            false,
          );
        }
        if (sectionHook !== this.installedSpineContentHook) {
          const sectionInstalled = this.installSpineSanitizerOnBookTarget({
            archived: book.archived,
            archive: book.archive,
            spine: { hooks: section.hooks },
          });
          if (!sectionInstalled) {
            throw (
              this.spineSanitizerError ??
              new Error('EPUB section content sanitizer hook could not be installed.')
            );
          }
        }
      }

      if (
        typeof section.load === 'function' &&
        ('hooks' in section || 'render' in section) &&
        !this.patchedSections.has(section)
      ) {
        this.patchedSections.add(section);
        const originalLoad = section.load;
        section.load = async (request) => {
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          this.assertSpineSanitizerReady();
          let loaded: unknown;
          try {
            loaded = await originalLoad.call(section, request);
          } catch (error) {
            clearSpineSectionState(section);
            throw error;
          }
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          const sectionDoc = section.document;
          if (
            (sectionDoc !== undefined || 'hooks' in section) &&
            (!sectionDoc ||
              hasDocumentParserError(sectionDoc) ||
              !this.sanitizedDocuments.has(sectionDoc))
          ) {
            clearSpineSectionState(section);
            throw this.recordSpineSanitizerFailure(
              new Error('EPUB chapter was not sanitized before serialization.'),
              false,
            );
          }
          return loaded;
        };

        if (typeof section.render === 'function') {
          const originalRender = section.render;
          section.render = async (request) => {
            if (this.spineSanitizerError) {
              clearSpineSectionState(section);
              throw this.spineSanitizerError;
            }
            if (this.destroyed) {
              clearSpineSectionState(section);
              throw createAbortedSpineSanitizeError();
            }
            this.assertSpineSanitizerReady();
            const rendered = await originalRender.call(section, request);
            if (this.spineSanitizerError) {
              clearSpineSectionState(section);
              throw this.spineSanitizerError;
            }
            if (this.destroyed) {
              clearSpineSectionState(section);
              throw createAbortedSpineSanitizeError();
            }
            const sectionDoc = section.document;
            if (
              !sectionDoc ||
              hasDocumentParserError(sectionDoc) ||
              !this.sanitizedDocuments.has(sectionDoc)
            ) {
              clearSpineSectionState(section);
              throw this.recordSpineSanitizerFailure(
                new Error('EPUB chapter was not sanitized before serialization.'),
                false,
              );
            }
            return rendered;
          };
        }
      }
    }
  }

  private assertSpineSanitizerReady(): void {
    if (this.spineSanitizerError) {
      throw this.spineSanitizerError;
    }
    const book = this.book as unknown as EpubBookLike;
    const contentHook = book.spine?.hooks?.content;
    if (
      !contentHook ||
      typeof contentHook !== 'object' ||
      contentHook !== this.installedSpineContentHook ||
      !this.installedSpineHookTask ||
      typeof contentHook.register !== 'function' ||
      typeof contentHook.trigger !== 'function' ||
      typeof contentHook.list !== 'function'
    ) {
      throw this.recordSpineSanitizerFailure(
        new Error('EPUB spine content sanitizer hook is unavailable.'),
        false,
      );
    }
    let registered: unknown;
    try {
      registered = contentHook.list();
    } catch (error) {
      throw this.recordSpineSanitizerFailure(error, false);
    }
    if (!Array.isArray(registered) || !registered.includes(this.installedSpineHookTask)) {
      throw this.recordSpineSanitizerFailure(
        new Error('EPUB spine content sanitizer hook was removed before render.'),
        false,
      );
    }
    this.guardSpineSections(book);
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
    onIllustration?: (illustration: ReaderIllustration, opener: HTMLElement | null) => void,
    onHighlightResolution?: (resolution: ReaderHighlightResolution) => void,
  ): Promise<void> {
    try {
      this.assertSpineSanitizerReady();
      if (this.destroyed) return;
      this.onIllustration = onIllustration ?? null;
      this.onHighlightResolution = onHighlightResolution ?? null;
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
      this.installViewExpansion(this.rendition);
      this.observeViewport(target);
      this.bindEpubContainer();
    } catch (error) {
      this.destroy();
      throw error;
    }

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
            const range = selection!.getRangeAt(0);
            const sectionIndex = (contents as unknown as { sectionIndex?: number }).sectionIndex;
            const href =
              typeof sectionIndex === 'number'
                ? this.getSpine().sections[sectionIndex]?.href
                : undefined;
            onSelection({
              cfi: contents.cfiFromRange(range),
              text,
              ...(href ? { href } : {}),
              ...extractSelectionContext(contents.document, range),
            });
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
      const abortedGuard = this.findMatchingAbortedDisplayGuard(location);
      if (abortedGuard) {
        const restoreLocation = this.current ?? abortedGuard.preDisplayLocation;
        if (restoreLocation && this.rendition) {
          (this.rendition as { location?: Location }).location = restoreLocation;
        }
        const restoreCfi = restoreLocation?.start.cfi ?? abortedGuard.preDisplayCfi;
        if (
          restoreCfi &&
          this.rendition &&
          !this.destroying &&
          !this.destroyed &&
          this.inFlightDisplayCount === 0 &&
          !this.userNavigationPending &&
          location.start.cfi !== restoreCfi &&
          abortedGuard.restoredAtGeneration !== this.locationGeneration
        ) {
          abortedGuard.restoredAtGeneration = this.locationGeneration;
          this.preserveCfi(restoreCfi, this.locationGeneration, true);
        }
        return;
      }
      for (const item of [...this.abortedDisplayGuards]) {
        if (item.settled) this.abortedDisplayGuards.delete(item);
      }
      const prevStart = this.current?.start ?? null;
      const startCfi = this.userNavigationStartCfi ?? prevStart?.cfi ?? null;
      const isUserNavigation =
        this.userNavigationPending &&
        this.userNavigationDispatched &&
        (startCfi ? startCfi !== location.start.cfi : !this.reflowPending);
      if (
        isUserNavigation ||
        (prevStart !== null &&
          (prevStart.cfi !== location.start.cfi ||
            prevStart.index !== location.start.index ||
            prevStart.displayed.page !== location.start.displayed.page))
      ) {
        this.illustrationGeneration += 1;
      }
      const origin = isUserNavigation ? this.userNavigationOrigin : 'restore';
      const returnTarget = origin === 'link' ? this.pendingLinkReturnTarget : null;
      if (startCfi !== location.start.cfi) {
        this.cancelPendingSelections();
        onSelection?.(null);
      }
      this.current = location;
      this.pendingAbortRestoreCfi = null;
      this.initialDisplayTarget = null;
      if (this.rendition && 'manager' in this.rendition) {
        (this.rendition as { location?: Location }).location = location;
      }
      if (
        isUserNavigation ||
        (this.userNavigationDispatched &&
          (this.userNavigationOrigin === 'link' || !this.reflowPending))
      ) {
        this.userNavigationPending = false;
        this.userNavigationDispatched = false;
        this.userNavigationStartCfi = null;
        this.userNavigationOrigin = 'navigation';
        this.pendingLinkReturnTarget = null;
      }
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      this.reportLocation(location, origin, returnTarget);
      if (this.reflowPending) {
        this.reflowPending = false;
        this.preserveCfi(location.start.cfi, this.locationGeneration);
      }
    };
    this.rendition.on('relocated', this.relocated);

    this.renderedListener = (section, view) => {
      this.handleViewRendered(section, view);
      this.syncViewExpansion(view);

      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncHighlightUnderlayStacking();
      this.syncVisibleColumnLinks();
    };
    this.removedListener = (_section, view) => {
      this.disposeHighlightView(view);
    };
    this.resizedListener = (size) => {
      if (size?.width && size?.height) {
        this.viewportSize = {
          width: Math.floor(size.width),
          height: Math.floor(size.height),
        };
      }
      this.resizeRevision += 1;
      this.cancelPendingSelections();
      this.cleanupDetachedContents();
      if (this.inFlightDisplayCount > 0 && this.activeDisplayAbort !== null) {
        this.abortInFlightDisplay();
        if (
          this.rendition &&
          this.current &&
          (this.rendition.location?.start?.cfi ?? null) !== this.current.start.cfi
        ) {
          (this.rendition as { location?: Location }).location = this.current;
        }
      }
      this.syncActiveHighlights(true);
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      if (
        this.rendition &&
        !this.current &&
        !this.rendition.location?.start?.cfi &&
        !this.activeInitialDisplay &&
        !this.userNavigationPending &&
        this.initialDisplayTarget !== null
      ) {
        const fallbackTarget = this.initialDisplayTarget;
        void this.enqueueGuardedInternalDisplay(
          fallbackTarget || undefined,
          this.locationGeneration,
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
      if (action) {
        this.illustrationGeneration += 1;
        onTap(action);
      }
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
      const gestureMoved = this.pointerGesture?.moved ?? false;
      this.pointerGesture = null;
      if (this.hasNonCollapsedSelection(contents)) return;
      if (gestureMoved || Date.now() - this.lastContentScrollAt < RECENT_SCROLL_GUARD_MS) return;
      const eventTarget = event.target as Element | null;
      if (this.isScrollbarClick(event, eventTarget)) return;
      const anchor = eventTarget?.closest?.('a, area') ?? null;
      if (anchor && (anchor.hasAttribute('href') || anchor.hasAttribute('xlink:href'))) {
        const href = anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? '';
        if (isSafeEpubReference(href, 'link')) this.beginLinkedNavigation();
        return;
      }
      if (
        event.defaultPrevented ||
        eventTarget?.closest?.(
          'button, input, select, textarea, audio, video, [contenteditable="true"]',
        )
      ) {
        return;
      }
      const media = eventTarget?.closest?.('svg, img') ?? null;
      if (media && this.onIllustration) {
        const frameElement = (contents.window?.frameElement as HTMLElement | null) ?? null;
        const active = activeElement();
        const opener =
          active && active !== document.body && active !== document.documentElement
            ? active
            : frameElement;
        void this.handleIllustrationTap(media, contents, opener);
        return;
      }
      if (anchor) return;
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
      const zone = resolveReaderTapZone(xRatio, yRatio, this.readingDirection(contents));
      if (zone !== 'center') this.illustrationGeneration += 1;
      onTap(zone);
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
    try {
      this.applyAppearance(appearance);
      const restoreGeneration = this.beginLocationOperation(false);
      await this.rendition.started;
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (this.destroyed) return;
      this.renditionStarted = true;
      this.assertSpineSanitizerReady();
      this.bindEpubContainer();
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
      this.installViewExpansion(this.rendition);
      this.syncViewportSize(target);
      if (cfi) {
        const status = await this.displaySavedCfi(cfi, restoreGeneration);
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (status === 'displayed') {
          this.finishInitialOpen(restoreGeneration);
          return;
        }
        if (status !== 'missing' || !this.isCurrentLocationOperation(restoreGeneration)) return;
      }
      if (serverXPath) {
        const status = await this.displayXPath(serverXPath, restoreGeneration);
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (status === 'displayed') {
          this.finishInitialOpen(restoreGeneration);
          return;
        }
        if (status !== 'missing' || !this.isCurrentLocationOperation(restoreGeneration)) return;
      }
      if (serverPercentage && serverPercentage > 0) {
        const status = await this.displayPercentage(serverPercentage, restoreGeneration);
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (status === 'displayed') {
          this.finishInitialOpen(restoreGeneration);
          return;
        }
        if (status !== 'missing' || !this.isCurrentLocationOperation(restoreGeneration)) return;
      }
      const fallbackStatus = await this.displayAtGeneration(undefined, restoreGeneration);
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (fallbackStatus === 'displayed') {
        this.finishInitialOpen(restoreGeneration);
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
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
    await this.navigatePage(() => this.rendition!.next());
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigatePage(() => this.rendition!.prev());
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

  resolveAnnotationLocation(cfi: string, savedHref?: string): ResolvedAnnotationLocation | null {
    const { sections, indexes, hrefs } = this.getSpine();
    if (sections.length === 0) return null;
    const sectionCount = Math.max(1, sections.length);

    if (savedHref?.trim()) {
      const resolvedHref = resolveDisplayHref(savedHref.trim(), this.navigationBasePath(), hrefs);
      const candidatePath = resolvedHref.split('#', 1)[0]?.trim() ?? '';
      const matched = indexes.has(candidatePath)
        ? candidatePath
        : (matchSpineHref(candidatePath, hrefs) ?? null);
      if (matched !== null) {
        const sectionPos = indexes.get(matched);
        const section = sectionPos !== undefined ? sections[sectionPos] : undefined;
        if (section && sectionPos !== undefined) {
          return {
            href: section.href,
            spineIndex: section.index,
            percentage: sectionPos / sectionCount,
          };
        }
      }
    }

    const spinePos = parseCfiSpineIndex(cfi);
    if (spinePos === null) return null;
    const section = sections.find((item) => item.index === spinePos) ?? sections[spinePos];
    if (!section) return null;
    const sectionPos = indexes.get(section.href) ?? spinePos;
    return {
      href: section.href,
      spineIndex: section.index,
      percentage: Math.max(0, Math.min(1, sectionPos / sectionCount)),
    };
  }

  spineHrefs(): string[] {
    return this.getSpine().sections.map((section) => section.href);
  }

  updateHighlights(annotations: readonly ReaderHighlightInput[]): void {
    this.storedHighlights = annotations.map((annotation) => ({ ...annotation }));
    const activeIds = new Set(
      annotations
        .map((annotation) => annotation.id)
        .filter((id): id is string => typeof id === 'string'),
    );
    for (const id of [...this.reportedMissingHighlightIds]) {
      if (!activeIds.has(id)) this.reportedMissingHighlightIds.delete(id);
    }
    if (this.storedHighlights.length === 0) {
      this.highlightStyleKey = null;
    }
    if (!this.rendition) return;

    const highlightStyles =
      this.storedHighlights.length > 0
        ? this.resolvePalette(this.appearance?.mode ?? 'light').highlight
        : null;
    const styleKey = highlightStyles ? JSON.stringify(highlightStyles) : null;
    const styleChanged =
      styleKey !== null && this.highlightStyleKey !== null && this.highlightStyleKey !== styleKey;
    if (styleKey !== null) {
      this.highlightStyleKey = styleKey;
    }

    this.collectActiveViews();
    for (const [view, state] of [...this.activeViews.entries()]) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      if (state.sectionIndex === null) continue;
      const candidates = this.getCandidateHighlightsForView(view, state);
      const nextSignature = buildHighlightCandidateSignature(candidates);
      if (nextSignature !== state.candidateSignature) {
        this.syncViewHighlights(view, state, true);
      } else if (styleChanged && candidates.length > 0) {
        this.syncViewHighlights(view, state, false);
      }
    }
    this.syncHighlightUnderlayStacking();
  }

  async displayAnnotation(
    annotation: ReaderHighlightInput,
    signal?: AbortSignal,
  ): Promise<ReaderAnnotationDisplayResult> {
    if (!this.rendition) return { status: 'missing' };
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderAnnotationDisplayResult> => {
        const CfiClass = getEpubCfiConstructor(this.rendition);
        if (!CfiClass) return { status: 'missing' };

        const trackedBefore = Boolean(
          annotation.id && this.storedHighlights.some((item) => item.id === annotation.id),
        );
        const finalizeDisplay = (
          cfi: string,
          href: string,
          canRepair: boolean,
        ): ReaderAnnotationDisplayResult => {
          if (!canRepair) return { status: 'displayed', cfi, href };
          if (!trackedBefore) return { status: 'repaired', cfi, href };
          const current = this.storedHighlights.find((item) => item.id === annotation.id);
          if (!current) return { status: 'displayed', cfi, href };
          if (current.cfi === cfi && (!current.href || current.href === href)) {
            return { status: 'repaired', cfi, href };
          }
          const applied = this.recordRepairedHighlight(annotation.id, annotation.cfi, cfi, href);
          return { status: applied ? 'repaired' : 'displayed', cfi, href };
        };

        const parsed = parseRuntimeCfi(annotation.cfi, CfiClass);
        const primarySection =
          (annotation.href ? this.findSpineSectionByHref(annotation.href) : null) ??
          (parsed ? this.resolveSpineSectionForCfi(parsed) : null);

        if (primarySection) {
          const outcome = await this.resolveAnnotationInSection(
            annotation,
            parsed,
            primarySection,
            CfiClass,
            op.isAborted,
          );
          if (op.isAborted()) return { status: 'aborted' };
          if (outcome) {
            try {
              await this.awaitRenditionDisplay(outcome.cfi, op.signal, op.generation);
              if (op.isAborted()) return { status: 'aborted' };
              return finalizeDisplay(outcome.cfi, primarySection.href, outcome.repaired);
            } catch (error) {
              return op.isAborted() || isAbortedViewDisplayError(error)
                ? { status: 'aborted' }
                : { status: 'missing' };
            }
          }
        }

        if (annotation.excerpt && normalizeWhitespace(annotation.excerpt)) {
          const crossChapter = await this.findCrossChapterAnnotation(
            annotation,
            primarySection,
            CfiClass,
            op.isAborted,
          );
          if (op.isAborted()) return { status: 'aborted' };
          if (crossChapter) {
            const canPersistRepair = annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH;
            try {
              await this.awaitRenditionDisplay(crossChapter.cfi, op.signal, op.generation);
              if (op.isAborted()) {
                crossChapter.unloadAfterFailure();
                return { status: 'aborted' };
              }
              return finalizeDisplay(crossChapter.cfi, crossChapter.section.href, canPersistRepair);
            } catch (error) {
              crossChapter.unloadAfterFailure();
              return op.isAborted() || isAbortedViewDisplayError(error)
                ? { status: 'aborted' }
                : { status: 'missing' };
            }
          }
        }

        return op.isAborted() ? { status: 'aborted' } : { status: 'missing' };
      },
      () => ({ status: 'aborted' }),
    );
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
    }
  }

  async search(query: string, signal?: AbortSignal, limit = 100): Promise<ReaderSearchResult[]> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const normalizedQuery = normalizeReaderSearchQuery(query);
    if (!normalizedQuery || !(limit > 0)) return [];
    this.assertSpineSanitizerReady();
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

  async display(href: string, signal?: AbortSignal): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    const target = this.resolveDisplayTarget(href);
    await this.navigate(
      (op) => this.awaitRenditionDisplay(target, op.signal, op.generation),
      signal,
    );
  }

  async displayHrefStatus(href: string, signal?: AbortSignal): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const section = this.findSpineSectionByHref(href);
        if (!section) return 'missing';
        let target = section.href;
        const fragment = href.includes('#') ? href.slice(href.indexOf('#') + 1).trim() : '';
        if (fragment) {
          const loaded = await this.loadSectionDocument(section);
          if (op.isAborted()) {
            loaded?.unloadAfterFailure();
            return 'aborted';
          }
          if (loaded?.document.getElementById(fragment)) {
            target = `${section.href}#${fragment}`;
          } else {
            loaded?.unloadAfterFailure();
          }
        }
        try {
          await this.awaitRenditionDisplay(target, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
    );
  }

  async displayHref(href: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.displayHrefStatus(href, signal)) === 'displayed';
  }

  async displayCfiStatus(
    cfi: string,
    fallbackHref?: string,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const resolvedOrPromise = this.resolveValidCfi(cfi, fallbackHref, op.isAborted);
        const resolvedCfi =
          typeof resolvedOrPromise === 'string' || resolvedOrPromise === null
            ? resolvedOrPromise
            : await resolvedOrPromise;
        if (op.isAborted()) return 'aborted';
        if (!resolvedCfi || !this.rendition) return 'missing';
        try {
          await this.awaitRenditionDisplay(resolvedCfi, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
    );
  }

  async displayCfi(cfi: string, fallbackHref?: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.displayCfiStatus(cfi, fallbackHref, signal)) === 'displayed';
  }

  async displayPercentageLocationStatus(
    percentage: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition || !Number.isFinite(percentage) || percentage < 0) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const { sections } = this.getSpine();
        if (!sections.length) return 'missing';
        const position = Math.max(0, Math.min(0.999, percentage));
        const section = sections[Math.floor(position * sections.length)];
        if (!section) return 'missing';
        try {
          await this.awaitRenditionDisplay(section.href, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
    );
  }

  async displayPercentageLocation(percentage: number, signal?: AbortSignal): Promise<boolean> {
    return (await this.displayPercentageLocationStatus(percentage, signal)) === 'displayed';
  }

  displayServerLocationStatus(
    xpath: string,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    return this.runAbortableDisplay(
      false,
      signal,
      (op) => this.displayXPath(xpath, op.generation, op.signal),
      () => 'aborted',
    );
  }

  async displayServerLocation(xpath: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.displayServerLocationStatus(xpath, signal)) === 'displayed';
  }

  displayServerPercentageStatus(
    percentage: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    return this.runAbortableDisplay(
      false,
      signal,
      (op) => this.displayPercentage(percentage, op.generation, op.signal),
      () => 'aborted',
    );
  }

  async displayServerPercentage(percentage: number, signal?: AbortSignal): Promise<boolean> {
    return (await this.displayServerPercentageStatus(percentage, signal)) === 'displayed';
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
    const hasHighlights =
      this.storedHighlights.length > 0 ||
      [...this.activeViews.values()].some((state) => state.overlay !== null);
    const highlightsNeedUpdate =
      previous !== null &&
      hasHighlights &&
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
      this.syncThemeCss(nextCss, value.publisherStyles, layoutChanged);
    }
    this.syncHighlightUnderlayStacking();

    if (!layoutChanged) {
      if (highlightsNeedUpdate) {
        this.syncActiveHighlights(false);
      }
      return;
    }
    this.syncVisibleColumnLinks();
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi || this.userNavigationPending) {
      this.expandActiveViews(rendition);
      this.syncActiveHighlights(true);
      this.syncVisibleColumnLinks();
      if (cfi && this.userNavigationPending) {
        this.reflowPending = true;
      }
      return;
    }
    const views = (rendition as unknown as ExpandableRendition).views?.();
    if (!views || typeof views.forEach !== 'function') {
      this.syncActiveHighlights(true);
    } else if (highlightsNeedUpdate) {
      this.syncActiveHighlights(false);
    }
    this.preserveCfi(cfi, this.locationGeneration);
    this.syncVisibleColumnLinks();
  }

  destroy(): void {
    this.destroying = true;
    this.destroyed = true;
    this.resolveDestroyed?.();
    (
      this.rendition as unknown as { starting?: { resolve?: () => void } } | null
    )?.starting?.resolve?.();
    this.abortInFlightDisplay();
    this.illustrationGeneration += 1;
    this.pointerGesture = null;
    this.lastContentScrollAt = 0;
    this.onIllustration = null;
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
    try {
      this.rendition?.destroy();
    } catch {
      const partialRendition = this.rendition as { book?: unknown } | null;
      if (partialRendition) partialRendition.book = undefined;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.pendingViewportResize = null;
    this.viewportTarget = null;
    this.renditionStarted = false;
    this.lockedScrollLeft = 0;
    this.displayOperationCount = 0;
    this.internalDisplayDepth = 0;
    this.executingRenditionDisplay = null;
    this.reportingLocationOwner = null;
    this.pendingInternalDisplayCancels.clear();
    this.pendingPageTurnCancels.clear();
    this.pendingAbortRestoreCfi = null;
    this.inFlightDisplayCount = 0;
    this.standaloneAbortGeneration = null;
    this.activeDisplayGeneration = 0;
    this.activePageTurnGeneration = 0;
    this.activeDisplayTarget = null;
    this.activeDisplaySectionHref = null;
    this.suppressAbortedReportLocation = false;
    this.abortedDisplayGuards.clear();
    this.resizeRevision = 0;
    this.activeInitialDisplay = false;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.unloadedHookRegistered = false;
    this.rendition = null;
    this.destroying = false;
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
    this.onHighlightResolution = null;
    this.current = null;
    this.userNavigationPending = false;
    this.userNavigationDispatched = false;
    this.userNavigationStartCfi = null;
    this.userNavigationOrigin = 'navigation';
    this.pendingLinkReturnTarget = null;
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.storedHighlights = [];
    this.reportedMissingHighlightIds.clear();
    this.reflowPending = false;
    const book = this.book as unknown as EpubBookLike;
    for (const section of [
      ...(this.spine?.sections ?? []),
      ...(Array.isArray(book.spine?.spineItems) ? book.spine.spineItems : []),
    ]) {
      clearSpineSectionState(section);
    }
    this.spine = null;
    this.stylesheetCache.clear();
    // EPUB.js 0.3 revokes its archive cache's keys, which are file paths.
    const replacementList = Array.isArray(book.resources?.replacementUrls)
      ? (book.resources.replacementUrls as Array<string | undefined>)
      : [];
    const urls = new Set([
      ...Object.values(book.archive?.urlCache ?? {}),
      ...replacementList,
      ...this.createdBlobUrls,
    ]);
    this.createdBlobUrls.clear();
    for (const url of urls) {
      if (typeof url === 'string' && url.startsWith('blob:')) URL.revokeObjectURL(url);
    }
    if (!this.bookDestroyed) {
      this.bookDestroyed = true;
      const destroyedBook = this.book as unknown as {
        loaded?: unknown;
        loading?: unknown;
        opening?: unknown;
        openContainer?: () => Promise<string>;
        openPackaging?: () => Promise<void>;
        unpack?: () => void;
        replacements?: () => Promise<unknown[]>;
      };
      destroyedBook.openContainer = async () => '';
      destroyedBook.openPackaging = async () => {};
      destroyedBook.unpack = () => {};
      destroyedBook.replacements = async () => [];
      try {
        this.book.destroy();
      } catch {
        // Malformed epub.js books with missing spine hooks can throw inside Spine.destroy().
      }
      const noopDeferred = {
        resolve: () => {},
        reject: () => {},
        promise: Promise.resolve(),
      };
      const bookStageKeys = [
        'manifest',
        'spine',
        'metadata',
        'cover',
        'navigation',
        'pageList',
        'resources',
        'displayOptions',
      ] as const;
      destroyedBook.loaded ??= Object.fromEntries(
        bookStageKeys.map((stage) => [stage, Promise.resolve()]),
      );
      destroyedBook.loading ??= Object.fromEntries(
        bookStageKeys.map((stage) => [stage, noopDeferred]),
      );
      destroyedBook.opening = noopDeferred;
    }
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
    section?: { index?: number; href?: string },
  ): ActiveHighlightViewState {
    const sectionIndex = this.resolveViewSectionIndex(view, section);
    const sectionHref = section?.href ?? view.section?.href ?? '';
    const contents = (view.contents as unknown as Contents | undefined) ?? null;
    if (contents) {
      this.unloadedContents.delete(contents);
      const frame = contents.window?.frameElement as Node | null | undefined;
      if (frame) this.contentsFrames.set(contents, frame);
    }
    const existing = this.activeViews.get(view);
    if (existing) {
      if (sectionIndex !== null) existing.sectionIndex = sectionIndex;
      if (sectionHref) existing.sectionHref = sectionHref;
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
      sectionHref,
      candidateSignature: '',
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
    section: { index?: number; href?: string } | undefined,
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
    if (!view.element || !view.contents) {
      state.overlay?.remove();
      state.overlay = null;
      state.candidateSignature = '';
      return;
    }
    const candidates = this.getCandidateHighlightsForView(view, state);
    if (candidates.length === 0) {
      state.overlay?.remove();
      state.overlay = null;
      state.candidateSignature = '';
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
    const { resolvedCfis, repaired, newlyMissingIds } = this.resolveViewHighlightCfis(
      view,
      state,
      candidates,
    );
    this.renderViewHighlights(view, state, resolvedCfis);
    const appliedRepairs = repaired.filter((entry) => {
      const current = this.storedHighlights.find((item) => item.id === entry.id);
      return Boolean(
        current && this.recordRepairedHighlight(entry.id, current.cfi, entry.cfi, entry.href),
      );
    });
    state.candidateSignature = buildHighlightCandidateSignature(
      this.getCandidateHighlightsForView(view, state),
    );
    if ((appliedRepairs.length > 0 || newlyMissingIds.length > 0) && this.onHighlightResolution) {
      this.onHighlightResolution({ repaired: appliedRepairs, missingIds: newlyMissingIds });
    }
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
      const mutableContents = contents as Contents & { textWidth?: () => number };
      if (typeof mutableContents.textWidth === 'function') {
        mutableContents.textWidth = () =>
          measureClampedContentsTextWidth(
            contents as unknown as {
              document?: Document | null;
              content?: HTMLElement | null;
              window?: Window | null;
            },
          );
      }
      await this.harden(contents);
      if (!this.isContentsAlive(contents)) return;
      this.registerContentFocusAndLinks(contents);
      this.syncVisibleColumnLinks();
    } finally {
      readiness.resolve();
    }
  }

  private async harden(contents: Contents): Promise<void> {
    if (this.destroyed) return;
    if (!this.sanitizedDocuments.has(contents.document)) {
      await sanitizeEpubDocument(contents.document, this.stylesheetCache);
      if (this.destroyed) return;
      this.sanitizedDocuments.add(contents.document);
    }
    if (this.themeCss) {
      this.applyThemeCssToDocument(contents.document, this.themeCss);
    }
    const publisherStyles = this.appearance?.publisherStyles !== false;
    this.syncPublisherStyles(contents.document, publisherStyles);
    if (!publisherStyles) {
      (contents as unknown as { expand?: () => void }).expand?.();
    }
  }

  private readonly patchedArchives = new WeakSet<object>();
  private readonly patchedResources = new WeakSet<object>();

  private trackCreatedBlobUrl(url: unknown, onRevoked?: () => void): string | null {
    if (typeof url !== 'string' || !url.startsWith('blob:')) return null;
    if (this.destroyed) {
      URL.revokeObjectURL(url);
      this.createdBlobUrls.delete(url);
      this.stylesheetCache.delete(url);
      onRevoked?.();
      return null;
    }
    this.createdBlobUrls.add(url);
    return url;
  }

  private installArchiveUrlTracker(target: unknown): void {
    const archive = target as EpubArchiveLike | null;
    if (!archive || typeof archive !== 'object' || this.patchedArchives.has(archive)) return;
    this.patchedArchives.add(archive);
    const originalCreateUrl = archive.createUrl;
    if (typeof originalCreateUrl !== 'function') return;
    archive.createUrl = async (url: string, options?: { base64?: boolean | undefined }) => {
      if (this.destroyed) return '';
      const created = await originalCreateUrl.call(archive, url, options);
      if (typeof created === 'string' && created.startsWith('blob:')) {
        const tracked = this.trackCreatedBlobUrl(created, () => {
          if (archive.urlCache && archive.urlCache[url] === created) {
            delete archive.urlCache[url];
          }
        });
        if (!tracked) return '';
      }
      return created;
    };
  }

  private installResourceCssSanitizer(target: unknown): void {
    const resources = target as EpubResourcesLike | null;
    if (!resources || typeof resources !== 'object' || this.patchedResources.has(resources)) return;
    this.patchedResources.add(resources);

    if (resources.settings?.archive) {
      this.installArchiveUrlTracker(resources.settings.archive);
    }

    const baseOrigin = (): string | undefined =>
      typeof window !== 'undefined' && window.location?.href ? window.location.href : undefined;

    const revokeBlobUrl = (url: unknown, archiveCache?: Record<string, string>): void => {
      if (typeof url !== 'string' || !url.startsWith('blob:')) return;
      URL.revokeObjectURL(url);
      this.createdBlobUrls.delete(url);
      this.stylesheetCache.delete(url);
      if (archiveCache) {
        for (const [cacheKey, cachedUrl] of Object.entries(archiveCache)) {
          if (cachedUrl === url) delete archiveCache[cacheKey];
        }
      }
    };

    const purgeRawCssUrls = (archiveOverride?: unknown): void => {
      const archiveCache = (
        (archiveOverride as EpubArchiveLike | undefined) ?? resources.settings?.archive
      )?.urlCache;
      const cssSet = Array.isArray(resources.cssUrls)
        ? new Set(resources.cssUrls.filter((entry): entry is string => typeof entry === 'string'))
        : null;
      if (Array.isArray(resources.urls) && Array.isArray(resources.replacementUrls)) {
        const replacementList = resources.replacementUrls as Array<string | undefined>;
        resources.urls.forEach((href, index) => {
          const isCssEntry =
            typeof href === 'string' && (cssSet ? cssSet.has(href) : /\.css(?:[?#]|$)/i.test(href));
          if (isCssEntry || cssSet === null) {
            revokeBlobUrl(replacementList[index], archiveCache);
            replacementList[index] = '';
          }
        });
      } else if (Array.isArray(resources.replacementUrls)) {
        const replacementList = resources.replacementUrls as Array<string | undefined>;
        for (let i = 0; i < replacementList.length; i += 1) {
          revokeBlobUrl(replacementList[i], archiveCache);
          replacementList[i] = '';
        }
      }
      if (archiveCache) {
        for (const [cacheKey, cachedUrl] of Object.entries(archiveCache)) {
          if (/\.css(?:[?#]|$)/i.test(cacheKey)) {
            revokeBlobUrl(cachedUrl, archiveCache);
          }
        }
      }
    };

    const originalResourceCreateUrl = resources.createUrl;
    if (typeof originalResourceCreateUrl === 'function') {
      resources.createUrl = async (url: string) => {
        if (this.destroyed) return '';
        const isCssResource =
          typeof url === 'string' &&
          (/\.css(?:[?#]|$)/i.test(url) ||
            (Array.isArray(resources.cssUrls) &&
              typeof resources.settings?.resolver === 'function' &&
              resources.cssUrls.some(
                (href) => typeof href === 'string' && resources.settings?.resolver?.(href) === url,
              )));
        if (isCssResource) return '';
        const created = await originalResourceCreateUrl.call(resources, url);
        if (typeof created === 'string' && created.startsWith('blob:')) {
          const tracked = this.trackCreatedBlobUrl(created);
          if (!tracked) return '';
        }
        return created;
      };
    }

    const mintCssUrl = (sanitized: string): string | undefined => {
      if (this.destroyed) return undefined;
      if (resources.settings?.replacements === 'base64') {
        return `data:text/css;charset=utf-8,${encodeURIComponent(sanitized)}`;
      }
      const sanitizedUrl = URL.createObjectURL(new Blob([sanitized], { type: 'text/css' }));
      if (!this.trackCreatedBlobUrl(sanitizedUrl)) return undefined;
      void rememberCachedStylesheet(
        sanitizedUrl,
        () => Promise.resolve(sanitized),
        this.stylesheetCache,
      );
      return sanitizedUrl;
    };

    const buildManifestAssetLookup = (
      resolveHref: (path: string) => string,
    ):
      { lookup: (archivePathname: string) => string | undefined; cacheKey: string } | undefined => {
      if (!Array.isArray(resources.urls) || !Array.isArray(resources.replacementUrls)) {
        return undefined;
      }
      const cssSet = new Set(
        Array.isArray(resources.cssUrls)
          ? resources.cssUrls.filter((entry): entry is string => typeof entry === 'string')
          : [],
      );
      const map = new Map<string, string>();
      const replacementList = resources.replacementUrls as Array<string | undefined>;
      resources.urls.forEach((assetHref, index) => {
        if (typeof assetHref !== 'string' || cssSet.has(assetHref)) return;
        const replacement = replacementList[index];
        if (typeof replacement !== 'string' || !replacement) return;
        try {
          const resolved = resolveHref(assetHref);
          const normalized = resolveArchiveUrl(resolved, '/');
          if (normalized) map.set(normalized.pathname, replacement);
        } catch {
          // Ignore malformed manifest entries.
        }
      });
      const entries = [...map.entries()];
      return {
        lookup: (pathname: string) => map.get(pathname),
        cacheKey: JSON.stringify(entries),
      };
    };

    const loadSanitizedResourceCss = async (
      href: string,
      archiveOverride?: unknown,
      resolverOverride?: unknown,
    ): Promise<string | null> => {
      if (
        this.destroyed ||
        typeof href !== 'string' ||
        !href ||
        !isSafeEpubReference(href, 'stylesheet', baseOrigin())
      ) {
        return null;
      }
      const resolveHref =
        (typeof resolverOverride === 'function'
          ? (resolverOverride as (path: string) => string)
          : undefined) ?? resources.settings?.resolver;
      if (typeof resolveHref !== 'function') return null;

      let absolute: string;
      try {
        absolute = resolveHref(href);
      } catch {
        return null;
      }
      if (typeof absolute !== 'string' || !absolute) return null;

      const archiveSource =
        (archiveOverride as EpubArchiveLike | undefined) ?? resources.settings?.archive;
      if (archiveSource && typeof archiveSource.getText === 'function') {
        const archiveUrl = resolveArchiveUrl(absolute, '/');
        if (!archiveUrl) return null;
        try {
          const manifestAssets = buildManifestAssetLookup(resolveHref);
          return await loadArchivedStylesheet(
            archiveSource,
            archiveUrl.pathname,
            null,
            this.stylesheetCache,
            {
              baseURI: baseOrigin(),
              lookupAssetUrl: manifestAssets?.lookup,
              assetUrlCacheKey: manifestAssets?.cacheKey,
              isAborted: () => this.destroyed,
            },
          );
        } catch (error) {
          if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
            return null;
          }
          throw error;
        }
      }

      if (typeof resources.settings?.request !== 'function') return null;
      if (typeof resources.substitute !== 'function') return null;
      const substituteFn = resources.substitute.bind(resources);
      try {
        return await rememberCachedStylesheet(
          `resource:${absolute}`,
          async () => {
            if (this.destroyed) {
              throw createAbortedSpineSanitizeError();
            }
            const response = resources.settings?.request?.(absolute, 'text');
            if (!response) return null;
            const rawText = await response;
            if (this.destroyed) {
              throw createAbortedSpineSanitizeError();
            }
            if (typeof rawText !== 'string') return null;
            if (rawText.length > MAX_CSS_INPUT_LENGTH) {
              throw new CssComplexityLimitError();
            }
            const substituted = substituteFn(rawText, absolute);
            return sanitizePlainOrTokenizedCss(substituted, baseOrigin(), (reference) =>
              defaultCssResourceResolver(reference, baseOrigin()),
            );
          },
          this.stylesheetCache,
        );
      } catch (error) {
        if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
          return null;
        }
        throw error;
      }
    };

    resources.createCssFile = async (href: string, archive?: unknown, resolver?: unknown) => {
      const sanitized = await loadSanitizedResourceCss(href, archive, resolver);
      if (sanitized === null || this.destroyed) return undefined;
      return mintCssUrl(sanitized);
    };

    resources.replaceCss = async (archive?: unknown, resolver?: unknown) => {
      purgeRawCssUrls(archive);
      if (
        this.destroyed ||
        !Array.isArray(resources.cssUrls) ||
        !Array.isArray(resources.urls) ||
        !Array.isArray(resources.replacementUrls)
      ) {
        return [];
      }
      if (!resources.cssUrls.every((entry) => typeof entry === 'string')) {
        return [];
      }
      const urls = resources.urls;
      const replacementUrls = resources.replacementUrls as Array<string | undefined>;
      const cssUrls = resources.cssUrls as string[];

      const loaded = await Promise.all(
        cssUrls.map(async (href) => ({
          indexInUrls: urls.indexOf(href),
          sanitized: await loadSanitizedResourceCss(href, archive, resolver),
        })),
      );
      if (this.destroyed) return [];

      for (const { indexInUrls, sanitized } of loaded) {
        if (indexInUrls < 0) continue;
        if (sanitized === null) {
          replacementUrls[indexInUrls] = '';
          continue;
        }
        replacementUrls[indexInUrls] = mintCssUrl(sanitized) ?? '';
      }
      return replacementUrls;
    };
  }

  private syncPublisherStyles(document: Document, enabled: boolean): void {
    document.querySelectorAll<HTMLElement>('style, link').forEach((node) => {
      const isAuthorStyle =
        node.localName.toLowerCase() === 'style'
          ? !node.id.startsWith(EPUBJS_THEME_STYLE_PREFIX)
          : isStylesheetLink(node);
      if (!isAuthorStyle) return;
      (node as HTMLStyleElement | HTMLLinkElement).disabled = !enabled;
      if (!enabled) {
        if (!this.authorStyleMedia.has(node)) {
          this.authorStyleMedia.set(node, node.getAttribute('media'));
        }
        node.setAttribute('media', 'not all');
      } else if (this.authorStyleMedia.has(node)) {
        const previousMedia = this.authorStyleMedia.get(node) ?? null;
        if (previousMedia === null) node.removeAttribute('media');
        else node.setAttribute('media', previousMedia);
        this.authorStyleMedia.delete(node);
      }
    });

    document.body?.querySelectorAll<HTMLElement>('*').forEach((element) => {
      if (!enabled) {
        const inlineStyle = element.getAttribute('style');
        if (inlineStyle !== null) {
          this.authorInlineStyles.set(element, inlineStyle);
          element.removeAttribute('style');
        }
      } else if (!element.hasAttribute('style')) {
        const savedStyle = this.authorInlineStyles.get(element);
        if (savedStyle !== undefined) element.setAttribute('style', savedStyle);
      }
    });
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

  private shouldSkipUnownedAbortedDisplay(rendition: Rendition, target: unknown): boolean {
    if (this.abortedDisplayGuards.size === 0) return false;
    if (
      this.userNavigationOrigin === 'link' &&
      this.activePageTurnGeneration === this.locationGeneration
    ) {
      return false;
    }
    const normalizedTarget = typeof target === 'string' ? target : undefined;
    const currentStartCfi = this.current?.start.cfi ?? rendition.location?.start?.cfi ?? null;
    if (normalizedTarget !== undefined && normalizedTarget === currentStartCfi) {
      return false;
    }
    if (
      this.activeDisplayGeneration === this.locationGeneration &&
      this.activeDisplayTarget !== null &&
      this.activeDisplayTarget === (normalizedTarget ?? '')
    ) {
      return false;
    }
    for (const guard of this.abortedDisplayGuards) {
      if (!guard.settled && guard.target === normalizedTarget) {
        return true;
      }
    }
    return false;
  }

  private installViewExpansion(rendition: Rendition): void {
    const expandableRendition = rendition as unknown as ExpandableRendition;
    if (!this.patchedRenditions.has(rendition)) {
      this.patchedRenditions.add(rendition);
      if (typeof expandableRendition.reportLocation === 'function') {
        const reportLocation = expandableRendition.reportLocation.bind(rendition);
        expandableRendition.reportLocation = (...args: unknown[]) => {
          if (this.suppressAbortedReportLocation) {
            return Promise.resolve();
          }
          const ownerOp = this.reportingLocationOwner;
          if (ownerOp?.shouldSuppressReportLocation()) {
            return Promise.resolve();
          }
          const expectedGeneration = ownerOp ? ownerOp.generation : this.locationGeneration;
          if (!this.isCurrentLocationOperation(expectedGeneration)) {
            return Promise.resolve();
          }
          const queueList = this.getRenditionQueueList(rendition);
          const lengthBefore = queueList ? queueList.length : 0;
          const result = reportLocation(...args);
          if (queueList && queueList.length > lengthBefore) {
            const entry = queueList[queueList.length - 1];
            const originalTask = entry?.task;
            if (entry && typeof originalTask === 'function') {
              const canGuardRaf =
                originalTask.name === 'reportedLocation' &&
                typeof expandableRendition.manager?.currentLocation === 'function' &&
                typeof expandableRendition.located === 'function' &&
                typeof expandableRendition.emit === 'function';
              const isStaleReport = () =>
                this.destroying ||
                this.destroyed ||
                this.rendition !== rendition ||
                Boolean(ownerOp?.shouldSuppressReportLocation()) ||
                !this.isCurrentLocationOperation(expectedGeneration);
              entry.task = function reportedLocation(...taskArgs: unknown[]) {
                if (isStaleReport()) {
                  return undefined;
                }
                if (!canGuardRaf) {
                  return originalTask.apply(rendition, taskArgs);
                }
                const scheduleFrame =
                  typeof requestAnimationFrame === 'function'
                    ? requestAnimationFrame
                    : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0);
                scheduleFrame(() => {
                  if (isStaleReport()) {
                    return;
                  }
                  const applyLocated = (rawLocation: unknown) => {
                    if (!rawLocation || isStaleReport()) {
                      return;
                    }
                    const located = expandableRendition.located!(rawLocation);
                    if (!located || !located.start || !located.end) {
                      return;
                    }
                    (rendition as { location?: Location }).location = located;
                    expandableRendition.emit!('locationChanged', {
                      index: located.start.index,
                      href: located.start.href,
                      start: located.start.cfi,
                      end: located.end.cfi,
                      percentage: located.start.percentage,
                    });
                    expandableRendition.emit!('relocated', located);
                  };
                  const rawLocation = expandableRendition.manager!.currentLocation!();
                  if (
                    rawLocation &&
                    typeof (rawLocation as PromiseLike<unknown>).then === 'function'
                  ) {
                    void (rawLocation as PromiseLike<unknown>).then(applyLocated);
                  } else {
                    applyLocated(rawLocation);
                  }
                });
                return undefined;
              };
            }
          }
          return result;
        };
      }
      if (typeof expandableRendition._display === 'function') {
        const internalDisplay = expandableRendition._display.bind(rendition);
        expandableRendition._display = (target?: unknown, ...rest: unknown[]) => {
          const activeOp = this.executingRenditionDisplay;
          if (activeOp?.isAborted()) {
            return Promise.resolve();
          }
          if (
            !activeOp &&
            this.internalDisplayDepth === 0 &&
            this.shouldSkipUnownedAbortedDisplay(rendition, target)
          ) {
            return Promise.resolve();
          }
          return internalDisplay(target, ...rest);
        };
      }
      const renditionQueue = expandableRendition.q;
      if (
        renditionQueue &&
        typeof renditionQueue.enqueue === 'function' &&
        Array.isArray(renditionQueue._q)
      ) {
        const originalEnqueue = renditionQueue.enqueue.bind(renditionQueue);
        renditionQueue.enqueue = (...enqueueArgs: unknown[]) => {
          const queueList = this.getRenditionQueueList(rendition);
          const lengthBefore = queueList ? queueList.length : 0;
          const promise = originalEnqueue(...enqueueArgs);
          if (
            this.executingRenditionDisplay === null &&
            enqueueArgs[0] === expandableRendition._display &&
            queueList &&
            queueList.length > lengthBefore
          ) {
            const queuedEntry = queueList[queueList.length - 1] ?? null;
            const originalTask = queuedEntry?.task;
            if (queuedEntry && typeof originalTask === 'function') {
              const isLinkedNavigation =
                this.userNavigationOrigin === 'link' &&
                this.activePageTurnGeneration === this.locationGeneration;
              const generation = this.locationGeneration;
              const pendingAtEnqueue = this.userNavigationPending;
              const target = typeof enqueueArgs[1] === 'string' ? enqueueArgs[1] : undefined;
              const cancelSet = this.pendingInternalDisplayCancels;
              let cancelled = false;
              let taskStarted = false;
              const isStale = () =>
                cancelled ||
                this.destroying ||
                this.destroyed ||
                this.rendition !== rendition ||
                !this.isCurrentLocationOperation(generation) ||
                (!isLinkedNavigation && !pendingAtEnqueue && this.userNavigationPending) ||
                (!isLinkedNavigation && this.shouldSkipUnownedAbortedDisplay(rendition, target));
              const opState: ActiveRenditionDisplay = {
                target,
                generation,
                isAborted: isStale,
                shouldSuppressReportLocation: () => taskStarted && isStale(),
                managerPromises: [],
                pendingViews: new Set(),
              };
              const cancel = () => {
                if (cancelled) return;
                cancelled = true;
                cancelSet.delete(cancel);
                if (!taskStarted) {
                  const index = queueList.indexOf(queuedEntry);
                  if (index >= 0) {
                    queueList.splice(index, 1);
                    queuedEntry.deferred?.resolve?.(undefined);
                  }
                } else {
                  for (let i = queueList.length - 1; i >= 0; i -= 1) {
                    const item = queueList[i];
                    if (item?.task?.name === 'reportedLocation') {
                      queueList.splice(i, 1);
                      item.deferred?.resolve?.(undefined);
                    }
                  }
                }
                if (this.rendition === rendition) {
                  if (opState.pendingViews.size > 0) {
                    (rendition as unknown as ExpandableRendition).manager?.clear?.();
                    if (isLinkedNavigation && this.current?.start.cfi) {
                      this.pendingAbortRestoreCfi = this.current.start.cfi;
                    }
                  }
                  for (const abortView of [...opState.pendingViews]) {
                    abortView();
                  }
                }
              };
              cancelSet.add(cancel);
              queuedEntry.task = (...taskArgs: unknown[]) => {
                if (opState.isAborted()) {
                  cancelSet.delete(cancel);
                  return undefined;
                }
                taskStarted = true;
                if (!isLinkedNavigation) {
                  this.expandActiveViews(rendition);
                  this.internalDisplayDepth += 1;
                }
                const priorExecuting = this.executingRenditionDisplay;
                this.executingRenditionDisplay = opState;
                try {
                  return originalTask.apply(rendition, taskArgs);
                } finally {
                  if (!isLinkedNavigation) {
                    this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
                  }
                  this.executingRenditionDisplay = priorExecuting;
                }
              };
              void Promise.resolve(promise).finally(() => {
                cancelSet.delete(cancel);
              });
              if (!isLinkedNavigation && opState.isAborted()) {
                cancel();
              }
            }
          }
          return promise;
        };
      }
    }
    const manager = expandableRendition.manager;
    if (!manager || this.expandedManagers.has(manager)) return;
    this.expandedManagers.add(manager);
    if (typeof manager.display === 'function') {
      const managerDisplay = manager.display.bind(manager);
      manager.display = (...args: unknown[]) => {
        const activeOp = this.executingRenditionDisplay;
        if (activeOp?.isAborted()) {
          return Promise.reject(createAbortedViewDisplayError());
        }
        const rawResult = managerDisplay(...args);
        if (
          activeOp &&
          rawResult &&
          typeof (rawResult as PromiseLike<unknown>).then === 'function'
        ) {
          const tracked = rawResult as Promise<unknown>;
          activeOp.managerPromises.push(tracked);
          tracked.then(
            () => {
              if (activeOp.shouldSuppressReportLocation()) {
                this.suppressAbortedReportLocation = true;
                queueMicrotask(() => {
                  this.suppressAbortedReportLocation = false;
                });
                return;
              }
              this.reportingLocationOwner = activeOp;
              queueMicrotask(() => {
                if (this.reportingLocationOwner === activeOp) {
                  this.reportingLocationOwner = null;
                }
              });
            },
            () => {},
          );
          return tracked;
        }
        return rawResult;
      };
    }
    if (typeof manager.clear === 'function') {
      const clear = manager.clear.bind(manager);
      manager.clear = (...args: unknown[]) => {
        this.illustrationGeneration += 1;
        for (const abort of [...this.pendingViewWaits]) {
          abort();
        }
        return clear(...args);
      };
    }
    if (typeof manager.createView !== 'function') return;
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
    const ownerOp = this.executingRenditionDisplay;
    let destroyed = false;
    let displayInFlight = false;
    let callerAwaitsDisplay = false;
    let activeDisplaying: ExpandableRendition['displaying'] = undefined;
    let rejectDestroyed: (reason?: unknown) => void = () => {};
    const destroyedPromise = new Promise<never>((_resolve, reject) => {
      rejectDestroyed = reject;
    });
    destroyedPromise.catch(() => {});

    const isViewAborted = () => destroyed || Boolean(ownerOp?.isAborted()) || !this.rendition;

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

    if (typeof view.hide === 'function') {
      const hide = view.hide.bind(view);
      view.hide = (...args: unknown[]) => {
        if (!view.iframe) {
          if (view.element?.style) {
            view.element.style.visibility = 'hidden';
          }
          view.stopExpanding = true;
          return undefined;
        }
        return hide(...args);
      };
    }

    if (typeof view.destroy === 'function') {
      const destroy = view.destroy.bind(view);
      view.destroy = (...args: unknown[]) => {
        abortPendingDisplay();
        if (view.contents) this.cleanupContents(view.contents);
        return destroy(...args);
      };
    }

    if (typeof view.load === 'function') {
      const load = view.load.bind(view);
      view.load = (...args: unknown[]) => {
        if (isViewAborted()) {
          return Promise.reject(createAbortedViewDisplayError());
        }
        return load(...args);
      };
    }

    if (typeof view.render === 'function') {
      const render = view.render.bind(view);
      view.render = async (...args: unknown[]) => {
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        const rendered = await render(...args);
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        return rendered;
      };
    }

    if (typeof view.display === 'function') {
      const display = view.display.bind(view);
      view.display = async (...args: unknown[]) => {
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        callerAwaitsDisplay = this.displayOperationCount > 0;
        activeDisplaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
        displayInFlight = true;
        this.pendingViewWaits.add(abortPendingDisplay);
        ownerOp?.pendingViews.add(abortPendingDisplay);
        try {
          const rawDisplayed = display(...args);
          rawDisplayed?.catch?.(() => {});
          const displayed = await Promise.race([rawDisplayed, destroyedPromise]);
          if (isViewAborted() || !view.contents) {
            throw createAbortedViewDisplayError();
          }
          const readiness = this.getContentReadiness(view.contents);
          await Promise.race([readiness.promise, destroyedPromise]);
          if (isViewAborted() || !view.contents) {
            throw createAbortedViewDisplayError();
          }
          this.expandStyledView(view);
          return displayed;
        } finally {
          displayInFlight = false;
          activeDisplaying = undefined;
          this.pendingViewWaits.delete(abortPendingDisplay);
          ownerOp?.pendingViews.delete(abortPendingDisplay);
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
          'a[href], area[href], button, input, select, textarea, audio, video, [tabindex]',
        ) as HTMLElement | null) ?? (rawTarget as HTMLElement);
      if (focusTarget === doc.documentElement || focusTarget === doc.body) return;

      const metrics = this.getViewportMetrics(contents);
      const enclosingTable = focusTarget.closest?.('table') ?? null;
      if (
        !metrics ||
        this.isElementVisibleInViewport(focusTarget, contents, metrics) ||
        (enclosingTable !== null &&
          this.isElementVisibleInViewport(enclosingTable, contents, metrics))
      ) {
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

    const handlePointerDown = (event: PointerEvent) => {
      this.pointerGesture = { startX: event.clientX, startY: event.clientY, moved: false };
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (!this.pointerGesture || this.pointerGesture.moved) return;
      const distance = Math.hypot(
        event.clientX - this.pointerGesture.startX,
        event.clientY - this.pointerGesture.startY,
      );
      if (distance > POINTER_DRAG_THRESHOLD_PX) this.pointerGesture.moved = true;
    };
    const handleContentScroll = () => {
      this.lastContentScrollAt = Date.now();
      this.syncVisibleColumnLinks();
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
    doc.addEventListener('pointerdown', handlePointerDown, { passive: true });
    doc.addEventListener('pointermove', handlePointerMove, { passive: true });
    doc.addEventListener('scroll', handleContentScroll, { capture: true, passive: true });
    doc.addEventListener('selectionchange', handleSelectionGuard);
    doc.addEventListener('touchcancel', handleTouchCancel);

    this.addContentCleanup(contents, () => {
      doc.removeEventListener('click', handleCaptureClick, true);
      doc.removeEventListener('dragstart', handleDragStart);
      doc.removeEventListener('dragend', handleDragEnd);
      doc.removeEventListener('keydown', handleActivationKeyDown, true);
      doc.removeEventListener('focusin', handleFocusIn);
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('pointermove', handlePointerMove);
      doc.removeEventListener('scroll', handleContentScroll, true);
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

  private isScrollbarClick(event: MouseEvent, target: Element | null): boolean {
    const candidate = (target?.closest?.('table, pre') ?? target) as HTMLElement | null;
    if (!candidate || typeof candidate.getBoundingClientRect !== 'function') return false;
    const clientWidth = candidate.clientWidth || 0;
    const clientHeight = candidate.clientHeight || 0;
    if (clientWidth <= 0 && clientHeight <= 0) return false;
    const hasHorizontalScrollbar = clientWidth > 0 && candidate.scrollWidth > clientWidth;
    const hasVerticalScrollbar = clientHeight > 0 && candidate.scrollHeight > clientHeight;
    if (!hasHorizontalScrollbar && !hasVerticalScrollbar) return false;
    const rect = candidate.getBoundingClientRect();
    const offsetX = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;
    return (
      (hasVerticalScrollbar && offsetX >= clientWidth) ||
      (hasHorizontalScrollbar && offsetY >= clientHeight)
    );
  }

  private syncViewExpansion(view?: {
    displayed?: boolean;
    expand?: ((force?: boolean) => void) | undefined;
    width?: (() => unknown) | undefined;
  }): void {
    if (!view || view.displayed === false || typeof view.expand !== 'function') return;
    const before = typeof view.width === 'function' ? Number(view.width()) : undefined;
    this.displayOperationCount += 1;
    try {
      view.expand();
      const after = typeof view.width === 'function' ? Number(view.width()) : undefined;
      if (before !== undefined && after !== undefined && before !== after) {
        (
          this.rendition as (Rendition & { reportLocation?: () => void }) | null
        )?.reportLocation?.();
      }
    } finally {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
    }
  }

  private async handleIllustrationTap(
    element: Element,
    contents: Contents,
    opener: HTMLElement | null,
  ): Promise<void> {
    const generation = ++this.illustrationGeneration;
    const wasConnected = element.isConnected;
    let contentsUnloaded = false;
    const invalidateOnUnload = () => {
      contentsUnloaded = true;
      if (this.illustrationGeneration === generation) {
        this.illustrationGeneration += 1;
      }
    };
    this.addContentCleanup(contents, invalidateOnUnload);
    let illustration: ReaderIllustration | null;
    try {
      illustration = await this.extractIllustration(element, contents);
    } finally {
      const cleanups = this.contentCleanups.get(contents);
      if (cleanups) {
        const idx = cleanups.indexOf(invalidateOnUnload);
        if (idx >= 0) cleanups.splice(idx, 1);
        if (cleanups.length === 0) this.contentCleanups.delete(contents);
      }
    }
    if (!illustration) return;
    if (
      generation !== this.illustrationGeneration ||
      contentsUnloaded ||
      (wasConnected && !element.isConnected) ||
      !this.rendition ||
      !this.onIllustration
    ) {
      if (illustration.revokeOnClose && illustration.src.startsWith('blob:')) {
        URL.revokeObjectURL(illustration.src);
      }
      return;
    }
    this.onIllustration(illustration, opener);
  }

  private async extractIllustration(
    element: Element,
    contents: Contents,
  ): Promise<ReaderIllustration | null> {
    const doc = contents.document ?? element.ownerDocument;
    const win = contents.window ?? doc?.defaultView ?? null;
    if (!doc) return null;

    if (element.localName === 'img') {
      const img = element as HTMLImageElement;
      const rawSrc = img.getAttribute('src')?.trim() ?? '';
      const currentSrc = img.currentSrc?.trim() || '';
      const chosen = currentSrc || rawSrc;
      if (!chosen) return null;
      const safeData = SAFE_DATA_IMAGE.test(chosen);
      const safeLocal =
        !safeData &&
        isSafeEpubReference(rawSrc || chosen, 'resource') &&
        isLocalContentUrl(chosen, doc, win);
      if (!safeData && !safeLocal) return null;
      const resolvedSrc = safeData
        ? chosen
        : new URL(chosen, resolveDocumentBaseUri(doc, win)).href;
      const rect =
        typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : null;
      const attrWidth = parseSvgPixelAttribute(img.getAttribute('width'));
      const attrHeight = parseSvgPixelAttribute(img.getAttribute('height'));
      const naturalWidth = Math.max(
        1,
        Math.round(img.naturalWidth || attrWidth || rect?.width || 800),
      );
      const naturalHeight = Math.max(
        1,
        Math.round(img.naturalHeight || attrHeight || rect?.height || 600),
      );
      const { alt, caption } = extractIllustrationText(img);
      return {
        src: resolvedSrc,
        alt,
        caption,
        naturalWidth,
        naturalHeight,
        revokeOnClose: false,
      };
    }

    if (element.localName === 'svg') {
      let rootSvg = element;
      while (rootSvg.parentElement?.closest?.('svg')) {
        rootSvg = rootSvg.parentElement.closest('svg')!;
      }
      const { naturalWidth, naturalHeight } = measureSvgDimensions(rootSvg);
      const { alt, caption } = extractIllustrationText(rootSvg);

      const scratchDoc = new DOMParser().parseFromString(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body></body></html>',
        'application/xhtml+xml',
      );
      const clonedSvg = scratchDoc.importNode(rootSvg, true) as Element;
      clonedSvg.querySelectorAll('foreignObject').forEach((node) => node.remove());
      scratchDoc.body.appendChild(clonedSvg);
      await sanitizeEpubDocument(scratchDoc, this.stylesheetCache);
      await inlineLocalSvgImages(clonedSvg, doc, win);

      clonedSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      const hasXlinkHref =
        clonedSvg.hasAttribute('xlink:href') ||
        [...clonedSvg.querySelectorAll('*')].some((node) => node.hasAttribute('xlink:href'));
      if (!clonedSvg.hasAttribute('xmlns:xlink') && hasXlinkHref) {
        clonedSvg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
      }
      if (!clonedSvg.hasAttribute('viewBox')) {
        clonedSvg.setAttribute('viewBox', `0 0 ${naturalWidth} ${naturalHeight}`);
      }
      clonedSvg.setAttribute('width', String(naturalWidth));
      clonedSvg.setAttribute('height', String(naturalHeight));
      const styledSvg = clonedSvg as Element & { style?: CSSStyleDeclaration };
      styledSvg.style?.removeProperty('max-width');
      styledSvg.style?.removeProperty('max-height');

      const serialized = new XMLSerializer().serializeToString(clonedSvg);
      const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
      const src = URL.createObjectURL(blob);
      return {
        src,
        alt,
        caption,
        naturalWidth,
        naturalHeight,
        revokeOnClose: true,
      };
    }

    return null;
  }

  private cleanupContents(contents: Contents): void {
    this.unloadedContents.add(contents);
    this.contentReadiness.get(contents)?.resolve();
    this.contentReadiness.delete(contents);
    const cleanups = this.contentCleanups.get(contents);
    if (cleanups) {
      this.contentCleanups.delete(contents);
      for (const cleanup of [...cleanups]) cleanup();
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
      const completed = await this.navigate((op) =>
        this.awaitRenditionDisplay(cfi, op.signal, op.generation),
      );
      if (!completed) return;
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
    return this.displayOperationCount > 0 || this.userNavigationPending || Boolean(displaying);
  }

  private async runDisplayOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.assertSpineSanitizerReady();
    if (this.destroyed) {
      return undefined as T;
    }
    this.displayOperationCount += 1;
    const rendition = this.rendition;
    let onDisplayError: ((error: unknown) => void) | null = null;
    const displayErrorPromise = new Promise<never>((_, reject) => {
      onDisplayError = (error: unknown) => {
        if (isAbortedViewDisplayError(error)) {
          return;
        }
        if (
          this.destroyed &&
          this.spineSanitizerError === null &&
          isAbortedSpineSanitizeError(error)
        ) {
          return;
        }
        reject(normalizeError(error, 'EPUB chapter display failed.'));
      };
    });
    displayErrorPromise.catch(() => {});
    if (rendition?.on && onDisplayError) {
      rendition.on('displayerror', onDisplayError);
    }
    try {
      const result = await Promise.race([
        operation(),
        displayErrorPromise,
        this.spineSanitizerFailedPromise,
        this.destroyedPromise.then(() => undefined as T),
      ]);
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return result;
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (this.destroyed && isAbortedSpineSanitizeError(error)) {
        return undefined as T;
      }
      throw error;
    } finally {
      if (rendition?.off && onDisplayError) {
        rendition.off('displayerror', onDisplayError);
      }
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

  private isRenditionManagerReady(): boolean {
    const rendition = this.rendition as
      | (Rendition & {
          manager?: {
            stage?: unknown;
            rendered?: boolean;
            isRendered?: () => boolean;
          };
        })
      | null;
    if (!rendition || this.destroyed || this.destroying || !this.renditionStarted) return false;
    if (!('manager' in rendition)) return true;
    const manager = rendition.manager;
    if (!manager || typeof manager !== 'object') return false;
    if ('stage' in manager && !manager.stage) return false;
    if (typeof manager.isRendered === 'function') return manager.isRendered();
    return manager.rendered !== false;
  }

  private readCurrentRenditionLocation(): Location | null {
    const rendition = this.rendition as
      | (Rendition & {
          currentLocation?: () => unknown;
        })
      | null;
    if (
      !rendition ||
      typeof rendition.currentLocation !== 'function' ||
      !this.isRenditionManagerReady()
    ) {
      return null;
    }
    try {
      const candidate = rendition.currentLocation();
      if (!candidate || typeof candidate !== 'object' || 'then' in candidate) {
        return null;
      }
      const located = candidate as Partial<Location>;
      if (
        !located.start?.cfi ||
        typeof located.start.href !== 'string' ||
        !located.start.displayed
      ) {
        return null;
      }
      return located as Location;
    } catch {
      return null;
    }
  }

  private finishInitialOpen(generation: number): void {
    if (this.destroyed || this.destroying || !this.isCurrentLocationOperation(generation)) return;
    const initial = this.readCurrentRenditionLocation();
    if (initial) {
      if (this.rendition && 'manager' in this.rendition && !this.rendition.location?.start?.cfi) {
        (this.rendition as { location?: Location }).location = initial;
      }
      if (this.current === null) {
        this.current = initial;
        const container = this.bindEpubContainer();
        if (container) this.lockedScrollLeft = container.scrollLeft;
        this.syncVisibleColumnLinks();
        this.reportLocation(initial, 'restore');
      }
    }
    this.flushPendingViewportResize();
  }

  private flushPendingViewportResize(): void {
    const pending = this.pendingViewportResize;
    if (!pending || !this.isRenditionManagerReady()) return;
    this.pendingViewportResize = null;
    this.performViewportResize(pending.width, pending.height);
  }

  private syncViewportSize(target: HTMLElement): void {
    if (
      !this.rendition ||
      !this.isRenditionManagerReady() ||
      (!('manager' in this.rendition) && 'q' in this.rendition)
    ) {
      return;
    }
    const rect = target.getBoundingClientRect();
    const width = Math.floor(rect.width);
    const height = Math.floor(rect.height);
    if (!width || !height) return;
    const stageSize = (
      this.rendition as { manager?: { _stageSize?: { width?: number; height?: number } } }
    ).manager?._stageSize;
    if (stageSize && stageSize.width === width && stageSize.height === height) {
      this.viewportSize = { width, height };
      return;
    }
    if (this.viewportSize?.width === width && this.viewportSize.height === height && !stageSize) {
      return;
    }
    this.performViewportResize(width, height, true);
  }

  private performViewportResize(width: number, height: number, force = false): void {
    const rendition = this.rendition;
    if (!rendition || !width || !height) return;
    if (!this.isRenditionManagerReady()) {
      this.pendingViewportResize = { width, height };
      return;
    }
    this.pendingViewportResize = null;
    if (!force && this.viewportSize?.width === width && this.viewportSize.height === height) return;
    const managerWithStageSize = (
      rendition as { manager?: { _stageSize?: { width?: number; height?: number } } }
    ).manager;
    const previousStageSize = managerWithStageSize?._stageSize
      ? { ...managerWithStageSize._stageSize }
      : undefined;
    this.viewportSize = { width, height };
    this.resizeRevision += 1;
    if (this.inFlightDisplayCount > 0) {
      this.abortInFlightDisplay();
      if (this.current && (rendition.location?.start?.cfi ?? null) !== this.current.start.cfi) {
        (rendition as { location?: Location }).location = this.current;
      }
      if (
        managerWithStageSize &&
        previousStageSize &&
        (previousStageSize.width !== width || previousStageSize.height !== height) &&
        managerWithStageSize._stageSize?.width === width &&
        managerWithStageSize._stageSize?.height === height
      ) {
        managerWithStageSize._stageSize = previousStageSize;
      }
    } else if (
      !this.activeInitialDisplay &&
      'manager' in rendition &&
      !rendition.location?.start?.cfi
    ) {
      const fallbackLocation = this.current ?? this.readCurrentRenditionLocation();
      if (fallbackLocation) {
        (rendition as { location?: Location }).location = fallbackLocation;
      }
    }
    this.displayOperationCount += 1;
    try {
      rendition.resize(width, height);
    } finally {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      this.syncVisibleColumnLinks();
    }
  }

  private observeViewport(target: HTMLElement): void {
    const initial = target.getBoundingClientRect();
    this.viewportSize = { width: Math.floor(initial.width), height: Math.floor(initial.height) };
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !this.rendition) return;
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (!width || !height) return;
      this.performViewportResize(width, height);
    });
    this.resizeObserver.observe(target);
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

  private abortInFlightDisplay(): void {
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.userNavigationPending = false;
    this.userNavigationDispatched = false;
    this.userNavigationStartCfi = null;
    this.userNavigationOrigin = 'navigation';
    this.pendingLinkReturnTarget = null;
    this.cancelPendingInternalDisplays();
    this.cancelPendingPageTurns();
    previousAbort?.abort();
  }

  private async runAbortableDisplay<T>(
    userNavigation: boolean,
    externalSignal: AbortSignal | undefined,
    work: (context: ActiveDisplayContext) => Promise<T>,
    onAborted: () => T,
  ): Promise<T> {
    if (externalSignal?.aborted || !this.rendition) return onAborted();
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const generation = this.beginLocationOperation(userNavigation);
    this.cancelPendingPageTurns();
    previousAbort?.abort();
    const controller = new AbortController();
    this.activeDisplayAbort = controller;
    const forwardAbort = () => {
      if (this.isCurrentLocationOperation(generation)) {
        this.locationGeneration += 1;
        this.standaloneAbortGeneration = this.locationGeneration;
        this.userNavigationPending = false;
        this.userNavigationDispatched = false;
        this.userNavigationStartCfi = null;
        this.userNavigationOrigin = 'navigation';
        this.pendingLinkReturnTarget = null;
        this.cancelPendingInternalDisplays();
        this.cancelPendingPageTurns();
      }
      controller.abort();
    };
    externalSignal?.addEventListener('abort', forwardAbort, { once: true });
    const isAborted = () =>
      controller.signal.aborted ||
      Boolean(externalSignal?.aborted) ||
      !this.isCurrentLocationOperation(generation);
    this.inFlightDisplayCount += 1;
    try {
      const result = await work({ generation, signal: controller.signal, isAborted });
      if (isAborted()) return onAborted();
      const resolvedMissing =
        result === 'missing' ||
        (typeof result === 'object' &&
          result !== null &&
          'status' in result &&
          (result as { status?: unknown }).status === 'missing');
      if (resolvedMissing && this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationDispatched = false;
        this.userNavigationStartCfi = null;
        this.userNavigationOrigin = 'navigation';
        this.pendingLinkReturnTarget = null;
        const restoreCfi = this.pendingAbortRestoreCfi;
        if (restoreCfi && !this.destroying && !this.destroyed && this.rendition) {
          const hasViewsFn =
            typeof (this.rendition as unknown as ExpandableRendition).views === 'function';
          const viewsEmpty = hasViewsFn && this.getRenderedViews().length === 0;
          const managerCfi = viewsEmpty ? null : this.getManagerStartCfi();
          if (viewsEmpty || (managerCfi !== null && managerCfi !== restoreCfi)) {
            this.preserveCfi(restoreCfi, generation, true);
          }
        }
      } else if (
        userNavigation &&
        this.isCurrentLocationOperation(generation) &&
        this.userNavigationPending &&
        typeof (this.rendition as unknown as ExpandableRendition | null)?.reportLocation !==
          'function'
      ) {
        this.userNavigationDispatched = true;
        const immediateLocation = this.readCurrentRenditionLocation();
        if (immediateLocation && immediateLocation.start.cfi !== this.userNavigationStartCfi) {
          this.relocated?.(immediateLocation);
        }
      }
      return result;
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (isAborted() || isAbortedViewDisplayError(error)) {
        if (this.isCurrentLocationOperation(generation)) {
          this.userNavigationPending = false;
          this.userNavigationDispatched = false;
          this.userNavigationStartCfi = null;
        }
        return onAborted();
      }
      if (userNavigation && this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationDispatched = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      this.inFlightDisplayCount = Math.max(0, this.inFlightDisplayCount - 1);
      if (this.activeDisplayAbort === controller) {
        this.activeDisplayAbort = null;
      }
      if (this.inFlightDisplayCount === 0) {
        this.flushPendingViewportResize();
      }
    }
  }

  private getRenditionQueueList(rendition: Rendition): QueuedRenditionTask[] | null {
    const queue = (rendition as unknown as ExpandableRendition).q?._q;
    return Array.isArray(queue) ? queue : null;
  }

  private resolveTargetSectionHref(target: string | undefined): string | null {
    if (!target) return null;
    if (target.startsWith('epubcfi(')) {
      const CfiClass = getEpubCfiConstructor(this.rendition);
      const parsed = CfiClass ? parseRuntimeCfi(target, CfiClass) : null;
      if (parsed) {
        return this.resolveSpineSectionForCfi(parsed)?.href ?? null;
      }
      const spineMatch = target.match(/^epubcfi\(\/6\/(\d+)!/);
      if (spineMatch?.[1]) {
        const spineIndex = Math.floor(Number(spineMatch[1]) / 2) - 1;
        return this.getSpine().sections[spineIndex]?.href ?? null;
      }
      return null;
    }
    return this.findSpineSectionByHref(target)?.href ?? (normalizeSpineHref(target) || null);
  }

  private getManagerLocationStart(): Location['start'] | null {
    const internal = this.rendition as unknown as {
      manager?: { currentLocation?: () => unknown };
      located?: (location: unknown) => Location | undefined;
    } | null;
    if (
      typeof internal?.manager?.currentLocation !== 'function' ||
      typeof internal.located !== 'function'
    ) {
      return null;
    }
    try {
      const raw = internal.manager.currentLocation();
      if (!raw || typeof (raw as { then?: unknown }).then === 'function') return null;
      return internal.located(raw)?.start ?? null;
    } catch {
      return null;
    }
  }

  private getManagerStartCfi(): string | null {
    return this.getManagerLocationStart()?.cfi ?? null;
  }

  private isManagerShowingAbortedDisplay(baselineCfi: string): boolean {
    if (this.abortedDisplayGuards.size === 0) return false;
    const managerStart = this.getManagerLocationStart();
    if (!managerStart || managerStart.cfi === baselineCfi) return false;
    const managerHref = normalizeSpineHref(managerStart.href ?? '');
    const baselineHref = normalizeSpineHref(this.current?.start.href ?? '');
    for (const guard of this.abortedDisplayGuards) {
      if (
        (typeof guard.target === 'string' &&
          guard.target.length > 0 &&
          managerStart.cfi === guard.target) ||
        (guard.collapsedTargetCfi !== null && managerStart.cfi === guard.collapsedTargetCfi)
      ) {
        return true;
      }
      if (
        guard.targetSectionHref &&
        managerHref &&
        managerHref === normalizeSpineHref(guard.targetSectionHref) &&
        managerHref !== baselineHref
      ) {
        return true;
      }
    }
    return false;
  }

  private pageSpanContainsCfi(startCfi: string, endCfi: string, candidateCfi: string): boolean {
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (CfiClass) {
      try {
        const comparator = new CfiClass();
        return (
          comparator.compare(candidateCfi, startCfi) >= 0 &&
          comparator.compare(candidateCfi, endCfi) <= 0
        );
      } catch {
        return false;
      }
    }
    const afterStart = compareFallbackCfi(candidateCfi, startCfi);
    const beforeEnd = compareFallbackCfi(candidateCfi, endCfi);
    return afterStart !== null && beforeEnd !== null && afterStart >= 0 && beforeEnd <= 0;
  }

  private findMatchingAbortedDisplayGuard(location: Location): AbortedDisplayGuard | null {
    if (this.abortedDisplayGuards.size === 0) return null;
    const incomingCfi = location.start?.cfi ?? '';
    const incomingHref = normalizeSpineHref(location.start?.href ?? '');
    const currentCfi = this.current?.start.cfi ?? null;
    const currentHref = normalizeSpineHref(this.current?.start.href ?? '');
    const hasCurrentExpectedDisplay =
      this.activeDisplayTarget !== null && this.activeDisplayGeneration === this.locationGeneration;
    const activePageTurnOrLink = this.activePageTurnGeneration === this.locationGeneration;
    const expectedTarget = hasCurrentExpectedDisplay ? this.activeDisplayTarget : null;
    const expectedSectionHref = hasCurrentExpectedDisplay
      ? normalizeSpineHref(this.activeDisplaySectionHref ?? '')
      : '';

    for (const guard of this.abortedDisplayGuards) {
      const baselineCfi = currentCfi ?? guard.preDisplayCfi;
      const baselineHref =
        currentHref ||
        guard.preDisplayHref ||
        normalizeSpineHref(guard.preDisplayLocation?.start.href ?? '');
      if (baselineCfi && incomingCfi === baselineCfi) continue;

      if (
        guard.standaloneAbort &&
        this.isCurrentLocationOperation(guard.abortedAtGeneration) &&
        baselineCfi &&
        incomingCfi !== baselineCfi
      ) {
        return guard;
      }

      if (
        expectedTarget !== null &&
        (expectedTarget === (guard.target ?? '') ||
          (guard.collapsedTargetCfi !== null &&
            collapseCfiRangeToStart(expectedTarget) === guard.collapsedTargetCfi))
      ) {
        continue;
      }

      const matchesTargetCfi =
        (typeof guard.target === 'string' &&
          guard.target.length > 0 &&
          incomingCfi === guard.target) ||
        (guard.collapsedTargetCfi !== null && incomingCfi === guard.collapsedTargetCfi);
      if (matchesTargetCfi) {
        if (guard.settled && this.userNavigationPending && this.inFlightDisplayCount === 0) {
          continue;
        }
        return guard;
      }

      const baselineSpineIndex =
        this.current?.start.index ?? guard.preDisplayLocation?.start.index ?? null;
      const incomingSpineIndex = location.start?.index;
      const plausiblePageTurnTarget =
        activePageTurnOrLink &&
        (this.userNavigationOrigin === 'link' ||
          typeof baselineSpineIndex !== 'number' ||
          typeof incomingSpineIndex !== 'number' ||
          Math.abs(incomingSpineIndex - baselineSpineIndex) <= 1);

      if (
        !plausiblePageTurnTarget &&
        guard.targetSectionHref &&
        incomingHref &&
        incomingHref === normalizeSpineHref(guard.targetSectionHref) &&
        baselineHref &&
        incomingHref !== baselineHref &&
        expectedSectionHref !== incomingHref
      ) {
        if (guard.settled && this.userNavigationPending && this.inFlightDisplayCount === 0) {
          continue;
        }
        return guard;
      }

      if (
        !guard.settled &&
        !activePageTurnOrLink &&
        guard.targetSectionHref &&
        incomingHref &&
        incomingHref === normalizeSpineHref(guard.targetSectionHref) &&
        baselineCfi &&
        baselineHref &&
        incomingHref === baselineHref &&
        expectedSectionHref !== incomingHref &&
        (!location.end?.cfi ||
          !this.pageSpanContainsCfi(location.start.cfi, location.end.cfi, baselineCfi))
      ) {
        return guard;
      }
    }
    return null;
  }

  private reconcileLateAbortedDisplay(rendition: Rendition, guard: AbortedDisplayGuard): void {
    if (this.destroying || this.rendition !== rendition) return;
    if (this.inFlightDisplayCount > 0 || this.userNavigationPending) return;
    const restoreLocation = this.current ?? guard.preDisplayLocation;
    const restoreCfi = restoreLocation?.start.cfi ?? guard.preDisplayCfi;
    if (!restoreCfi) return;
    const renditionCfi = rendition.location?.start?.cfi ?? null;
    const managerCfi = this.getManagerStartCfi();
    const locationMutated = renditionCfi !== null && renditionCfi !== restoreCfi;
    const viewMutated =
      (managerCfi !== null && managerCfi !== restoreCfi) ||
      (typeof (rendition as unknown as ExpandableRendition).views === 'function' &&
        this.getRenderedViews().length === 0 &&
        guard.preDisplayCfi !== null);
    if (locationMutated && restoreLocation) {
      (rendition as { location?: Location }).location = restoreLocation;
    }
    if (
      (locationMutated || viewMutated) &&
      guard.restoredAtGeneration !== this.locationGeneration
    ) {
      guard.restoredAtGeneration = this.locationGeneration;
      this.preserveCfi(restoreCfi, this.locationGeneration, viewMutated);
    }
  }

  private scheduleAbortedGuardSettlement(guard: AbortedDisplayGuard): void {
    const finalize = () => {
      setTimeout(() => {
        guard.settled = true;
        if (this.abortedDisplayGuards.size > 8) {
          for (const item of [...this.abortedDisplayGuards]) {
            if (item.settled) {
              this.abortedDisplayGuards.delete(item);
              if (this.abortedDisplayGuards.size <= 8) break;
            }
          }
        }
      }, 0);
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => finalize());
    } else {
      finalize();
    }
  }

  private async awaitRenditionDisplay(
    target?: string,
    signal?: AbortSignal,
    generation = this.locationGeneration,
  ): Promise<void> {
    const rendition = this.rendition;
    if (!rendition) throw new Error('Reader is not open.');
    if (signal?.aborted || !this.isCurrentLocationOperation(generation)) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const preDisplayStart = this.getCurrentLocationStart();
    const preDisplayCfi = preDisplayStart?.cfi ?? null;
    const preDisplayHref = normalizeSpineHref(preDisplayStart?.href ?? '');
    const preDisplayLocation = this.current ?? rendition.location ?? null;
    const hadRenderedViewsBefore = this.getRenderedViews().length > 0;
    const collapsedTargetCfi =
      typeof target === 'string' && target.startsWith('epubcfi(')
        ? collapseCfiRangeToStart(target)
        : null;
    const targetSectionHref = this.resolveTargetSectionHref(target);

    for (const existing of [...this.abortedDisplayGuards]) {
      if (
        existing.target === target ||
        (collapsedTargetCfi !== null && existing.collapsedTargetCfi === collapsedTargetCfi)
      ) {
        this.abortedDisplayGuards.delete(existing);
      }
    }
    this.pendingAbortRestoreCfi = null;
    this.activeDisplayGeneration = generation;
    this.activeDisplayTarget = target ?? '';
    this.activeDisplaySectionHref = targetSectionHref;

    const canListenForError =
      typeof rendition.on === 'function' && typeof rendition.off === 'function';
    const hasManagerDisplay =
      typeof (rendition as unknown as ExpandableRendition).manager?.display === 'function';
    let onError: ((error: unknown) => void) | null = null;
    let onDisplayed: (() => void) | null = null;
    let guard: AbortedDisplayGuard | null = null;
    let queuedEntry: QueuedRenditionTask | null = null;
    let queueList: QueuedRenditionTask[] | null = null;
    let displayTaskStarted = false;

    const isAbortedNow = () =>
      Boolean(signal?.aborted) || !this.isCurrentLocationOperation(generation);

    const opState: ActiveRenditionDisplay = {
      target,
      generation,
      isAborted: () => guard !== null || isAbortedNow(),
      shouldSuppressReportLocation: () => displayTaskStarted && (guard !== null || isAbortedNow()),
      managerPromises: [],
      pendingViews: new Set(),
    };

    const cancelQueuedWork = (): boolean => {
      if (queueList && queuedEntry && !displayTaskStarted) {
        const index = queueList.indexOf(queuedEntry);
        if (index >= 0) {
          queueList.splice(index, 1);
          queuedEntry.deferred?.resolve?.(undefined);
          return true;
        }
      }
      if (queueList && displayTaskStarted) {
        for (let i = queueList.length - 1; i >= 0; i -= 1) {
          const item = queueList[i];
          if (item?.task?.name === 'reportedLocation') {
            queueList.splice(i, 1);
            item.deferred?.resolve?.(undefined);
          }
        }
      }
      return false;
    };

    const registerAbort = (): AbortedDisplayGuard => {
      if (guard) return guard;
      const standaloneAbort =
        !this.destroying && this.standaloneAbortGeneration === this.locationGeneration;
      const abortedAtGeneration = this.locationGeneration;
      const cancelledBeforeStart = cancelQueuedWork();
      guard = {
        target,
        collapsedTargetCfi,
        targetSectionHref,
        preDisplayCfi,
        preDisplayHref,
        preDisplayLocation,
        abortedAtGeneration,
        standaloneAbort,
        restoredAtGeneration: null,
        settled: cancelledBeforeStart,
      };
      if (!cancelledBeforeStart) {
        this.abortedDisplayGuards.add(guard);
      }
      if (this.rendition === rendition) {
        const shouldClearManager =
          (standaloneAbort && this.pendingViewWaits.size > 0) || opState.pendingViews.size > 0;
        if (shouldClearManager) {
          (rendition as unknown as ExpandableRendition).manager?.clear?.();
        }
        for (const abortView of [...opState.pendingViews]) {
          abortView();
        }
        if (
          !cancelledBeforeStart &&
          displayTaskStarted &&
          preDisplayCfi &&
          hadRenderedViewsBefore
        ) {
          const viewsEmpty = this.getRenderedViews().length === 0;
          const managerAfterAbort = viewsEmpty ? null : this.getManagerStartCfi();
          if (viewsEmpty || (managerAfterAbort !== null && managerAfterAbort !== preDisplayCfi)) {
            this.pendingAbortRestoreCfi = this.current?.start.cfi ?? preDisplayCfi;
          }
        }
        if (
          standaloneAbort &&
          !cancelledBeforeStart &&
          displayTaskStarted &&
          preDisplayCfi &&
          hadRenderedViewsBefore
        ) {
          queueMicrotask(() => {
            if (
              this.destroying ||
              !this.isCurrentLocationOperation(abortedAtGeneration) ||
              !guard ||
              guard.restoredAtGeneration === abortedAtGeneration
            ) {
              return;
            }
            if (preDisplayLocation) {
              (rendition as { location?: Location }).location = preDisplayLocation;
            }
            const viewsEmpty = this.getRenderedViews().length === 0;
            const managerStartCfi = viewsEmpty ? null : this.getManagerStartCfi();
            if (viewsEmpty || (managerStartCfi !== null && managerStartCfi !== preDisplayCfi)) {
              guard.restoredAtGeneration = abortedAtGeneration;
              this.preserveCfi(preDisplayCfi, abortedAtGeneration, true);
            }
          });
        }
      }
      return guard;
    };

    const onSignalAbort = () => {
      registerAbort();
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    if (canListenForError && !hasManagerDisplay) {
      onDisplayed = () => {
        if (!opState.shouldSuppressReportLocation()) return;
        this.suppressAbortedReportLocation = true;
        queueMicrotask(() => {
          this.suppressAbortedReportLocation = false;
        });
      };
      rendition.on('displayed', onDisplayed);
    }

    try {
      await this.runDisplayOperation(async () => {
        const invoke = () => {
          queueList = this.getRenditionQueueList(rendition);
          if (
            !queueList &&
            this.isCurrentLocationOperation(generation) &&
            this.userNavigationPending
          ) {
            this.enqueueNavigationDispatchMarker(generation);
          }
          const lengthBefore = queueList ? queueList.length : 0;
          const previousExecuting = this.executingRenditionDisplay;
          this.executingRenditionDisplay = opState;
          let rawPromise: Promise<unknown>;
          try {
            rawPromise = target === undefined ? rendition.display() : rendition.display(target);
          } finally {
            this.executingRenditionDisplay = previousExecuting;
          }
          const markNavigationDispatched = () => {
            if (this.isCurrentLocationOperation(generation) && this.userNavigationPending) {
              this.userNavigationStartCfi =
                this.readCurrentRenditionLocation()?.start.cfi ??
                this.current?.start.cfi ??
                this.rendition?.location?.start.cfi ??
                this.userNavigationStartCfi;
              this.userNavigationDispatched = true;
            }
          };
          if (queueList && queueList.length > lengthBefore) {
            queuedEntry = queueList[queueList.length - 1] ?? null;
            const originalTask = queuedEntry?.task;
            if (queuedEntry && typeof originalTask === 'function') {
              queuedEntry.task = (...args: unknown[]) => {
                if (opState.isAborted()) {
                  return undefined;
                }
                displayTaskStarted = true;
                markNavigationDispatched();
                const priorExecuting = this.executingRenditionDisplay;
                this.executingRenditionDisplay = opState;
                try {
                  return originalTask.apply(rendition, args);
                } finally {
                  this.executingRenditionDisplay = priorExecuting;
                }
              };
            }
          } else {
            displayTaskStarted = true;
            if (queueList) {
              markNavigationDispatched();
            }
          }
          const waitForUnderlyingSettlement = async (): Promise<void> => {
            try {
              await Promise.resolve(rawPromise);
            } catch {
              // Handled by caller or abort guard below.
            }
            let seen = 0;
            while (seen < opState.managerPromises.length) {
              const batch = opState.managerPromises.slice(seen);
              seen = opState.managerPromises.length;
              await Promise.allSettled(batch);
            }
          };
          void waitForUnderlyingSettlement().then(() => {
            if (onDisplayed && canListenForError) {
              rendition.off('displayed', onDisplayed);
              onDisplayed = null;
            }
            const activeGuard = guard ?? (isAbortedNow() ? registerAbort() : null);
            if (!activeGuard || activeGuard.settled) return;
            this.reconcileLateAbortedDisplay(rendition, activeGuard);
            this.scheduleAbortedGuardSettlement(activeGuard);
          });
          return rawPromise;
        };
        if (!canListenForError) {
          await raceWithAbort(invoke, signal);
          return;
        }
        const errorPromise = new Promise<never>((_, reject) => {
          onError = (error: unknown) => {
            if (isAbortedViewDisplayError(error) && !opState.isAborted()) {
              return;
            }
            reject(error instanceof Error ? error : new Error('Failed to display EPUB section.'));
          };
          rendition.on('displayError', onError);
        });
        await raceWithAbort(async () => {
          const displayPromise = invoke();
          void Promise.resolve(displayPromise).catch(() => {});
          await Promise.race([displayPromise, errorPromise]);
        }, signal);
      });
      if (isAbortedNow()) registerAbort();
    } catch (error) {
      if (isAbortedNow()) registerAbort();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
      if (onError && canListenForError) rendition.off('displayError', onError);
      if (onDisplayed && canListenForError && !displayTaskStarted) {
        rendition.off('displayed', onDisplayed);
        onDisplayed = null;
      }
    }
  }

  private async displayAtGeneration(
    target: string | undefined,
    generation: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition || signal?.aborted) return 'aborted';
      const isInitialRestore =
        !this.current && !rendition.location?.start?.cfi && !this.userNavigationPending;
      if (isInitialRestore) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      this.activeInitialDisplay = isInitialRestore;
      try {
        await this.awaitRenditionDisplay(target, signal, generation);
        if (!this.isCurrentLocationOperation(generation) || signal?.aborted) {
          return 'aborted';
        }
        if (
          isInitialRestore &&
          this.resizeRevision !== resizeRevisionBefore &&
          !this.current &&
          !rendition.location?.start?.cfi &&
          typeof (rendition as unknown as ExpandableRendition).views === 'function' &&
          this.getRenderedViews().length === 0
        ) {
          continue;
        }
        return 'displayed';
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (!this.isCurrentLocationOperation(generation) || signal?.aborted) {
          return 'aborted';
        }
        if (isAbortedViewDisplayError(error)) {
          if (
            isInitialRestore &&
            this.resizeRevision !== resizeRevisionBefore &&
            !this.current &&
            !rendition.location?.start?.cfi
          ) {
            continue;
          }
          return 'aborted';
        }
        if (isInitialRestore && this.initialDisplayTarget === (target ?? '') && !this.current) {
          this.initialDisplayTarget = null;
        }
        throw error;
      } finally {
        if (isInitialRestore) {
          this.activeInitialDisplay = false;
        }
      }
    }
    return 'aborted';
  }

  private async displaySavedCfi(
    cfi: string,
    generation: number,
    fallbackHref?: string,
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition || !this.isCurrentLocationOperation(generation)) return 'aborted';
    const resolvedOrPromise = this.resolveValidCfi(
      cfi,
      fallbackHref,
      () => !this.isCurrentLocationOperation(generation),
    );
    const resolvedCfi =
      typeof resolvedOrPromise === 'string' || resolvedOrPromise === null
        ? resolvedOrPromise
        : await resolvedOrPromise;
    if (!this.isCurrentLocationOperation(generation)) return 'aborted';
    if (!resolvedCfi) return 'missing';
    try {
      return await this.displayAtGeneration(resolvedCfi, generation);
    } catch {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return this.isCurrentLocationOperation(generation) ? 'missing' : 'aborted';
    }
  }

  private async displayXPath(
    xpath: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation)) return 'aborted';
    const target = parseKavitaXPath(xpath);
    if (!target) return 'missing';
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return 'missing';
    try {
      const sectionStatus = await this.displayAtGeneration(section.href, generation, signal);
      if (sectionStatus !== 'displayed') return sectionStatus;
      if (target.contentXPath === '/html/body') return 'displayed';
      const contents = (rendition.getContents() as unknown as Contents[]).find(
        (item) => item.sectionIndex === target.spineIndex,
      );
      if (!contents) return 'missing';
      const node = resolveContentXPath(contents.document, target.contentXPath);
      if (!node) return 'missing';
      const cfi = this.cfiFromXPathNode(contents, node);
      if (!(contents.range(cfi) as Range | null)) return 'missing';
      return await this.displayAtGeneration(cfi, generation, signal);
    } catch {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      // A server XPath from a changed EPUB is not safe to guess around.
      return this.isCurrentLocationOperation(generation) && !signal?.aborted
        ? 'missing'
        : 'aborted';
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

  private async displayPercentage(
    percentage: number,
    generation: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
    if (!Number.isFinite(percentage)) return 'missing';
    const { sections } = this.getSpine();
    if (!sections.length) return 'missing';
    const position = Math.max(0, Math.min(0.999, percentage));
    const section = sections[Math.floor(position * sections.length)];
    if (!section) return 'missing';
    try {
      return await this.displayAtGeneration(section.href, generation, signal);
    } catch {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return this.isCurrentLocationOperation(generation) && !signal?.aborted
        ? 'missing'
        : 'aborted';
    }
  }

  private enqueueNavigationDispatchMarker(generation: number): void {
    const queue = (
      this.rendition as
        | (Rendition & {
            q?: { enqueue?: (task: () => void) => Promise<unknown> };
          })
        | null
    )?.q;
    if (typeof queue?.enqueue === 'function') {
      void queue
        .enqueue(() => {
          if (!this.isCurrentLocationOperation(generation) || !this.userNavigationPending) return;
          this.userNavigationStartCfi =
            this.readCurrentRenditionLocation()?.start.cfi ??
            this.current?.start.cfi ??
            this.rendition?.location?.start.cfi ??
            this.userNavigationStartCfi;
          this.userNavigationDispatched = true;
        })
        .catch(() => {});
      return;
    }
    this.userNavigationDispatched = true;
  }

  private async navigatePage(display: () => Promise<unknown>): Promise<void> {
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const generation = this.beginLocationOperation(true);
    this.activePageTurnGeneration = generation;
    previousAbort?.abort();
    this.cancelPendingInternalDisplays();
    const rendition = this.rendition;
    const hasViewsFunction =
      rendition !== null &&
      typeof (rendition as unknown as ExpandableRendition).views === 'function';
    const hadPendingAbortRestore = this.pendingAbortRestoreCfi !== null;
    const restoreBeforeTurn =
      this.pendingAbortRestoreCfi ??
      (this.userNavigationStartCfi && hasViewsFunction && this.getRenderedViews().length === 0
        ? this.userNavigationStartCfi
        : null);
    try {
      if (restoreBeforeTurn && rendition) {
        const viewsEmpty = hasViewsFunction && this.getRenderedViews().length === 0;
        const needsRestore =
          viewsEmpty ||
          (() => {
            const managerStart = this.getManagerLocationStart();
            return (
              (hadPendingAbortRestore &&
                managerStart !== null &&
                managerStart.cfi !== restoreBeforeTurn) ||
              this.isManagerShowingAbortedDisplay(restoreBeforeTurn)
            );
          })();
        if (needsRestore) {
          const restored = await this.enqueueGuardedInternalDisplay(restoreBeforeTurn, generation, {
            allowWhileUserNavigationPending: true,
            suppressReportLocation: true,
          });
          if (!restored || !this.isCurrentLocationOperation(generation)) {
            return;
          }
        }
        if (this.pendingAbortRestoreCfi === restoreBeforeTurn) {
          this.pendingAbortRestoreCfi = null;
        }
      }
      if (!this.isCurrentLocationOperation(generation) || !rendition) {
        return;
      }
      let turnCancelled = false;
      let turnTaskStarted = false;
      let queuedTurnEntry: QueuedRenditionTask | null = null;
      let turnQueueList: QueuedRenditionTask[] | null = null;
      const turnOpState: ActiveRenditionDisplay = {
        target: undefined,
        generation,
        isAborted: () =>
          turnCancelled || this.destroying || this.destroyed || this.rendition !== rendition,
        shouldSuppressReportLocation: () =>
          turnTaskStarted &&
          (turnCancelled ||
            this.destroying ||
            this.destroyed ||
            this.rendition !== rendition ||
            !this.isCurrentLocationOperation(generation)),
        managerPromises: [],
        pendingViews: new Set(),
      };
      const cancelTurn = () => {
        if (turnCancelled) return;
        turnCancelled = true;
        this.pendingPageTurnCancels.delete(cancelTurn);
        if (turnQueueList && queuedTurnEntry && !turnTaskStarted) {
          const index = turnQueueList.indexOf(queuedTurnEntry);
          if (index >= 0) {
            turnQueueList.splice(index, 1);
            queuedTurnEntry.deferred?.resolve?.(undefined);
          }
        }
        if (turnQueueList && turnTaskStarted) {
          for (let i = turnQueueList.length - 1; i >= 0; i -= 1) {
            const item = turnQueueList[i];
            if (item?.task?.name === 'reportedLocation') {
              turnQueueList.splice(i, 1);
              item.deferred?.resolve?.(undefined);
            }
          }
        }
        if (this.rendition === rendition) {
          if (turnOpState.pendingViews.size > 0) {
            (rendition as unknown as ExpandableRendition).manager?.clear?.();
          }
          for (const abortView of [...turnOpState.pendingViews]) {
            abortView();
          }
        }
      };
      const markTurnDispatched = () => {
        if (this.isCurrentLocationOperation(generation) && this.userNavigationPending) {
          this.userNavigationStartCfi =
            this.readCurrentRenditionLocation()?.start.cfi ??
            this.current?.start.cfi ??
            this.rendition?.location?.start.cfi ??
            this.userNavigationStartCfi;
          this.userNavigationDispatched = true;
        }
      };
      this.pendingPageTurnCancels.add(cancelTurn);
      try {
        await this.runDisplayOperation(async () => {
          turnQueueList = this.getRenditionQueueList(rendition);
          if (!turnQueueList) {
            this.enqueueNavigationDispatchMarker(generation);
          }
          const lengthBefore = turnQueueList ? turnQueueList.length : 0;
          const priorExecuting = this.executingRenditionDisplay;
          this.executingRenditionDisplay = turnOpState;
          let turnPromise: Promise<unknown>;
          try {
            turnPromise = display();
          } finally {
            this.executingRenditionDisplay = priorExecuting;
          }
          if (turnQueueList && turnQueueList.length > lengthBefore) {
            queuedTurnEntry = turnQueueList[turnQueueList.length - 1] ?? null;
            const originalTask = queuedTurnEntry?.task;
            if (queuedTurnEntry && typeof originalTask === 'function') {
              queuedTurnEntry.task = (...args: unknown[]) => {
                if (turnOpState.isAborted()) {
                  return undefined;
                }
                turnTaskStarted = true;
                markTurnDispatched();
                const attachOwnerForReport = () => {
                  this.reportingLocationOwner = turnOpState;
                  queueMicrotask(() => {
                    queueMicrotask(() => {
                      if (this.reportingLocationOwner === turnOpState) {
                        this.reportingLocationOwner = null;
                      }
                    });
                  });
                };
                const prevExec = this.executingRenditionDisplay;
                this.executingRenditionDisplay = turnOpState;
                try {
                  const taskResult = originalTask.apply(rendition, args);
                  if (
                    taskResult &&
                    typeof (taskResult as PromiseLike<unknown>).then === 'function'
                  ) {
                    return (taskResult as Promise<unknown>).finally(attachOwnerForReport);
                  }
                  attachOwnerForReport();
                  return taskResult;
                } finally {
                  this.executingRenditionDisplay = prevExec;
                }
              };
            }
          } else {
            turnTaskStarted = true;
            if (turnQueueList) {
              markTurnDispatched();
            }
          }
          await turnPromise;
        });
      } finally {
        this.pendingPageTurnCancels.delete(cancelTurn);
      }
      if (
        this.isCurrentLocationOperation(generation) &&
        this.userNavigationPending &&
        typeof (rendition as unknown as ExpandableRendition).reportLocation !== 'function'
      ) {
        this.userNavigationDispatched = true;
        const immediateLocation = this.readCurrentRenditionLocation();
        if (immediateLocation && immediateLocation.start.cfi !== this.userNavigationStartCfi) {
          this.relocated?.(immediateLocation);
        }
      }
    } catch (error) {
      if (isAbortedViewDisplayError(error) && !this.isCurrentLocationOperation(generation)) {
        return;
      }
      if (this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationDispatched = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
    } finally {
      this.flushPendingViewportResize();
    }
  }

  private navigate(
    display: (context: ActiveDisplayContext) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.rendition) return Promise.reject(new Error('Reader is not open.'));
    return this.runAbortableDisplay(
      true,
      signal,
      async (op) => {
        await display(op);
        return true;
      },
      () => false,
    );
  }

  private getCurrentLocationStart(): Location['start'] | null {
    const known = this.current?.start ?? this.rendition?.location?.start ?? null;
    if (
      known &&
      (!this.userNavigationPending ||
        this.inFlightDisplayCount > 0 ||
        this.pendingAbortRestoreCfi !== null)
    ) {
      return known;
    }
    const liveStart = this.getManagerLocationStart();
    return liveStart ?? known;
  }

  private beginLocationOperation(userNavigation: boolean): number {
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.cancelPendingInternalDisplays();
    this.illustrationGeneration += 1;
    const currentStart = userNavigation ? this.getCurrentLocationStart() : null;
    if (userNavigation) {
      this.initialDisplayTarget = null;
    }
    this.userNavigationPending = userNavigation;
    this.userNavigationDispatched = false;
    this.userNavigationOrigin = userNavigation ? 'navigation' : 'restore';
    this.pendingLinkReturnTarget = null;
    this.userNavigationStartCfi = userNavigation
      ? (currentStart?.cfi ?? this.readCurrentRenditionLocation()?.start.cfi ?? null)
      : null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    this.illustrationGeneration += 1;
    const start =
      this.getCurrentLocationStart() ?? this.readCurrentRenditionLocation()?.start ?? null;
    if (!start) return;
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.pendingAbortRestoreCfi = null;
    this.cancelPendingInternalDisplays();
    this.cancelPendingPageTurns();
    this.activePageTurnGeneration = this.locationGeneration;
    this.initialDisplayTarget = null;
    this.userNavigationPending = true;
    this.userNavigationDispatched = false;
    this.userNavigationStartCfi = start.cfi;
    this.userNavigationOrigin = 'link';
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: start.href };
    previousAbort?.abort();
    this.enqueueNavigationDispatchMarker(this.locationGeneration);
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private cancelPendingInternalDisplays(): void {
    if (this.pendingInternalDisplayCancels.size === 0) return;
    for (const cancel of [...this.pendingInternalDisplayCancels]) {
      cancel();
    }
    this.pendingInternalDisplayCancels.clear();
  }

  private cancelPendingPageTurns(): void {
    if (this.pendingPageTurnCancels.size === 0) return;
    for (const cancel of [...this.pendingPageTurnCancels]) {
      cancel();
    }
    this.pendingPageTurnCancels.clear();
  }

  private runInternalRenditionDisplay<T>(work: () => Promise<T>): Promise<T> {
    this.internalDisplayDepth += 1;
    return this.runDisplayOperation(work).finally(() => {
      this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
    });
  }

  private enqueueGuardedInternalDisplay(
    target: string | undefined,
    generation: number,
    options?: {
      allowWhileUserNavigationPending?: boolean;
      suppressReportLocation?: boolean;
    },
  ): Promise<boolean> {
    const rendition = this.rendition;
    const allowWhileNavigating = options?.allowWhileUserNavigationPending === true;
    const suppressReport = options?.suppressReportLocation === true;
    const isStale = () =>
      this.destroying ||
      this.rendition !== rendition ||
      !this.isCurrentLocationOperation(generation) ||
      (!allowWhileNavigating && this.userNavigationPending);

    if (!rendition || isStale()) {
      return Promise.resolve(false);
    }

    let cancelled = false;
    let taskStarted = false;
    let queuedEntry: QueuedRenditionTask | null = null;
    let queueList: QueuedRenditionTask[] | null = null;
    const hasManagerDisplay =
      typeof (rendition as unknown as ExpandableRendition).manager?.display === 'function';
    const canListen =
      !hasManagerDisplay &&
      typeof rendition.on === 'function' &&
      typeof rendition.off === 'function';
    let onDisplayed: (() => void) | null = null;

    const isAborted = () => cancelled || isStale();

    const opState: ActiveRenditionDisplay = {
      target,
      generation,
      isAborted,
      shouldSuppressReportLocation: () => taskStarted && (suppressReport || isAborted()),
      managerPromises: [],
      pendingViews: new Set(),
    };

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      this.pendingInternalDisplayCancels.delete(cancel);
      if (queueList && queuedEntry && !taskStarted) {
        const index = queueList.indexOf(queuedEntry);
        if (index >= 0) {
          queueList.splice(index, 1);
          queuedEntry.deferred?.resolve?.(undefined);
        }
      }
      if (queueList && taskStarted) {
        for (let i = queueList.length - 1; i >= 0; i -= 1) {
          const item = queueList[i];
          if (item?.task?.name === 'reportedLocation') {
            queueList.splice(i, 1);
            item.deferred?.resolve?.(undefined);
          }
        }
      }
      if (this.rendition === rendition) {
        if (opState.pendingViews.size > 0) {
          (rendition as unknown as ExpandableRendition).manager?.clear?.();
        }
        for (const abortView of [...opState.pendingViews]) {
          abortView();
        }
      }
    };

    this.pendingInternalDisplayCancels.add(cancel);

    if (canListen) {
      onDisplayed = () => {
        if (!opState.shouldSuppressReportLocation()) return;
        this.suppressAbortedReportLocation = true;
        queueMicrotask(() => {
          this.suppressAbortedReportLocation = false;
        });
      };
      rendition.on('displayed', onDisplayed);
    }

    return this.runInternalRenditionDisplay(async () => {
      queueList = this.getRenditionQueueList(rendition);
      const lengthBefore = queueList ? queueList.length : 0;
      const previousExecuting = this.executingRenditionDisplay;
      this.executingRenditionDisplay = opState;
      let rawPromise: Promise<unknown>;
      try {
        rawPromise = target === undefined ? rendition.display() : rendition.display(target);
      } finally {
        this.executingRenditionDisplay = previousExecuting;
      }

      if (queueList && queueList.length > lengthBefore) {
        queuedEntry = queueList[queueList.length - 1] ?? null;
        const originalTask = queuedEntry?.task;
        if (queuedEntry && typeof originalTask === 'function') {
          queuedEntry.task = (...args: unknown[]) => {
            if (isAborted()) {
              return undefined;
            }
            taskStarted = true;
            this.expandActiveViews(rendition);
            const priorExecuting = this.executingRenditionDisplay;
            this.executingRenditionDisplay = opState;
            this.internalDisplayDepth += 1;
            try {
              return originalTask.apply(rendition, args);
            } finally {
              this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
              this.executingRenditionDisplay = priorExecuting;
            }
          };
        }
      } else {
        taskStarted = true;
      }

      if (isAborted()) {
        cancel();
        return false;
      }

      try {
        await Promise.resolve(rawPromise);
        let seen = 0;
        while (seen < opState.managerPromises.length) {
          const batch = opState.managerPromises.slice(seen);
          seen = opState.managerPromises.length;
          await Promise.allSettled(batch);
        }
        return taskStarted && !isAborted();
      } finally {
        this.pendingInternalDisplayCancels.delete(cancel);
        if (onDisplayed && canListen) {
          rendition.off('displayed', onDisplayed);
          onDisplayed = null;
        }
      }
    });
  }

  private preserveCfi(cfi: string, generation: number, isAbortRecovery = false): void {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || this.userNavigationPending) {
      return;
    }
    this.cancelPendingInternalDisplays();
    if (isAbortRecovery) {
      this.pendingAbortRestoreCfi = cfi;
    }
    this.expandActiveViews(rendition);
    void this.enqueueGuardedInternalDisplay(cfi, generation)
      .then((completed) => {
        if (completed && this.pendingAbortRestoreCfi === cfi) {
          this.pendingAbortRestoreCfi = null;
        }
      })
      .catch(() => {
        // The current passage may disappear while a reflow is being applied.
      });
  }

  private findSpineSectionByHref(href: string): SpineSection | null {
    const clean = normalizeSpineHref(href);
    if (!clean) return null;
    const { sections, indexes } = this.getSpine();
    const candidates = [clean];
    try {
      const decoded = decodeURIComponent(clean);
      if (decoded !== clean) candidates.push(decoded);
    } catch {
      // Ignore malformed URI escapes.
    }
    const encoded = encodeURI(clean);
    if (encoded !== clean) candidates.push(encoded);

    for (const candidate of candidates) {
      const index = indexes.get(candidate);
      if (index !== undefined) return sections[index] ?? null;
    }
    const spine = this.book.spine as unknown as {
      get?: (target: string) => SpineSection | null;
    };
    if (typeof spine?.get === 'function') {
      const found = spine.get(clean);
      if (found && typeof found.href === 'string') return found;
    }
    return null;
  }

  private resolveSpineSectionForCfi(
    parsed: RuntimeParsedCfi,
    fallbackHref?: string,
  ): SpineSection | null {
    if (fallbackHref) {
      const byHref = this.findSpineSectionByHref(fallbackHref);
      if (byHref) return byHref;
    }
    const { sections } = this.getSpine();
    const spineStep = parsed.base.steps[1];
    if (spineStep?.id) {
      const byId = sections.find(
        (section) => section.id === spineStep.id || section.idref === spineStep.id,
      );
      if (byId) return byId;
      const atPos = sections[parsed.spinePos];
      if (atPos && !atPos.id && !atPos.idref) return atPos;
      return null;
    }
    return sections[parsed.spinePos] ?? null;
  }

  private getRenderedViews(): RenderedEpubView[] {
    const rendition = this.rendition as unknown as {
      views?: () => { forEach?: (visit: (view: RenderedEpubView) => void) => void };
    } | null;
    if (!rendition || typeof rendition.views !== 'function') return [];
    const collection = rendition.views();
    if (!collection || typeof collection.forEach !== 'function') return [];
    const rendered: RenderedEpubView[] = [];
    collection.forEach((view) => {
      if (!view || view.displayed === false || !view.contents?.document) return;
      const frame = (view.contents as { window?: { frameElement?: unknown } }).window?.frameElement;
      if (frame instanceof Node && this.viewportTarget?.isConnected && !frame.isConnected) {
        return;
      }
      rendered.push(view);
    });
    return rendered;
  }

  private async loadSectionDocument(section: SpineSection): Promise<{
    document: Document;
    cfiBase: string | undefined;
    unloadAfterFailure: () => void;
  } | null> {
    const targetSection = this.findSpineSectionByHref(section.href) ?? section;
    const rendered = this.getRenderedViews().find((view) => view.index === targetSection.index);
    if (rendered?.contents?.document) {
      return {
        document: rendered.contents.document,
        cfiBase: rendered.contents.cfiBase ?? rendered.section?.cfiBase ?? targetSection.cfiBase,
        unloadAfterFailure: () => {},
      };
    }

    const bookLoader = (this.book as unknown as { load?: (url: string) => Promise<Document> }).load;
    if (typeof targetSection.load !== 'function' || typeof bookLoader !== 'function') return null;
    const wasLoaded = Boolean(targetSection.contents && targetSection.document);
    try {
      await targetSection.load(bookLoader.bind(this.book));
      const rawDoc = targetSection.document;
      if (!rawDoc?.documentElement) {
        if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
        return null;
      }
      const missingHead =
        rawDoc.documentElement.localName.toLowerCase() === 'html' && !rawDoc.querySelector('head');
      const hasBodyUnsafeNodes = Boolean(
        rawDoc.querySelector(
          'body script, body iframe, body object, body embed, body form, body meta[http-equiv]',
        ),
      );
      let document = rawDoc;
      if (missingHead || hasBodyUnsafeNodes) {
        document = rawDoc.cloneNode(true) as Document;
        if (missingHead) {
          const headNode = document.documentElement.namespaceURI
            ? document.createElementNS(document.documentElement.namespaceURI, 'head')
            : document.createElement('head');
          document.documentElement.insertBefore(headNode, document.documentElement.firstChild);
        }
        if (hasBodyUnsafeNodes) {
          document
            .querySelectorAll('script, iframe, object, embed, form, meta[http-equiv]')
            .forEach((node) => node.remove());
        }
      }
      return {
        document,
        cfiBase: targetSection.cfiBase,
        unloadAfterFailure: () => {
          if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
        },
      };
    } catch {
      if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
      return null;
    }
  }

  private resolveValidCfi(
    cfi: string,
    fallbackHref?: string,
    isAborted?: () => boolean,
  ): string | null | Promise<string | null> {
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (!CfiClass) return cfi.trim() || null;
    const parsed = parseRuntimeCfi(cfi, CfiClass);
    if (!parsed) return null;
    const section = this.resolveSpineSectionForCfi(parsed, fallbackHref);
    if (!section) return null;
    return this.loadSectionDocument(section).then((loaded) => {
      if (!loaded) return null;
      if (isAborted?.()) {
        loaded.unloadAfterFailure();
        return null;
      }
      const validated = validateAndClampReadingCfi(
        loaded.document,
        parsed,
        cfi,
        loaded.cfiBase,
        section.index,
        CfiClass,
      );
      if (!validated) {
        loaded.unloadAfterFailure();
        return null;
      }
      return validated;
    });
  }

  private isHighlightCandidateForView(
    annotation: ReaderHighlightInput,
    parsed: RuntimeParsedCfi | null,
    viewIndex: number,
    viewHref: string,
    hasCfiClass = true,
  ): { matches: boolean; authoritative: boolean } {
    if (annotation.href) {
      const byHref = this.findSpineSectionByHref(annotation.href);
      if (!byHref) return { matches: false, authoritative: false };
      const same =
        byHref.index === viewIndex ||
        (Boolean(viewHref) && normalizeSpineHref(viewHref) === byHref.href);
      return { matches: same, authoritative: same };
    }
    if (!hasCfiClass) {
      const fallbackIndex = parseCfiSectionIndex(annotation.cfi);
      const same = fallbackIndex !== null && fallbackIndex === viewIndex;
      return { matches: same, authoritative: false };
    }
    if (!parsed) return { matches: false, authoritative: false };
    const targetSection = this.resolveSpineSectionForCfi(parsed);
    const same = Boolean(targetSection && targetSection.index === viewIndex);
    return { matches: same, authoritative: same };
  }

  private collectClaimedSpansForSection(
    doc: Document,
    textMap: DocumentTextMap,
    section: SpineSection,
    cfiBase: string | undefined,
    CfiClass: EpubCfiConstructor,
    excludeAnnotation: ReaderHighlightInput,
  ): { claimedSpans: ClaimedTextSpan[]; ownedCfis: Set<string>; competingBrokenCount: number } {
    const claimedSpans: ClaimedTextSpan[] = [];
    const ownedCfis = new Set<string>();
    const targetExcerpt = excludeAnnotation.excerpt
      ? normalizeWhitespace(excludeAnnotation.excerpt)
      : '';
    let competingBrokenCount = 1;
    for (const other of this.storedHighlights) {
      const sameAnnotation =
        excludeAnnotation.id !== undefined && other.id !== undefined
          ? other.id === excludeAnnotation.id
          : other.cfi === excludeAnnotation.cfi;
      if (sameAnnotation) continue;
      const otherParsed = parseRuntimeCfi(other.cfi, CfiClass);
      if (
        !this.isHighlightCandidateForView(other, otherParsed, section.index, section.href).matches
      )
        continue;
      ownedCfis.add(other.cfi.trim());
      const otherTargetSection = otherParsed
        ? this.resolveSpineSectionForCfi(otherParsed, other.href)
        : null;
      const validated =
        otherParsed && otherTargetSection?.index === section.index
          ? validateHighlightRangeInDocument(
              doc,
              otherParsed,
              other,
              cfiBase,
              section.index,
              CfiClass,
            )
          : null;
      if (validated) {
        ownedCfis.add(validated.cfi.trim());
        recordRangeInTextMap(textMap, validated.range, claimedSpans);
      } else if (
        targetExcerpt &&
        other.excerpt &&
        normalizeWhitespace(other.excerpt) === targetExcerpt
      ) {
        competingBrokenCount += 1;
      }
    }
    return { claimedSpans, ownedCfis, competingBrokenCount };
  }

  private async resolveAnnotationInSection(
    annotation: ReaderHighlightInput,
    parsed: RuntimeParsedCfi | null,
    section: SpineSection,
    CfiClass: EpubCfiConstructor,
    isAborted: () => boolean,
  ): Promise<{ cfi: string; repaired: boolean } | null> {
    const loaded = await this.loadSectionDocument(section);
    if (!loaded) return null;
    if (isAborted()) {
      loaded.unloadAfterFailure();
      return null;
    }
    const cfiMatchesSection =
      parsed !== null &&
      this.resolveSpineSectionForCfi(parsed, annotation.href)?.index === section.index;
    const direct =
      parsed && cfiMatchesSection
        ? validateHighlightRangeInDocument(
            loaded.document,
            parsed,
            annotation,
            loaded.cfiBase,
            section.index,
            CfiClass,
          )
        : null;
    if (direct) return { cfi: direct.cfi, repaired: direct.repaired };
    if (annotation.excerpt && normalizeWhitespace(annotation.excerpt)) {
      const textMap = buildDocumentTextMap(loaded.document);
      const { claimedSpans, ownedCfis, competingBrokenCount } = this.collectClaimedSpansForSection(
        loaded.document,
        textMap,
        section,
        loaded.cfiBase,
        CfiClass,
        annotation,
      );
      const matched = findExcerptMatchInDocument(loaded.document, annotation.excerpt, {
        prefix: annotation.prefix,
        suffix: annotation.suffix,
        textMap,
        claimedSpans,
        competingBrokenCount,
        requireUnambiguous: true,
      });
      if (matched && loaded.cfiBase) {
        try {
          const freshCfi = new CfiClass(matched.range, loaded.cfiBase).toString();
          if (!ownedCfis.has(freshCfi.trim())) {
            const repaired =
              freshCfi !== annotation.cfi && annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH;
            return { cfi: freshCfi, repaired };
          }
        } catch {
          // Fall through and unload temporary section.
        }
      }
    }
    loaded.unloadAfterFailure();
    return null;
  }

  private async findCrossChapterAnnotation(
    annotation: ReaderHighlightInput,
    primarySection: SpineSection | null,
    CfiClass: EpubCfiConstructor,
    isAborted: () => boolean,
  ): Promise<{ section: SpineSection; cfi: string; unloadAfterFailure: () => void } | null> {
    const excerpt = annotation.excerpt ?? '';
    const { sections } = this.getSpine();
    const candidates: Array<{
      section: SpineSection;
      cfi: string;
      score: number;
      unambiguousInSection: boolean;
      unloadAfterFailure: () => void;
    }> = [];
    let totalOccurrences = 0;

    for (const section of sections) {
      if (isAborted()) {
        for (const candidate of candidates) candidate.unloadAfterFailure();
        return null;
      }
      if (primarySection && section.index === primarySection.index) continue;
      const loaded = await this.loadSectionDocument(section);
      if (!loaded) continue;
      if (isAborted()) {
        loaded.unloadAfterFailure();
        for (const candidate of candidates) candidate.unloadAfterFailure();
        return null;
      }
      const textMap = buildDocumentTextMap(loaded.document);
      const { claimedSpans, ownedCfis, competingBrokenCount } = this.collectClaimedSpansForSection(
        loaded.document,
        textMap,
        section,
        loaded.cfiBase,
        CfiClass,
        annotation,
      );
      const matched = findExcerptMatchInDocument(loaded.document, excerpt, {
        prefix: annotation.prefix,
        suffix: annotation.suffix,
        textMap,
        claimedSpans,
        competingBrokenCount,
      });
      if (!matched || !loaded.cfiBase) {
        if (claimedSpans.length > 0) {
          const anyOccurrence = findExcerptMatchInDocument(loaded.document, excerpt, { textMap });
          if (anyOccurrence) totalOccurrences += anyOccurrence.candidateCount;
        }
        loaded.unloadAfterFailure();
        continue;
      }
      totalOccurrences += matched.candidateCount;
      try {
        const freshCfi = new CfiClass(matched.range, loaded.cfiBase).toString();
        if (ownedCfis.has(freshCfi.trim())) {
          loaded.unloadAfterFailure();
          continue;
        }
        candidates.push({
          section,
          cfi: freshCfi,
          score: matched.score,
          unambiguousInSection: matched.unambiguous,
          unloadAfterFailure: loaded.unloadAfterFailure,
        });
      } catch {
        loaded.unloadAfterFailure();
      }
    }

    if (candidates.length === 0) return null;
    let winner = candidates[0]!;
    let bestScore = winner.score;
    let tiedBestCount = 1;
    for (let index = 1; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (candidate.score > bestScore) {
        bestScore = candidate.score;
        tiedBestCount = 1;
        winner = candidate;
      } else if (candidate.score === bestScore) {
        tiedBestCount += 1;
      }
    }

    const expectedContextLength =
      (annotation.prefix ? normalizeWhitespace(annotation.prefix).length : 0) +
      (annotation.suffix ? normalizeWhitespace(annotation.suffix).length : 0);
    const minContextScore = Math.max(1, Math.min(4, expectedContextLength));
    const globallyUnambiguous =
      (totalOccurrences === 1 && winner.unambiguousInSection) ||
      (bestScore >= minContextScore && tiedBestCount === 1 && winner.unambiguousInSection);

    for (const candidate of candidates) {
      if (candidate !== winner || !globallyUnambiguous) candidate.unloadAfterFailure();
    }
    return globallyUnambiguous ? winner : null;
  }

  private isRangeUsableOnView(view: RenderedEpubView, cfi: string): boolean {
    if (!view.contents || typeof view.contents.range !== 'function') return false;
    try {
      const resolved = view.contents.range(cfi);
      return Boolean(resolved && !resolved.collapsed);
    } catch {
      return false;
    }
  }

  private recordRepairedHighlight(
    id: string | undefined,
    expectedOriginalCfi: string,
    cfi: string,
    href: string,
  ): boolean {
    if (!id) return false;
    const existing = this.storedHighlights.find((item) => item.id === id);
    if (!existing || existing.cfi !== expectedOriginalCfi) return false;
    const occupied = this.storedHighlights.some(
      (item) =>
        item.id !== id && item.cfi.trim() === cfi.trim() && (!item.href || item.href === href),
    );
    if (occupied) return false;
    this.reportedMissingHighlightIds.delete(id);
    this.storedHighlights = this.storedHighlights.map((item) =>
      item.id === id ? { ...item, cfi, href } : item,
    );
    return true;
  }

  private getCandidateHighlightsForView(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
  ): ViewHighlightCandidate[] {
    if (state.sectionIndex === null || this.storedHighlights.length === 0) return [];
    const CfiClass = getEpubCfiConstructor(this.rendition);
    const hasCfiClass = CfiClass !== null;
    const viewHref =
      state.sectionHref ||
      view.section?.href ||
      (this.getSpine().sections[state.sectionIndex]?.href ?? '');
    const candidates: ViewHighlightCandidate[] = [];
    for (const annotation of this.storedHighlights) {
      const parsed = CfiClass ? parseRuntimeCfi(annotation.cfi, CfiClass) : null;
      const match = this.isHighlightCandidateForView(
        annotation,
        parsed,
        state.sectionIndex,
        viewHref,
        hasCfiClass,
      );
      if (match.matches) {
        candidates.push({ annotation, parsed, authoritative: match.authoritative });
      }
    }
    return candidates;
  }

  private resolveViewHighlightCfis(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    viewCandidates: readonly ViewHighlightCandidate[],
  ): {
    resolvedCfis: string[];
    repaired: Array<{ id: string; cfi: string; href: string }>;
    newlyMissingIds: string[];
  } {
    const contents = view.contents;
    if (!contents?.document || state.sectionIndex === null || viewCandidates.length === 0) {
      return { resolvedCfis: [], repaired: [], newlyMissingIds: [] };
    }
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (!CfiClass) {
      const seen = new Set<string>();
      const resolvedCfis: string[] = [];
      for (const { annotation } of viewCandidates) {
        const cfi = annotation.cfi.trim();
        if (!cfi || seen.has(cfi)) continue;
        seen.add(cfi);
        resolvedCfis.push(cfi);
      }
      return { resolvedCfis, repaired: [], newlyMissingIds: [] };
    }

    const viewIndex = state.sectionIndex;
    const spineSection = this.getSpine().sections[viewIndex];
    const viewHref = state.sectionHref || view.section?.href || (spineSection?.href ?? '');
    const cfiBase = contents.cfiBase ?? view.section?.cfiBase ?? spineSection?.cfiBase;
    const renderedView: RenderedEpubView = {
      index: viewIndex,
      ...(view.displayed !== undefined ? { displayed: view.displayed } : {}),
      section:
        cfiBase !== undefined
          ? { index: viewIndex, href: viewHref, cfiBase }
          : { index: viewIndex, href: viewHref },
      contents,
    };

    const claimedSpans: ClaimedTextSpan[] = [];
    let cachedMap: DocumentTextMap | null = null;
    const getTextMap = (): DocumentTextMap => {
      if (!cachedMap) cachedMap = buildDocumentTextMap(contents.document);
      return cachedMap;
    };

    const directResolved = new Map<ReaderHighlightInput, { cfi: string; repaired: boolean }>();
    for (const { annotation, parsed } of viewCandidates) {
      if (!parsed) continue;
      const targetSection = this.resolveSpineSectionForCfi(parsed, annotation.href);
      if (!targetSection || targetSection.index !== viewIndex) continue;
      const validated = validateHighlightRangeInDocument(
        contents.document,
        parsed,
        annotation,
        cfiBase,
        viewIndex,
        CfiClass,
      );
      if (!validated) continue;
      if (this.isRangeUsableOnView(renderedView, validated.cfi)) {
        directResolved.set(annotation, { cfi: validated.cfi, repaired: validated.repaired });
        recordRangeInTextMap(getTextMap(), validated.range, claimedSpans);
      } else if (typeof contents.cfiFromRange === 'function') {
        try {
          const regenerated = contents.cfiFromRange(validated.range);
          if (this.isRangeUsableOnView(renderedView, regenerated)) {
            directResolved.set(annotation, {
              cfi: regenerated,
              repaired: validated.repaired && regenerated !== annotation.cfi,
            });
            recordRangeInTextMap(getTextMap(), validated.range, claimedSpans);
          }
        } catch {
          // Fall back to excerpt search below.
        }
      }
    }

    const brokenExcerptCounts = new Map<string, number>();
    for (const { annotation } of viewCandidates) {
      if (directResolved.has(annotation) || !annotation.excerpt) continue;
      const normalizedExcerpt = normalizeWhitespace(annotation.excerpt);
      if (!normalizedExcerpt) continue;
      brokenExcerptCounts.set(
        normalizedExcerpt,
        (brokenExcerptCounts.get(normalizedExcerpt) ?? 0) + 1,
      );
    }

    const desired = new Set<string>();
    const repaired: Array<{ id: string; cfi: string; href: string }> = [];
    const newlyMissingIds: string[] = [];

    for (const { annotation, authoritative } of viewCandidates) {
      let resolvedCfi: string | null = null;
      let wasRepaired = false;
      const direct = directResolved.get(annotation);
      if (direct) {
        resolvedCfi = direct.cfi;
        wasRepaired = direct.repaired;
      } else if (annotation.excerpt && typeof contents.cfiFromRange === 'function') {
        const normalizedExcerpt = normalizeWhitespace(annotation.excerpt);
        const matched = findExcerptMatchInDocument(contents.document, annotation.excerpt, {
          prefix: annotation.prefix,
          suffix: annotation.suffix,
          textMap: getTextMap(),
          claimedSpans,
          competingBrokenCount: brokenExcerptCounts.get(normalizedExcerpt) ?? 1,
          requireUnambiguous: true,
        });
        if (matched) {
          try {
            const freshCfi = contents.cfiFromRange(matched.range);
            if (!desired.has(freshCfi) && this.isRangeUsableOnView(renderedView, freshCfi)) {
              resolvedCfi = freshCfi;
              wasRepaired =
                annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH &&
                (freshCfi !== annotation.cfi || annotation.href !== viewHref);
            }
          } catch {
            resolvedCfi = null;
          }
        }
      }

      if (resolvedCfi) {
        desired.add(resolvedCfi);
        if (annotation.id) this.reportedMissingHighlightIds.delete(annotation.id);
        if (wasRepaired && annotation.id && viewHref) {
          repaired.push({ id: annotation.id, cfi: resolvedCfi, href: viewHref });
        }
      } else if (
        authoritative &&
        annotation.id &&
        !this.reportedMissingHighlightIds.has(annotation.id)
      ) {
        this.reportedMissingHighlightIds.add(annotation.id);
        newlyMissingIds.push(annotation.id);
      }
    }

    return { resolvedCfis: [...desired], repaired, newlyMissingIds };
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
      'img, svg, video, canvas, table, pre, blockquote { max-width: 100% !important; box-sizing: border-box !important; }',
      'pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }',
      'pre code { white-space: inherit !important; }',
      'table { display: block !important; overflow-x: auto !important; -webkit-overflow-scrolling: touch; touch-action: pan-x pan-y; }',
      'img { height: auto !important; cursor: zoom-in; }',
      'svg { cursor: zoom-in; }',
      'svg[viewBox] { height: auto !important; }',
      'a[href] img, a[href] svg { cursor: pointer; }',
      `a { color: ${palette.link} !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }`,
      linkSubtreeRule,
      `a:link, a:visited, a:hover, a:active { color: ${palette.link} !important; text-decoration: underline !important; text-decoration-line: underline !important; }`,
      `a:focus-visible { outline: 3px solid ${palette.focusOuter} !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px ${palette.focusInner} !important; border-radius: 2px; }`,
      `::selection { background: ${palette.selection} !important; }`,
    );
    return rules.join('\n');
  }

  private syncThemeCss(
    css: string,
    publisherStyles = this.appearance?.publisherStyles !== false,
    expandContents = false,
  ): void {
    const rawContents = (this.rendition?.getContents?.() ?? []) as unknown;
    const list = Array.isArray(rawContents) ? rawContents : rawContents ? [rawContents] : [];
    const documents = new Set<Document>();
    const expanded = new Set<object>();
    const apply = (item: unknown, doc: Document | null | undefined) => {
      if (doc && !documents.has(doc)) {
        documents.add(doc);
        this.applyThemeCssToDocument(doc, css);
        this.syncPublisherStyles(doc, publisherStyles);
      }
      if (expandContents && item && typeof item === 'object' && !expanded.has(item)) {
        expanded.add(item);
        (item as { expand?: () => void }).expand?.();
      }
    };
    for (const item of [...list, ...this.trackedContents]) {
      apply(item, (item as Contents | null | undefined)?.document);
    }
    (this.rendition as unknown as ExpandableRendition | null)?.views?.()?.forEach?.((view) => {
      if (view && typeof view === 'object' && view.displayed !== false) {
        apply(view.contents, view.contents?.document);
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
    this.guardSpineSections(this.book as unknown as EpubBookLike, sections);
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
