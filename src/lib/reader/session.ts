import ePub, { type Book, type Contents, type Location, type Rendition } from 'epubjs';
import type { RenditionOptions } from 'epubjs/types/rendition';
import { activeElement } from '../a11y/modal-focus';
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

export interface ReaderIllustration {
  src: string;
  alt: string;
  caption: string;
  naturalWidth: number;
  naturalHeight: number;
  revokeOnClose: boolean;
}

export type ReaderKeyboardAction = 'next' | 'previous' | 'clear-selection' | null;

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
  width?: (() => unknown) | undefined;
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
    const url = new URL(value, resolveDocumentBaseUri(document, fallbackWindow));
    if (['blob:', 'file:', 'capacitor:', 'ionic:'].includes(url.protocol)) return true;
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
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
  private keyboardNavigation: ((event: KeyboardEvent) => void) | null = null;
  private current: Location | null = null;
  private spine: {
    sections: SpineSection[];
    indexes: Map<string, number>;
    hrefs: Map<string, string>;
  } | null = null;
  private locationGeneration = 0;
  private userNavigationPending = false;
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
  private viewportTarget: HTMLElement | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private aligningFocusTarget: Element | null = null;
  private renderedListener: ((section?: unknown, view?: ExpandableView) => void) | null = null;
  private resizedListener: (() => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private highlightCfis = new Set<string>();
  private appliedThemeKey: string | null = null;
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
    onIllustration?: (illustration: ReaderIllustration, opener: HTMLElement | null) => void,
  ): Promise<void> {
    this.viewportTarget = target;
    this.onIllustration = onIllustration ?? null;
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
    this.rendition.hooks.content.register((contents: Contents) => this.prepareContents(contents));
    if (!this.unloadedHookRegistered && this.rendition.hooks.unloaded?.register) {
      this.unloadedHookRegistered = true;
      this.rendition.hooks.unloaded.register((view: { contents?: Contents } | undefined) => {
        if (view?.contents) this.cleanupContents(view.contents);
      });
    }
    if (onSelection) {
      this.rendition.hooks.content.register((contents: Contents) => {
        this.registerContentFocusAndLinks(contents);
        let tabKeyActive = false;
        let blurredByTab = false;
        let tabResetTimer: ReturnType<typeof setTimeout> | null = null;

        const clearTabTimer = () => {
          if (tabResetTimer !== null) {
            clearTimeout(tabResetTimer);
            tabResetTimer = null;
          }
        };
        const handleKeydown = (event: KeyboardEvent) => {
          if (event.key === 'Tab') {
            tabKeyActive = true;
            clearTabTimer();
            tabResetTimer = setTimeout(() => {
              tabResetTimer = null;
              tabKeyActive = false;
            }, 0);
          } else {
            clearTabTimer();
            tabKeyActive = false;
            blurredByTab = false;
          }
        };
        const handleWindowBlur = () => {
          if (tabKeyActive) blurredByTab = true;
        };
        const handleFocusOut = (event: FocusEvent) => {
          if (tabKeyActive && !event.relatedTarget) blurredByTab = true;
        };
        const clearBlurGuard = () => {
          clearTabTimer();
          tabKeyActive = false;
          blurredByTab = false;
        };
        const handler = () => {
          const selection = contents.window.getSelection();
          const hasRange = Boolean(selection && !selection.isCollapsed && selection.rangeCount);
          const text = hasRange ? normalizePassageText(selection!.toString()) : '';
          if (!hasRange || !text) {
            const frame = contents.window.frameElement as HTMLElement | null | undefined;
            const frameLostFocus = frame
              ? frame.ownerDocument.activeElement !== frame
              : typeof contents.document.hasFocus === 'function'
                ? !contents.document.hasFocus()
                : false;
            if (blurredByTab || (tabKeyActive && frameLostFocus)) {
              return;
            }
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
        contents.document.addEventListener('keydown', handleKeydown, true);
        contents.document.addEventListener('focusout', handleFocusOut);
        contents.document.addEventListener('focusin', clearBlurGuard);
        contents.document.addEventListener('pointerdown', clearBlurGuard);
        contents.document.addEventListener('mousedown', clearBlurGuard);
        contents.document.addEventListener('selectionchange', handler);
        contents.window.addEventListener?.('blur', handleWindowBlur);
        contents.window.addEventListener?.('focus', clearBlurGuard);
        this.addContentCleanup(contents, () => {
          clearTabTimer();
          contents.document.removeEventListener('keydown', handleKeydown, true);
          contents.document.removeEventListener('focusout', handleFocusOut);
          contents.document.removeEventListener('focusin', clearBlurGuard);
          contents.document.removeEventListener('pointerdown', clearBlurGuard);
          contents.document.removeEventListener('mousedown', clearBlurGuard);
          contents.document.removeEventListener('selectionchange', handler);
          contents.window.removeEventListener?.('blur', handleWindowBlur);
          contents.window.removeEventListener?.('focus', clearBlurGuard);
        });
      });
    }
    this.onLocation = onLocation;
    this.relocated = (location) => {
      const prevStart = this.current?.start ?? null;
      const startCfi = this.userNavigationStartCfi ?? prevStart?.cfi ?? null;
      const isUserNavigation =
        this.userNavigationPending &&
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
      if (startCfi !== location.start.cfi) onSelection?.(null);
      this.current = location;
      this.initialDisplayTarget = null;
      if (isUserNavigation || this.userNavigationOrigin === 'link') {
        this.userNavigationPending = false;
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
    this.renderedListener = (_section, view) => {
      this.syncViewExpansion(view);
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncHighlightUnderlayStacking();
      this.syncVisibleColumnLinks();
    };
    this.resizedListener = () => {
      this.resizeRevision += 1;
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
    this.rendition.on('resized', this.resizedListener);
    this.contentClick = (event, contents) => {
      const gestureMoved = this.pointerGesture?.moved ?? false;
      this.pointerGesture = null;
      const selection = contents.window.getSelection();
      if (selection && !selection.isCollapsed) return;
      if (gestureMoved || Date.now() - this.lastContentScrollAt < RECENT_SCROLL_GUARD_MS) {
        return;
      }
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
        eventTarget?.closest?.('button, input, select, textarea, [contenteditable="true"]')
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
      const position =
        (frame.getBoundingClientRect().left + event.clientX - viewport.left) / viewport.width;
      const zone = position < 0.33 ? 'previous' : position > 0.67 ? 'next' : 'center';
      if (zone !== 'center') this.illustrationGeneration += 1;
      onTap(zone);
    };
    this.rendition.on('click', this.contentClick);
    if (onKeyboardNavigation) {
      this.keyboardNavigation = onKeyboardNavigation;
      this.rendition.on('keydown', this.keyboardNavigation);
    }
    this.applyAppearance(appearance);
    const restoreGeneration = this.beginLocationOperation(false);
    await this.rendition.started;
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
    await this.navigate(() => this.rendition!.next());
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigate(() => this.rendition!.prev());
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

  updateHighlights(annotations: Array<{ cfi: string }>): void {
    const rendition = this.rendition;
    if (!rendition) return;

    const palette = this.resolvePalette(this.appearance?.mode ?? 'light');
    const highlightStyles = { ...palette.highlight };
    const styleKey = JSON.stringify(highlightStyles);
    const styleChanged = this.highlightStyleKey !== null && this.highlightStyleKey !== styleKey;

    const next = new Set(annotations.map((annotation) => annotation.cfi));
    for (const cfi of this.highlightCfis) {
      if (!next.has(cfi) || styleChanged) this.removeHighlightAnnotation(rendition, cfi);
    }

    const applied = new Set<string>();
    for (const cfi of next) {
      if (!styleChanged && this.highlightCfis.has(cfi)) {
        applied.add(cfi);
        continue;
      }
      try {
        rendition.annotations.highlight(cfi, {}, undefined, 'turnleaf-highlight', highlightStyles);
        applied.add(cfi);
      } catch {
        // A saved CFI can stop matching after an EPUB is replaced or changed.
      }
    }
    this.highlightCfis = applied;
    this.highlightStyleKey = applied.size > 0 ? styleKey : null;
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
      this.highlightCfis.size > 0 &&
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
    if (highlightsNeedUpdate) {
      this.updateHighlights([...this.highlightCfis].map((cfi) => ({ cfi })));
    }
    this.syncHighlightUnderlayStacking();
    if (!layoutChanged) return;
    this.syncVisibleColumnLinks();
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi) {
      this.expandActiveViews(rendition);
      return;
    }
    if (this.userNavigationPending) {
      this.expandActiveViews(rendition);
      this.reflowPending = true;
      return;
    }
    this.preserveCfi(cfi, this.locationGeneration);
  }

  destroy(): void {
    this.locationGeneration += 1;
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
    if (this.rendition && this.resizedListener) this.rendition.off('resized', this.resizedListener);
    if (this.rendition && this.contentClick) this.rendition.off('click', this.contentClick);
    if (this.rendition && this.keyboardNavigation)
      this.rendition.off('keydown', this.keyboardNavigation);
    this.rendition?.destroy();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.viewportTarget = null;
    this.lockedScrollLeft = 0;
    this.displayOperationCount = 0;
    this.resizeRevision = 0;
    this.activeInitialDisplay = false;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.unloadedHookRegistered = false;
    this.rendition = null;
    this.relocated = null;
    this.renderedListener = null;
    this.resizedListener = null;
    this.contentClick = null;
    this.keyboardNavigation = null;
    this.onLocation = null;
    this.current = null;
    this.userNavigationStartCfi = null;
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.highlightCfis.clear();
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

  private async prepareContents(contents: Contents): Promise<void> {
    const readiness = this.getContentReadiness(contents);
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
        this.illustrationGeneration += 1;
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
        if (view.contents) this.cleanupContents(view.contents);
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
    (view.contents as unknown as ExpandableContents).resizeCheck?.();
    view.expand?.();
    view.pane?.render?.();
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
      if (distance > POINTER_DRAG_THRESHOLD_PX) {
        this.pointerGesture.moved = true;
      }
    };
    const handleContentScroll = () => {
      this.lastContentScrollAt = Date.now();
      this.syncVisibleColumnLinks();
    };

    doc.addEventListener('focusin', handleFocusIn);
    doc.addEventListener('pointerdown', handlePointerDown, { passive: true });
    doc.addEventListener('pointermove', handlePointerMove, { passive: true });
    doc.addEventListener('scroll', handleContentScroll, { capture: true, passive: true });
    this.addContentCleanup(contents, () => {
      doc.removeEventListener('focusin', handleFocusIn);
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('pointermove', handlePointerMove);
      doc.removeEventListener('scroll', handleContentScroll, true);
      if (doc.querySelectorAll) {
        for (const link of doc.querySelectorAll<HTMLElement>(`[${SAVED_TABINDEX_ATTR}]`)) {
          this.restoreSavedTabIndex(link);
        }
      }
    });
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

  private syncViewExpansion(view?: ExpandableView): void {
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
      if (this.viewportSize?.width === width && this.viewportSize.height === height) return;
      this.viewportSize = { width, height };
      this.resizeRevision += 1;
      this.displayOperationCount += 1;
      try {
        this.rendition.resize(width, height);
      } finally {
        const container = this.bindEpubContainer();
        if (container) this.lockedScrollLeft = container.scrollLeft;
        this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
        this.syncVisibleColumnLinks();
      }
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

  private async navigate(display: () => Promise<unknown>): Promise<void> {
    const generation = this.beginLocationOperation(true);
    try {
      await this.runDisplayOperation(display);
    } catch (error) {
      if (this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
    }
  }

  private beginLocationOperation(userNavigation: boolean): number {
    this.locationGeneration += 1;
    this.illustrationGeneration += 1;
    this.userNavigationPending = userNavigation;
    this.userNavigationOrigin = userNavigation ? 'navigation' : 'restore';
    this.pendingLinkReturnTarget = null;
    this.userNavigationStartCfi = userNavigation
      ? (this.current?.start.cfi ?? this.rendition?.location?.start.cfi ?? null)
      : null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    this.illustrationGeneration += 1;
    const start = this.current?.start ?? this.rendition?.location?.start;
    if (!start) return;
    this.locationGeneration += 1;
    this.userNavigationPending = true;
    this.userNavigationStartCfi = start.cfi;
    this.userNavigationOrigin = 'link';
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: start.href };
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private preserveCfi(cfi: string, generation: number): void {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || this.userNavigationPending) {
      return;
    }
    this.expandActiveViews(rendition);
    void this.runDisplayOperation(() => rendition.display(cfi)).catch(() => {
      // The current passage may disappear while a reflow is being applied.
    });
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
      `html { background: transparent !important; background-color: transparent !important; color-scheme: ${value.mode}; box-sizing: border-box; }`,
      `body { color: ${palette.text} !important; background: transparent !important; background-color: transparent !important; font-family: ${family} !important; font-size: ${value.fontSize}px !important; line-height: ${value.lineHeight} !important; text-align: ${bodyTextAlign}; padding: 0.5rem 0 ${value.bottomMargin}px 0 !important; box-sizing: border-box; }`,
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

  private removeHighlightAnnotation(rendition: Rendition, cfi: string): void {
    rendition.annotations.remove(cfi, 'highlight');
    const store = rendition.annotations as typeof rendition.annotations & {
      _annotationsBySectionIndex?: Record<string, string[]>;
    };
    if (!store._annotationsBySectionIndex) return;
    const hash = encodeURI(`${cfi}highlight`);
    for (const key of Object.keys(store._annotationsBySectionIndex)) {
      const existing = store._annotationsBySectionIndex[key];
      if (existing) {
        store._annotationsBySectionIndex[key] = existing.filter((entry) => entry !== hash);
      }
    }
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
