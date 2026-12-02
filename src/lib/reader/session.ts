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
  iframe?: HTMLIFrameElement | undefined;
  section?:
    | {
        href?: string | undefined;
        index?: number | undefined;
        next?: (() => { href?: string | undefined } | undefined) | undefined;
        prev?: (() => { href?: string | undefined } | undefined) | undefined;
      }
    | undefined;
  display?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  destroy?: ((...args: unknown[]) => unknown) | undefined;
  expand?: ((force?: boolean) => void) | undefined;
  setLayout?: ((layout: unknown) => void) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface EpubStageInternal {
  orientationChangeFunc?: EventListener | undefined;
  resizeFunc?: (EventListener & { cancel?: (() => void) | undefined }) | undefined;
}

interface RenditionViewCollection {
  forEach?: ((callback: (view: ExpandableView | undefined) => void) => void) | undefined;
}

interface ExpandableRendition {
  settings?:
    | {
        width?: number | string | undefined;
        height?: number | string | undefined;
        gap?: number | undefined;
      }
    | undefined;
  q?:
    | {
        enqueue?:
          | ((task: (...args: unknown[]) => unknown, ...args: unknown[]) => Promise<unknown>)
          | undefined;
        running?: unknown;
      }
    | undefined;
  _display?: ((target?: unknown) => Promise<unknown>) | undefined;
  _layout?: unknown;
  displaying?:
    | {
        promise?: Promise<unknown> | undefined;
        resolve?: ((value?: unknown) => void) | undefined;
        reject?: ((reason?: unknown) => void) | undefined;
      }
    | undefined;
  location?:
    { start?: { cfi?: string | undefined; href?: string | undefined } | undefined } | undefined;
  manager?:
    | {
        rendered?: boolean | undefined;
        stage?: EpubStageInternal | undefined;
        orientationTimeout?: ReturnType<typeof setTimeout> | undefined;
        layout?: { delta?: number | undefined } | undefined;
        _stageSize?: { width?: number | undefined; height?: number | undefined } | undefined;
        settings?: { gap?: number | undefined; direction?: string | undefined } | undefined;
        views?: Iterable<ExpandableView | undefined> | RenditionViewCollection | undefined;
        clear?: ((...args: unknown[]) => unknown) | undefined;
        createView?: ((...args: unknown[]) => ExpandableView) | undefined;
        updateLayout?: (() => void) | undefined;
        resize?: ((width?: number, height?: number, epubcfi?: string) => void) | undefined;
      }
    | undefined;
  views?:
    | (() => Iterable<ExpandableView | undefined> | RenditionViewCollection | null | undefined)
    | undefined;
  currentLocation?: (() => unknown) | undefined;
  resize: (width: number, height: number, epubcfi?: string) => void;
}

function measureViewportDimension(rectSize: number, clientSize: number): number {
  if (clientSize > 0 && Math.abs(clientSize - rectSize) < 1) {
    return clientSize;
  }
  return Math.floor(rectSize);
}

const ABORTED_VIEW_DISPLAY = 'TurnleafViewDisplayAborted';
const MAX_RESIZE_ABORT_RETRIES = 3;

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
  private viewAbortRevision = 0;
  private lastReportedResizeRevision = -1;
  private inViewportResize = false;
  private resizeStartViewAbortRevision = 0;
  private resizeRetryWillDisplayDirectly = false;
  private activeInitialDisplay = false;
  private activeAbortableDisplayCount = 0;
  private enqueuingAbortableDisplay = false;
  private queuedAbortableDisplayDepth = 0;
  private retryableNavigationGeneration: number | null = null;
  private activeNavigationGeneration: number | null = null;
  private resizeAbortRetries = 0;
  private activePageTurnCount = 0;
  private navigationQueuePending = false;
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
  private userNavigationStartCfi: string | null = null;
  private userNavigationStartPageIndex: number | null = null;
  private userNavigationStartResizeRevision = 0;
  private pendingTurnDirection: 'next' | 'previous' | null = null;
  private lastReportedPageIndex: number | null = null;
  private activePageTurnDirection: 'next' | 'previous' | null = null;
  private activePageTurnStartHref: string | null = null;
  private activePageTurnTargetHref: string | null = null;
  private userNavigationOrigin: ReaderLocationOrigin = 'navigation';
  private pendingLinkReturnTarget: ReaderLinkReturnTarget | null = null;
  private pendingLinkTarget: string | null = null;
  private readonly paletteCache = new Map<string, ResolvedReaderPalette>();
  private themeCss = '';
  private reflowPending = false;
  private reflowAnchorCfi: string | null = null;
  private activeDisplayTarget: string | null = null;
  private initialDisplayStarted = false;
  private highlightRenderFrame: number | null = null;
  private appearance: Appearance | null = null;
  private highlightStyleKey: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private viewportTarget: HTMLElement | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private aligningFocusTarget: Element | null = null;
  private renderedListener:
    ((section?: { index?: number }, view?: EpubHighlightView) => void) | null = null;
  private removedListener: ((section?: unknown, view?: EpubHighlightView) => void) | null = null;
  private resizedListener: (() => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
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
    } as Parameters<typeof this.book.renderTo>[1]);
    this.observeViewport(target);
    this.bindEpubContainer();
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
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      const nextPageIndex = this.pageIndex(
        location.start.displayed?.page ?? 1,
        location.start.displayed?.total ?? 1,
      );
      const previousLocation = this.current;
      const startCfi = this.userNavigationStartCfi ?? previousLocation?.start.cfi ?? null;
      const startPageIndex = this.userNavigationStartPageIndex ?? this.lastReportedPageIndex;
      const pageIndexMovedInSameSection =
        startPageIndex !== null &&
        nextPageIndex !== startPageIndex &&
        (previousLocation === null || previousLocation.start.href === location.start.href);
      const isUserNavigation =
        this.userNavigationPending &&
        !this.navigationQueuePending &&
        (startCfi
          ? startCfi !== location.start.cfi || pageIndexMovedInSameSection
          : !this.reflowPending);
      const origin = isUserNavigation ? this.userNavigationOrigin : 'restore';
      const returnTarget = origin === 'link' ? this.pendingLinkReturnTarget : null;
      if (startCfi !== location.start.cfi || pageIndexMovedInSameSection) {
        this.cancelPendingSelections();
        onSelection?.(null);
      }
      this.current = location;
      this.initialDisplayTarget = null;
      if (isUserNavigation || this.userNavigationOrigin === 'link') {
        this.activeDisplayTarget = null;
        this.reflowAnchorCfi = null;
        this.userNavigationPending = false;
        this.userNavigationStartCfi = null;
        this.userNavigationStartPageIndex = null;
        this.pendingTurnDirection = null;
        this.userNavigationOrigin = 'navigation';
        this.pendingLinkReturnTarget = null;
        this.pendingLinkTarget = null;
      } else if (!this.userNavigationPending) {
        this.activeDisplayTarget = null;
      } else if (
        this.pendingTurnDirection !== null &&
        this.resizeRevision !== this.userNavigationStartResizeRevision &&
        this.activeNavigationGeneration !== this.locationGeneration &&
        !this.navigationQueuePending &&
        this.activePageTurnCount === 0 &&
        this.pendingViewWaits.size === 0 &&
        !this.inViewportResize &&
        startCfi !== null &&
        startCfi === location.start.cfi &&
        !pageIndexMovedInSameSection
      ) {
        const retryDirection = this.pendingTurnDirection;
        this.pendingTurnDirection = null;
        this.activeDisplayTarget = null;
        void this.navigatePageTurn(retryDirection, false).catch(() => {});
        return;
      } else if (
        this.activeNavigationGeneration !== this.locationGeneration &&
        !this.navigationQueuePending &&
        this.displayOperationCount === 0 &&
        this.activeAbortableDisplayCount === 0 &&
        this.activePageTurnCount === 0 &&
        !(this.rendition as unknown as ExpandableRendition | null)?.q?.running &&
        !this.activeDisplayTarget &&
        !this.pendingLinkTarget &&
        startCfi === location.start.cfi &&
        !pageIndexMovedInSameSection
      ) {
        const liveStart = this.readLiveLocationStart();
        if (!liveStart?.cfi || liveStart.cfi === location.start.cfi) {
          this.activeDisplayTarget = null;
          this.userNavigationPending = false;
          this.userNavigationStartCfi = null;
          this.userNavigationStartPageIndex = null;
          this.pendingTurnDirection = null;
        }
      }
      this.syncVisibleColumnLinks();
      const isDuplicateRestore =
        origin === 'restore' &&
        this.lastReportedResizeRevision === this.resizeRevision &&
        this.lastReportedPageIndex === nextPageIndex &&
        previousLocation !== null &&
        previousLocation.start.cfi === location.start.cfi &&
        previousLocation.end?.cfi === location.end?.cfi &&
        previousLocation.start.href === location.start.href &&
        previousLocation.start.index === location.start.index &&
        previousLocation.start.displayed?.page === location.start.displayed?.page &&
        previousLocation.start.displayed?.total === location.start.displayed?.total;
      if (!isDuplicateRestore) {
        this.lastReportedResizeRevision = this.resizeRevision;
        this.lastReportedPageIndex = nextPageIndex;
        this.reportLocation(location, origin, returnTarget);
      }
      if (this.reflowPending) {
        this.reflowPending = false;
        this.reflowAnchorCfi = location.start.cfi;
        this.preserveCfi(location.start.cfi, this.locationGeneration);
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
    this.resizedListener = () => {
      this.resizeRevision += 1;
      this.cancelPendingSelections();
      this.cleanupDetachedContents();
      this.syncActiveHighlights(true);
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      if (
        !this.inViewportResize &&
        this.rendition &&
        !this.rendition.location?.start?.cfi &&
        !this.activeInitialDisplay &&
        (this.activeDisplayTarget !== null || this.initialDisplayTarget !== null)
      ) {
        const fallbackTarget = this.activeDisplayTarget ?? (this.initialDisplayTarget || null);
        if (fallbackTarget) this.activeDisplayTarget = fallbackTarget;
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
        if (isSafeEpubReference(href, 'link')) this.beginLinkedNavigation(href);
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
    this.installManagerResizeGuard();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    this.installViewExpansion(this.rendition);
    if (cfi) {
      try {
        await this.displayAtGeneration(cfi, restoreGeneration);
        return;
      } catch {
        if (!this.isCurrentLocationOperation(restoreGeneration)) return;
        this.activeDisplayTarget = null;
        // A saved CFI can name a section removed in a newer copy of the EPUB.
      }
    }
    if (serverXPath) {
      if (await this.displayXPath(serverXPath, restoreGeneration)) return;
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    }
    if (
      serverPercentage &&
      serverPercentage > 0 &&
      (await this.displayPercentage(serverPercentage, restoreGeneration))
    ) {
      return;
    }
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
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
    await this.navigatePageTurn('next');
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigatePageTurn('previous');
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
    await this.navigate(() => this.rendition!.display(target), target, true);
  }

  async displayCfi(cfi: string): Promise<boolean> {
    if (!this.rendition) return false;
    try {
      await this.navigate(() => this.rendition!.display(cfi), cfi);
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
    if (this.userNavigationPending) {
      this.syncActiveHighlights(true);
      this.syncVisibleColumnLinks();
      this.reflowPending = true;
      return;
    }
    const cfi =
      this.reflowAnchorCfi ?? this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi) {
      this.reflowRenderedViews();
      this.syncVisibleColumnLinks();
      return;
    }
    this.reflowAnchorCfi = cfi;
    this.preserveCfi(cfi, this.locationGeneration);
    this.syncVisibleColumnLinks();
  }

  destroy(): void {
    this.locationGeneration += 1;
    if (this.highlightRenderFrame !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.highlightRenderFrame);
      }
      this.highlightRenderFrame = null;
    }
    this.abortInFlightViews();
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
    this.cleanupManagerStage();
    this.rendition?.destroy();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.viewportTarget = null;
    this.lockedScrollLeft = 0;
    this.displayOperationCount = 0;
    this.activeAbortableDisplayCount = 0;
    this.enqueuingAbortableDisplay = false;
    this.queuedAbortableDisplayDepth = 0;
    this.retryableNavigationGeneration = null;
    this.activeNavigationGeneration = null;
    this.resizeAbortRetries = 0;
    this.activePageTurnCount = 0;
    this.navigationQueuePending = false;
    this.resizeRevision = 0;
    this.viewAbortRevision = 0;
    this.lastReportedResizeRevision = -1;
    this.inViewportResize = false;
    this.resizeStartViewAbortRevision = 0;
    this.resizeRetryWillDisplayDirectly = false;
    this.activeInitialDisplay = false;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.unloadedHookRegistered = false;
    this.rendition = null;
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
    this.userNavigationPending = false;
    this.userNavigationStartCfi = null;
    this.userNavigationStartPageIndex = null;
    this.userNavigationStartResizeRevision = 0;
    this.pendingTurnDirection = null;
    this.lastReportedPageIndex = null;
    this.activePageTurnDirection = null;
    this.activePageTurnStartHref = null;
    this.activePageTurnTargetHref = null;
    this.userNavigationOrigin = 'navigation';
    this.pendingLinkReturnTarget = null;
    this.pendingLinkTarget = null;
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.highlightsBySection.clear();
    this.reflowPending = false;
    this.reflowAnchorCfi = null;
    this.activeDisplayTarget = null;
    this.initialDisplayStarted = false;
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
      if (!this.isContentsAlive(contents)) return;
      const views = this.getRenderedViews();
      let hasHighlightPane = this.highlightsBySection.size > 0;
      for (const view of views) {
        if (view.displayed === false) continue;
        if (!view.contents || view.contents === contents) {
          const highlightView = view as unknown as EpubHighlightView;
          this.resizingViews.add(highlightView);
          try {
            if (view.displayed && view.iframe) {
              view.expand?.();
            }
            if (view.pane) {
              hasHighlightPane = true;
              view.pane.render?.();
            }
          } finally {
            this.resizingViews.delete(highlightView);
          }
          const highlightState = this.activeViews.get(highlightView);
          if (highlightState && this.isViewAlive(highlightView)) {
            this.syncViewHighlights(highlightView, highlightState, false);
          }
        }
      }
      if (hasHighlightPane && views.length > 0) {
        this.scheduleHighlightPaneRender();
      }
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
    const expandable = rendition as unknown as ExpandableRendition;
    const queue = expandable.q;
    if (queue && typeof queue.enqueue === 'function') {
      const originalEnqueue = queue.enqueue.bind(queue);
      queue.enqueue = (task: (...args: unknown[]) => unknown, ...args: unknown[]) => {
        if (
          this.inViewportResize &&
          this.resizeRetryWillDisplayDirectly &&
          this.viewAbortRevision !== this.resizeStartViewAbortRevision &&
          typeof task === 'function' &&
          task === expandable._display
        ) {
          return Promise.resolve();
        }
        if (this.enqueuingAbortableDisplay && typeof task === 'function') {
          const trackDepth = (delta: number) => {
            this.queuedAbortableDisplayDepth = Math.max(
              0,
              this.queuedAbortableDisplayDepth + delta,
            );
          };
          const wrappedTask = function (this: unknown, ...taskArgs: unknown[]): unknown {
            trackDepth(1);
            let result: unknown;
            try {
              result = task.apply(this, taskArgs);
            } catch (error) {
              trackDepth(-1);
              throw error;
            }
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
              return (result as Promise<unknown>).finally(() => {
                trackDepth(-1);
              });
            }
            trackDepth(-1);
            return result;
          };
          return originalEnqueue(wrappedTask, ...args);
        }
        return originalEnqueue(task, ...args);
      };
    }
    const manager = expandable.manager;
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
        if (
          this.activePageTurnCount > 0 &&
          view.section?.href &&
          this.activePageTurnStartHref &&
          view.section.href !== this.activePageTurnStartHref
        ) {
          this.activePageTurnTargetHref = view.section.href;
        }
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
      this.viewAbortRevision += 1;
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
        if (
          this.activePageTurnCount > 0 &&
          view.section?.href &&
          this.activePageTurnStartHref &&
          view.section.href !== this.activePageTurnStartHref
        ) {
          this.activePageTurnTargetHref = view.section.href;
        }
        const expandableRendition = this.rendition as unknown as ExpandableRendition | null;
        callerAwaitsDisplay =
          typeof expandableRendition?.q?.enqueue === 'function'
            ? this.queuedAbortableDisplayDepth > 0
            : this.activeAbortableDisplayCount > 0;
        activeDisplaying = expandableRendition?.displaying;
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
      try {
        (view.contents as unknown as ExpandableContents).resizeCheck?.();
      } catch {
        // Contents.resizeCheck can throw when a document is unloading or lacks Range layout metrics.
      }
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
      await this.navigate(() => this.rendition!.display(cfi), cfi);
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

  private async runAbortableDisplayOperation<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.locationGeneration;
    this.activeAbortableDisplayCount += 1;
    try {
      return await this.runDisplayOperation(() => {
        this.enqueuingAbortableDisplay = true;
        try {
          return operation();
        } finally {
          this.enqueuingAbortableDisplay = false;
        }
      });
    } finally {
      if (this.locationGeneration === generation) {
        this.activeAbortableDisplayCount = Math.max(0, this.activeAbortableDisplayCount - 1);
      }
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

  private cleanupManagerStage(): void {
    const manager = (this.rendition as unknown as ExpandableRendition | null)?.manager;
    if (manager?.orientationTimeout !== undefined) {
      clearTimeout(manager.orientationTimeout);
      manager.orientationTimeout = undefined;
    }
    const stage = manager?.stage;
    stage?.resizeFunc?.cancel?.();
    if (stage?.resizeFunc) {
      window.removeEventListener('resize', stage.resizeFunc, false);
    }
    if (stage?.orientationChangeFunc) {
      window.removeEventListener('orientationchange', stage.orientationChangeFunc, false);
    }
  }

  private installManagerResizeGuard(): void {
    const internal = this.rendition as unknown as ExpandableRendition | null;
    const manager = internal?.manager;
    if (!manager || typeof manager.resize !== 'function') return;
    const originalResize = manager.resize;
    manager.resize = (width?: number, height?: number, epubcfi?: string) => {
      if (width === undefined && height === undefined && epubcfi === undefined) {
        const target = this.viewportTarget;
        if (!target || !this.rendition) return;
        const rect = target.getBoundingClientRect();
        const clientWidth = this.epubContainer?.clientWidth || target.clientWidth;
        const clientHeight = this.epubContainer?.clientHeight || target.clientHeight;
        const measuredWidth = measureViewportDimension(rect.width || clientWidth, clientWidth);
        const measuredHeight = measureViewportDimension(rect.height || clientHeight, clientHeight);
        this.performViewportResize(measuredWidth, measuredHeight);
        return;
      }
      originalResize.call(manager, width, height, epubcfi);
    };
  }

  private performViewportResize(width: number, height: number): void {
    if (!this.rendition || width <= 0 || height <= 0) return;
    const rendition = this.rendition;
    const internal = rendition as unknown as ExpandableRendition;
    if (!internal.manager ? 'q' in internal : internal.manager.rendered === false) {
      return;
    }
    const stageSize = internal.manager?._stageSize;
    if (
      this.viewportSize?.width === width &&
      this.viewportSize.height === height &&
      (!stageSize ||
        (Math.abs((stageSize.width ?? width) - width) <= 1 &&
          Math.abs((stageSize.height ?? height) - height) <= 1))
    ) {
      return;
    }
    this.viewportSize = { width, height };
    this.resizeRevision += 1;
    const abortingInFlightDisplay = this.hasInFlightDisplayToAbort();
    const resizeTarget = this.resolveResizeTarget();
    if (
      !this.reflowAnchorCfi &&
      !this.userNavigationPending &&
      this.activePageTurnCount === 0 &&
      !abortingInFlightDisplay
    ) {
      const settledCfi = this.current?.start.cfi ?? internal.location?.start?.cfi ?? null;
      if (settledCfi) {
        this.reflowAnchorCfi = settledCfi;
      }
    }
    if (
      resizeTarget &&
      this.activePageTurnCount === 0 &&
      !abortingInFlightDisplay &&
      (!this.userNavigationPending ||
        !this.userNavigationStartCfi ||
        resizeTarget !== this.userNavigationStartCfi)
    ) {
      this.activeDisplayTarget = resizeTarget;
    }
    const viewAbortRevisionBeforeCall = this.viewAbortRevision;
    const retryWillDisplayDirectly =
      this.isRetryableNavigationActive() &&
      (this.activeAbortableDisplayCount > 0 ||
        (this.activePageTurnCount > 0 &&
          this.activePageTurnDirection === 'next' &&
          Boolean(this.activePageTurnTargetHref)));
    this.displayOperationCount += 1;
    this.inViewportResize = true;
    this.resizeStartViewAbortRevision = viewAbortRevisionBeforeCall;
    this.resizeRetryWillDisplayDirectly = retryWillDisplayDirectly;
    let hasLocationStart: boolean;
    let didManagerResize: boolean;
    let didAbortRetryableView: boolean;
    try {
      const resizeRevisionBeforeCall = this.resizeRevision;
      if (resizeTarget) {
        internal.resize(width, height, resizeTarget);
      } else {
        internal.resize(width, height);
      }
      didManagerResize = this.resizeRevision !== resizeRevisionBeforeCall || !('q' in internal);
      didAbortRetryableView =
        retryWillDisplayDirectly && this.viewAbortRevision !== viewAbortRevisionBeforeCall;
      hasLocationStart = Boolean(internal.location?.start);
    } finally {
      this.inViewportResize = false;
      this.resizeRetryWillDisplayDirectly = false;
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      this.syncVisibleColumnLinks();
    }
    if (!this.initialDisplayStarted || this.activeInitialDisplay || didAbortRetryableView) return;
    if (!hasLocationStart) {
      if (abortingInFlightDisplay && Boolean(this.current?.start) && !('q' in internal)) {
        return;
      }
      if (
        !didManagerResize &&
        (this.getRenderedViews().some((view) => view.displayed !== false) ||
          this.pendingViewWaits.size > 0 ||
          this.activeNavigationGeneration === this.locationGeneration)
      ) {
        return;
      }
      const generation = this.locationGeneration;
      const fallbackTarget =
        resizeTarget ??
        this.userNavigationStartCfi ??
        this.current?.start.cfi ??
        (this.initialDisplayTarget || null);
      void this.runDisplayOperation(() =>
        fallbackTarget ? rendition.display(fallbackTarget) : rendition.display(),
      )
        .then(() => {
          if (this.isCurrentLocationOperation(generation)) {
            this.syncActiveHighlights(false);
            this.renderHighlightPanes();
            this.scheduleHighlightPaneRender();
          }
        })
        .catch(() => {
          // Ignore transient resize re-display errors while switching chapters or closing.
        });
    } else if (typeof internal.q?.enqueue === 'function') {
      const generation = this.locationGeneration;
      void this.runDisplayOperation(() => internal.q!.enqueue!(() => undefined)).then(() => {
        if (this.isCurrentLocationOperation(generation)) {
          this.syncActiveHighlights(false);
          this.renderHighlightPanes();
          this.scheduleHighlightPaneRender();
        }
      });
    }
  }

  private observeViewport(target: HTMLElement): void {
    const initial = target.getBoundingClientRect();
    this.viewportSize = {
      width: measureViewportDimension(initial.width, target.clientWidth),
      height: measureViewportDimension(initial.height, target.clientHeight),
    };
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !this.rendition) return;
      const expandable = this.rendition as unknown as ExpandableRendition;
      if (!expandable.manager ? 'q' in expandable : expandable.manager.rendered === false) {
        return;
      }
      const clientWidth = this.epubContainer?.clientWidth || target.clientWidth;
      const clientHeight = this.epubContainer?.clientHeight || target.clientHeight;
      const width = measureViewportDimension(entry.contentRect.width, clientWidth);
      const height = measureViewportDimension(entry.contentRect.height, clientHeight);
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

  private async displayAtGeneration(
    target: string | undefined,
    generation: number,
  ): Promise<boolean> {
    let resizeAbortRetries = 0;
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition) return false;
      this.initialDisplayStarted = true;
      this.activeDisplayTarget = target ?? null;
      if (!rendition.location?.start?.cfi) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      this.activeInitialDisplay = true;
      try {
        await this.runAbortableDisplayOperation(async () => {
          if (target === undefined) await rendition.display();
          else await rendition.display(target);
        });
        return this.isCurrentLocationOperation(generation);
      } catch (error) {
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (isAbortedViewDisplayError(error)) {
          if (
            this.resizeRevision !== resizeRevisionBefore &&
            !rendition.location?.start?.cfi &&
            resizeAbortRetries < MAX_RESIZE_ABORT_RETRIES
          ) {
            resizeAbortRetries += 1;
            continue;
          }
          if (!rendition.location?.start?.cfi && !this.current?.start) {
            const fallbackTarget = target ?? (this.initialDisplayTarget || undefined);
            void this.runDisplayOperation(() =>
              fallbackTarget === undefined
                ? rendition.display()
                : rendition.display(fallbackTarget),
            ).catch(() => {});
          }
          this.activeDisplayTarget = null;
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
    const target = parseKavitaXPath(xpath);
    if (!target) return false;
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return false;
    const previousTarget = this.activeDisplayTarget;
    let resizeAbortRetries = 0;
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition) return false;
      let displayedSection = false;
      const resizeRevisionBefore = this.resizeRevision;
      try {
        if (!(await this.displayAtGeneration(section.href, generation))) return false;
        displayedSection = true;
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (target.contentXPath === '/html/body') return true;
        const contents = (rendition.getContents() as unknown as Contents[]).find(
          (item) => item.sectionIndex === target.spineIndex,
        );
        if (!contents) {
          if (
            this.resizeRevision !== resizeRevisionBefore &&
            resizeAbortRetries < MAX_RESIZE_ABORT_RETRIES
          ) {
            resizeAbortRetries += 1;
            continue;
          }
          return false;
        }
        const node = resolveContentXPath(contents.document, target.contentXPath);
        if (!node) return false;
        const cfi = this.cfiFromXPathNode(contents, node);
        if (!(contents.range(cfi) as Range | null)) return false;
        return await this.displayAtGeneration(cfi, generation);
      } catch {
        if (this.isCurrentLocationOperation(generation)) {
          this.activeDisplayTarget = displayedSection ? section.href : previousTarget;
        }
        // A server XPath from a changed EPUB is not safe to guess around.
        return false;
      }
    }
    return false;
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

  private async navigate(
    display: () => Promise<unknown>,
    target?: string,
    retryOnResizeAbort = false,
  ): Promise<void> {
    const generation = this.beginLocationOperation(true);
    this.initialDisplayStarted = true;
    this.activeDisplayTarget = target ?? null;
    this.activeNavigationGeneration = generation;
    if (retryOnResizeAbort) {
      this.retryableNavigationGeneration = generation;
    }
    try {
      while (this.isCurrentLocationOperation(generation)) {
        if (!this.rendition) return;
        this.activeDisplayTarget = target ?? null;
        const attempt = this.resizeAbortRetries;
        const internal = this.rendition as unknown as ExpandableRendition | null;
        if (!this.userNavigationStartCfi && typeof internal?.q?.enqueue === 'function') {
          this.navigationQueuePending = true;
          void internal.q.enqueue(() => {
            if (
              this.isCurrentLocationOperation(generation) &&
              this.resizeAbortRetries === attempt
            ) {
              this.navigationQueuePending = false;
              if (!this.userNavigationStartCfi) {
                this.userNavigationStartCfi =
                  this.current?.start.cfi ??
                  this.rendition?.location?.start.cfi ??
                  this.readLiveLocationStart()?.cfi ??
                  null;
              }
            }
          });
        }
        const resizeRevisionBefore = this.resizeRevision;
        try {
          await this.runAbortableDisplayOperation(display);
          return;
        } catch (error) {
          if (!this.isCurrentLocationOperation(generation)) return;
          this.navigationQueuePending = false;
          if (
            retryOnResizeAbort &&
            isAbortedViewDisplayError(error) &&
            this.resizeRevision !== resizeRevisionBefore
          ) {
            if (this.resizeAbortRetries < MAX_RESIZE_ABORT_RETRIES) {
              this.resizeAbortRetries += 1;
              continue;
            }
            this.clearPendingNavigationState();
            return;
          }
          this.clearPendingNavigationState();
          throw error;
        }
      }
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      if (this.retryableNavigationGeneration === generation) {
        this.retryableNavigationGeneration = null;
      }
      if (this.isCurrentLocationOperation(generation)) {
        this.navigationQueuePending = false;
      }
    }
  }

  private async navigatePageTurn(
    direction: 'next' | 'previous',
    allowResizeCompensation = true,
  ): Promise<void> {
    const generation = this.beginLocationOperation(true);
    this.pendingTurnDirection = allowResizeCompensation ? direction : null;
    this.initialDisplayStarted = true;
    this.activeNavigationGeneration = generation;
    this.retryableNavigationGeneration = generation;
    this.activePageTurnDirection = direction;
    let crossSectionTargetHref: string | null = null;
    let attempt = 0;
    const initialInternal = this.rendition as unknown as ExpandableRendition | null;
    const initialViews = this.getRenderedViews().filter((view) => view.displayed !== false);
    const initialContainer = this.bindEpubContainer();
    const initialDelta = initialInternal?.manager?.layout?.delta ?? 0;
    const initialDirection = initialInternal?.manager?.settings?.direction;
    if (
      direction === 'next' &&
      initialViews.length > 0 &&
      initialContainer &&
      initialDelta > 0 &&
      initialContainer.scrollWidth > 0 &&
      (!initialDirection || initialDirection === 'ltr') &&
      initialContainer.scrollLeft + initialContainer.offsetWidth + initialDelta >
        initialContainer.scrollWidth
    ) {
      const lastView = initialViews.at(-1);
      const nextHref = lastView?.section?.next?.()?.href ?? null;
      if (nextHref) {
        crossSectionTargetHref = nextHref;
        this.activePageTurnStartHref = lastView?.section?.href ?? null;
        this.activePageTurnTargetHref = nextHref;
      }
    }
    try {
      while (this.isCurrentLocationOperation(generation)) {
        const rendition = this.rendition;
        if (!rendition) return;
        const internal = rendition as unknown as ExpandableRendition;
        if (attempt > 0 && direction === 'next' && crossSectionTargetHref) {
          this.activeDisplayTarget = crossSectionTargetHref;
          const resizeRevisionBeforeDisplay = this.resizeRevision;
          try {
            await this.runAbortableDisplayOperation(() =>
              rendition.display(crossSectionTargetHref!),
            );
            return;
          } catch (error) {
            if (!this.isCurrentLocationOperation(generation)) return;
            if (
              isAbortedViewDisplayError(error) &&
              this.resizeRevision !== resizeRevisionBeforeDisplay
            ) {
              if (attempt < MAX_RESIZE_ABORT_RETRIES) {
                attempt += 1;
                this.resizeAbortRetries = attempt;
                continue;
              }
              this.clearPendingNavigationState();
              return;
            }
            this.clearPendingNavigationState();
            throw error;
          }
        }
        const currentAttempt = attempt;
        const hasQueue = typeof internal.q?.enqueue === 'function';
        let hadViewsAtTurnStart = true;
        let hasViewsAtTurnEnd = true;
        let turnStepActive = false;
        let viewAbortBeforeTurnStep = this.viewAbortRevision;
        let viewAbortAfterTurnStep = this.viewAbortRevision;
        if (hasQueue) {
          if (!this.userNavigationStartCfi) {
            this.navigationQueuePending = true;
          }
          void internal.q!.enqueue!(() => {
            const viewsAtStart = this.getRenderedViews().filter((view) => view.displayed !== false);
            hadViewsAtTurnStart = viewsAtStart.length > 0;
            viewAbortBeforeTurnStep = this.viewAbortRevision;
            viewAbortAfterTurnStep = viewAbortBeforeTurnStep;
            if (this.isCurrentLocationOperation(generation) && attempt === currentAttempt) {
              this.navigationQueuePending = false;
              turnStepActive = true;
              this.activePageTurnCount += 1;
              const boundaryView = direction === 'next' ? viewsAtStart.at(-1) : viewsAtStart[0];
              this.activePageTurnStartHref =
                boundaryView?.section?.href ??
                this.current?.start.href ??
                this.rendition?.location?.start?.href ??
                this.activePageTurnStartHref;
              if (!crossSectionTargetHref) {
                this.activePageTurnTargetHref = null;
              }
              if (!this.userNavigationStartCfi && hadViewsAtTurnStart) {
                this.userNavigationStartCfi =
                  this.current?.start.cfi ??
                  this.rendition?.location?.start.cfi ??
                  this.readLiveLocationStart()?.cfi ??
                  null;
              }
              if (this.userNavigationStartPageIndex === null && hadViewsAtTurnStart) {
                const startDisplayed = (
                  this.current?.start ??
                  (this.rendition?.location?.start as Location['start'] | undefined)
                )?.displayed;
                this.userNavigationStartPageIndex = this.pageIndex(
                  startDisplayed?.page ?? 1,
                  startDisplayed?.total ?? 1,
                );
              }
            }
          });
        } else {
          turnStepActive = true;
          this.activePageTurnCount += 1;
        }
        const releaseTurnStep = () => {
          if (this.activePageTurnTargetHref) {
            crossSectionTargetHref = this.activePageTurnTargetHref;
          }
          if (!turnStepActive) return;
          turnStepActive = false;
          this.activePageTurnCount = Math.max(0, this.activePageTurnCount - 1);
        };
        const resizeRevisionBefore = this.resizeRevision;
        try {
          await this.runDisplayOperation(() => {
            const turnPromise = direction === 'next' ? rendition.next() : rendition.prev();
            if (hasQueue) {
              void internal.q!.enqueue!(() => {
                viewAbortAfterTurnStep = this.viewAbortRevision;
                hasViewsAtTurnEnd = this.getRenderedViews().some(
                  (view) => view.displayed !== false,
                );
                const abortedDuringStep = viewAbortAfterTurnStep !== viewAbortBeforeTurnStep;
                releaseTurnStep();
                if (
                  this.isCurrentLocationOperation(generation) &&
                  attempt === currentAttempt &&
                  hadViewsAtTurnStart &&
                  hasViewsAtTurnEnd &&
                  !abortedDuringStep
                ) {
                  const landedTarget = this.readLiveLocationTarget();
                  if (
                    landedTarget &&
                    (!this.userNavigationStartCfi || landedTarget !== this.userNavigationStartCfi)
                  ) {
                    this.activeDisplayTarget = landedTarget;
                  }
                }
              });
            }
            return turnPromise;
          });
          if (!hasQueue) {
            viewAbortAfterTurnStep = this.viewAbortRevision;
          }
        } catch (error) {
          releaseTurnStep();
          if (!this.isCurrentLocationOperation(generation)) return;
          this.navigationQueuePending = false;
          if (isAbortedViewDisplayError(error) && this.resizeRevision !== resizeRevisionBefore) {
            if (attempt < MAX_RESIZE_ABORT_RETRIES) {
              attempt += 1;
              this.resizeAbortRetries = attempt;
              continue;
            }
            this.clearPendingNavigationState();
            return;
          }
          this.clearPendingNavigationState();
          throw error;
        } finally {
          releaseTurnStep();
          if (this.isCurrentLocationOperation(generation)) {
            this.navigationQueuePending = false;
          }
        }
        if (!this.isCurrentLocationOperation(generation)) return;
        const abortedDuringStep = viewAbortAfterTurnStep !== viewAbortBeforeTurnStep;
        if (
          this.resizeRevision !== resizeRevisionBefore &&
          (!hadViewsAtTurnStart || !hasViewsAtTurnEnd || abortedDuringStep)
        ) {
          if (attempt < MAX_RESIZE_ABORT_RETRIES) {
            attempt += 1;
            this.resizeAbortRetries = attempt;
            continue;
          }
          this.clearPendingNavigationState();
          return;
        }
        return;
      }
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      if (this.retryableNavigationGeneration === generation) {
        this.retryableNavigationGeneration = null;
      }
      if (this.isCurrentLocationOperation(generation)) {
        this.activePageTurnDirection = null;
        this.activePageTurnStartHref = null;
        this.activePageTurnTargetHref = null;
      }
    }
  }

  private abortInFlightViews(): void {
    for (const abort of [...this.pendingViewWaits]) {
      abort();
    }
    this.pendingViewWaits.clear();
  }

  private clearPendingNavigationState(): void {
    this.userNavigationPending = false;
    this.userNavigationStartCfi = null;
    this.userNavigationStartPageIndex = null;
    this.pendingTurnDirection = null;
    this.activeDisplayTarget = null;
  }

  private beginLocationOperation(userNavigation: boolean): number {
    this.cancelPendingSelections();
    const previousPendingStartCfi = this.userNavigationPending ? this.userNavigationStartCfi : null;
    const previousPendingStartPageIndex = this.userNavigationPending
      ? this.userNavigationStartPageIndex
      : null;
    this.locationGeneration += 1;
    this.abortInFlightViews();
    this.activeAbortableDisplayCount = 0;
    this.retryableNavigationGeneration = null;
    this.activeNavigationGeneration = null;
    this.resizeAbortRetries = 0;
    this.navigationQueuePending = false;
    this.userNavigationPending = userNavigation;
    this.userNavigationOrigin = userNavigation ? 'navigation' : 'restore';
    this.userNavigationStartResizeRevision = this.resizeRevision;
    this.pendingTurnDirection = null;
    this.pendingLinkReturnTarget = null;
    this.pendingLinkTarget = null;
    this.activePageTurnDirection = null;
    this.activePageTurnStartHref = null;
    this.activePageTurnTargetHref = null;
    this.reflowAnchorCfi = null;
    this.activeDisplayTarget = null;
    this.userNavigationStartCfi = userNavigation
      ? (this.current?.start.cfi ??
        this.rendition?.location?.start.cfi ??
        this.readLiveLocationStart()?.cfi ??
        previousPendingStartCfi ??
        null)
      : null;
    const startDisplayed = (
      this.current?.start ?? (this.rendition?.location?.start as Location['start'] | undefined)
    )?.displayed;
    this.userNavigationStartPageIndex = userNavigation
      ? startDisplayed
        ? this.pageIndex(startDisplayed.page ?? 1, startDisplayed.total ?? 1)
        : previousPendingStartPageIndex
      : null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(href?: string): void {
    const start =
      this.current?.start ?? this.rendition?.location?.start ?? this.readLiveLocationStart();
    if (!start?.cfi) return;
    this.cancelPendingSelections();
    const startHref = start.href ?? '';
    this.locationGeneration += 1;
    this.abortInFlightViews();
    this.activeAbortableDisplayCount = 0;
    this.retryableNavigationGeneration = null;
    this.activeNavigationGeneration = null;
    this.resizeAbortRetries = 0;
    this.navigationQueuePending = false;
    this.userNavigationPending = true;
    this.userNavigationStartCfi = start.cfi;
    const startDisplayed = (start as Partial<Location['start']>).displayed;
    this.userNavigationStartPageIndex = startDisplayed
      ? this.pageIndex(startDisplayed.page ?? 1, startDisplayed.total ?? 1)
      : this.lastReportedPageIndex;
    this.userNavigationOrigin = 'link';
    this.userNavigationStartResizeRevision = this.resizeRevision;
    this.pendingTurnDirection = null;
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: startHref };
    const trimmed = href?.trim() ?? '';
    this.pendingLinkTarget = trimmed
      ? resolveDisplayHref(
          trimmed,
          startHref || this.navigationBasePath(),
          this.getSpine().hrefs,
          startHref,
        )
      : null;
    this.activePageTurnDirection = null;
    this.activePageTurnStartHref = null;
    this.activePageTurnTargetHref = null;
    this.reflowAnchorCfi = null;
    this.activeDisplayTarget = null;
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private preserveCfi(cfi: string, generation: number): void {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || this.userNavigationPending) {
      return;
    }
    this.reflowRenderedViews();
    void this.runAbortableDisplayOperation(() => rendition.display(cfi))
      .then(() => {
        if (this.isCurrentLocationOperation(generation)) {
          this.syncActiveHighlights(false);
          this.renderHighlightPanes();
          this.scheduleHighlightPaneRender();
        }
      })
      .catch(() => {
        // The current passage may disappear while a reflow is being applied.
      });
  }

  private getRenderedViews(): ExpandableView[] {
    const internal = this.rendition as unknown as ExpandableRendition | null;
    if (!internal) return [];
    const rawViews =
      typeof internal.views === 'function' ? internal.views() : internal.manager?.views;
    if (!rawViews) return [];
    const collected: ExpandableView[] = [];
    if (typeof (rawViews as RenditionViewCollection).forEach === 'function') {
      (rawViews as RenditionViewCollection).forEach!((view) => {
        if (view && typeof view === 'object') collected.push(view);
      });
      return collected;
    }
    if (Symbol.iterator in Object(rawViews)) {
      for (const view of rawViews as Iterable<ExpandableView | undefined>) {
        if (view && typeof view === 'object') collected.push(view);
      }
    }
    return collected;
  }

  private renderHighlightPanes(): void {
    for (const view of this.getRenderedViews()) {
      if (view.displayed !== false) {
        view.pane?.render?.();
      }
    }
  }

  private scheduleHighlightPaneRender(): void {
    if (this.highlightRenderFrame !== null || typeof requestAnimationFrame !== 'function') {
      return;
    }
    const views = this.getRenderedViews().filter((view) => view.displayed !== false);
    if (this.highlightsBySection.size === 0 && !views.some((view) => Boolean(view.pane))) {
      return;
    }
    this.highlightRenderFrame = requestAnimationFrame(() => {
      this.highlightRenderFrame = null;
      if (!this.rendition) return;
      this.syncActiveHighlights(false);
      this.renderHighlightPanes();
    });
  }

  private reflowRenderedViews(): void {
    const internal = this.rendition as unknown as ExpandableRendition | null;
    if (!internal) return;
    const manager = internal.manager;
    const activeViews = this.getRenderedViews().filter((view) => view.displayed !== false);
    let setLayoutCalled = false;
    const wrappedViews = new Map<ExpandableView, (layout: unknown) => void>();
    for (const view of activeViews) {
      if (typeof view.setLayout === 'function') {
        const originalSetLayout = view.setLayout;
        wrappedViews.set(view, originalSetLayout);
        view.setLayout = (layout: unknown) => {
          setLayoutCalled = true;
          originalSetLayout.call(view, layout);
        };
      }
    }
    for (const view of activeViews) {
      this.resizingViews.add(view as unknown as EpubHighlightView);
    }
    try {
      if (
        typeof manager?.updateLayout === 'function' &&
        (activeViews.length > 0 || Boolean(manager.stage))
      ) {
        manager.updateLayout();
      }
    } finally {
      for (const view of activeViews) {
        this.resizingViews.delete(view as unknown as EpubHighlightView);
      }
      for (const [view, originalSetLayout] of wrappedViews) {
        view.setLayout = originalSetLayout;
      }
    }
    const layout = manager?.layout ?? internal._layout;
    const syncedHighlightViews = new Set<EpubHighlightView>();
    for (const view of activeViews) {
      const highlightView = view as unknown as EpubHighlightView;
      syncedHighlightViews.add(highlightView);
      if (!setLayoutCalled) {
        if (layout !== undefined && typeof view.setLayout === 'function') {
          this.resizingViews.add(highlightView);
          try {
            try {
              (view.contents as unknown as ExpandableContents | undefined)?.resizeCheck?.();
            } catch {
              // Contents.resizeCheck can throw when a document is unloading or lacks Range layout metrics.
            }
            view.setLayout(layout);
            view.pane?.render?.();
          } finally {
            this.resizingViews.delete(highlightView);
          }
          const highlightState = this.activeViews.get(highlightView);
          if (highlightState && this.isViewAlive(highlightView)) {
            this.syncViewHighlights(highlightView, highlightState, false);
          }
        } else {
          this.expandStyledView(view);
        }
      } else {
        view.pane?.render?.();
        const highlightState = this.activeViews.get(highlightView);
        if (highlightState && this.isViewAlive(highlightView)) {
          this.syncViewHighlights(highlightView, highlightState, true);
        }
      }
    }
    for (const [view, state] of [...this.activeViews.entries()]) {
      if (syncedHighlightViews.has(view)) continue;
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      this.syncViewHighlights(view, state, true);
    }
    this.scheduleHighlightPaneRender();
  }

  private readLiveLocationStart(): { cfi?: string; href?: string } | null {
    const internal = this.rendition as unknown as ExpandableRendition | null;
    if (typeof internal?.currentLocation !== 'function') return null;
    try {
      const live = internal.currentLocation() as
        { start?: { cfi?: unknown; href?: unknown } } | undefined;
      const cfi =
        typeof live?.start?.cfi === 'string' && live.start.cfi ? live.start.cfi : undefined;
      const href =
        typeof live?.start?.href === 'string' && live.start.href ? live.start.href : undefined;
      if (cfi || href) {
        return { ...(cfi ? { cfi } : {}), ...(href ? { href } : {}) };
      }
    } catch {
      // Views may not be ready to compute a live location yet.
    }
    return null;
  }

  private readLiveLocationTarget(): string | null {
    const start = this.readLiveLocationStart();
    return start?.cfi ?? start?.href ?? null;
  }

  private isRetryableNavigationActive(): boolean {
    return (
      this.retryableNavigationGeneration === this.locationGeneration &&
      this.resizeAbortRetries < MAX_RESIZE_ABORT_RETRIES
    );
  }

  private hasInFlightDisplayToAbort(): boolean {
    if (this.activeInitialDisplay) {
      return true;
    }
    if (
      (this.activeAbortableDisplayCount > 0 ||
        (this.activePageTurnCount > 0 && this.pendingViewWaits.size > 0)) &&
      !this.isRetryableNavigationActive()
    ) {
      const internal = this.rendition as unknown as ExpandableRendition | null;
      return this.pendingViewWaits.size > 0 || !internal || !('q' in internal);
    }
    return false;
  }

  private resolveResizeTarget(): string | null {
    if (this.hasInFlightDisplayToAbort()) {
      const renditionCfi = this.rendition?.location?.start?.cfi ?? null;
      if (this.reflowAnchorCfi && renditionCfi && this.reflowAnchorCfi !== renditionCfi) {
        return this.reflowAnchorCfi;
      }
      return null;
    }
    if (
      (this.activePageTurnCount > 0 && this.pendingViewWaits.size > 0) ||
      (this.navigationQueuePending && this.activePageTurnTargetHref !== null)
    ) {
      if (this.activePageTurnDirection === 'next' && this.activePageTurnTargetHref) {
        return this.activePageTurnTargetHref;
      }
      if (
        this.activePageTurnDirection === 'previous' &&
        this.activePageTurnTargetHref &&
        this.activePageTurnStartHref
      ) {
        return this.activePageTurnStartHref;
      }
      const renditionCfi = this.rendition?.location?.start?.cfi ?? null;
      return this.userNavigationStartCfi && this.userNavigationStartCfi !== renditionCfi
        ? this.userNavigationStartCfi
        : null;
    }
    if (this.activeDisplayTarget) return this.activeDisplayTarget;
    if (this.userNavigationPending || this.userNavigationOrigin === 'link') {
      const liveTarget = this.readLiveLocationTarget();
      if (
        liveTarget &&
        (this.userNavigationOrigin !== 'link' || liveTarget !== this.userNavigationStartCfi)
      ) {
        return liveTarget;
      }
      if (this.pendingLinkTarget) return this.pendingLinkTarget;
      if (liveTarget) return liveTarget;
    }
    if (this.reflowAnchorCfi) return this.reflowAnchorCfi;
    const currentCfi = this.current?.start.cfi ?? null;
    const renditionCfi = this.rendition?.location?.start?.cfi ?? null;
    if (currentCfi && currentCfi !== renditionCfi) {
      return currentCfi;
    }
    return null;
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
    for (const view of this.getRenderedViews()) {
      if (view.displayed !== false) {
        apply(view.contents?.document);
      }
    }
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
