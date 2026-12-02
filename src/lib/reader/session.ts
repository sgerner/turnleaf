import ePub, { type Book, type Contents, type Location, type Rendition } from 'epubjs';
import type { RenditionOptions } from 'epubjs/types/rendition';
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
  id?: string | null;
  idref?: string | null;
  cfiBase?: string;
  href: string;
  index: number;
  document?: Document | undefined;
  contents?: unknown;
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
    | ((section?: { index?: number; href?: string }, view?: EpubHighlightView) => void)
    | null = null;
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
    onHighlightResolution?: (resolution: ReaderHighlightResolution) => void,
  ): Promise<void> {
    this.viewportTarget = target;
    this.onHighlightResolution = onHighlightResolution ?? null;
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
      const startCfi = this.userNavigationStartCfi ?? this.current?.start.cfi ?? null;
      const isUserNavigation =
        this.userNavigationPending &&
        (startCfi ? startCfi !== location.start.cfi : !this.reflowPending);
      const origin = isUserNavigation ? this.userNavigationOrigin : 'restore';
      const returnTarget = origin === 'link' ? this.pendingLinkReturnTarget : null;
      if (startCfi !== location.start.cfi) {
        this.cancelPendingSelections();
        onSelection?.(null);
      }
      this.current = location;
      this.pendingAbortRestoreCfi = null;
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
    this.contentClick = (event, contents) => {
      const eventTarget = event.target as Element | null;
      const selection = contents.window.getSelection();
      if (selection && !selection.isCollapsed) return;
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
      const position =
        (frame.getBoundingClientRect().left + event.clientX - viewport.left) / viewport.width;
      onTap(position < 0.33 ? 'previous' : position > 0.67 ? 'next' : 'center');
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
    this.syncViewportSize(target);
    if (cfi) {
      const status = await this.displaySavedCfi(cfi, restoreGeneration);
      if (status !== 'missing') return;
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    }
    if (serverXPath) {
      const status = await this.displayXPath(serverXPath, restoreGeneration);
      if (status !== 'missing') return;
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    }
    if (serverPercentage && serverPercentage > 0) {
      const status = await this.displayPercentage(serverPercentage, restoreGeneration);
      if (status !== 'missing') return;
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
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
    await this.navigatePage(() => this.rendition!.next());
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.navigatePage(() => this.rendition!.prev());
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
      this.syncThemeCss(nextCss);
    }
    this.syncHighlightUnderlayStacking();
    if (!layoutChanged) {
      if (highlightsNeedUpdate) {
        this.syncActiveHighlights(false);
      }
      return;
    }
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi || this.userNavigationPending) {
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
    this.abortInFlightDisplay();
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
    this.viewportTarget = null;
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
    this.contentClick = null;
    this.keyboardNavigation = null;
    this.onLocation = null;
    this.onHighlightResolution = null;
    this.current = null;
    this.userNavigationPending = false;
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
        | EpubHighlightView[]
        | { forEach?: (callback: (view: EpubHighlightView) => void) => void };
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
      await this.harden(contents);
      if (!this.isContentsAlive(contents)) return;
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
    const manager = expandableRendition.manager;
    if (!manager) return;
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

    doc.addEventListener('focusin', handleFocusIn);
    this.addContentCleanup(contents, () => {
      doc.removeEventListener('focusin', handleFocusIn);
      if (doc.querySelectorAll) {
        for (const link of doc.querySelectorAll<HTMLElement>(`[${SAVED_TABINDEX_ATTR}]`)) {
          this.restoreSavedTabIndex(link);
        }
      }
    });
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

  private isRenditionStageReady(): boolean {
    if (!this.rendition) return false;
    const expandable = this.rendition as unknown as ExpandableRendition;
    return !expandable.manager ? !('q' in expandable) : expandable.manager.rendered !== false;
  }

  private syncViewportSize(target: HTMLElement): void {
    if (!this.rendition || !this.isRenditionStageReady()) return;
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
    this.applyViewportResize(width, height);
  }

  private applyViewportResize(width: number, height: number): void {
    if (!this.rendition) return;
    const managerWithStageSize = (
      this.rendition as { manager?: { _stageSize?: { width?: number; height?: number } } }
    ).manager;
    const previousStageSize = managerWithStageSize?._stageSize
      ? { ...managerWithStageSize._stageSize }
      : undefined;
    this.viewportSize = { width, height };
    this.resizeRevision += 1;
    if (this.inFlightDisplayCount > 0) {
      this.abortInFlightDisplay();
      if (
        this.current &&
        (this.rendition.location?.start?.cfi ?? null) !== this.current.start.cfi
      ) {
        (this.rendition as { location?: Location }).location = this.current;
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
    }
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

  private observeViewport(target: HTMLElement): void {
    const initial = target.getBoundingClientRect();
    this.viewportSize = { width: Math.floor(initial.width), height: Math.floor(initial.height) };
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !this.isRenditionStageReady()) return;
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (!width || !height) return;
      if (this.viewportSize?.width === width && this.viewportSize.height === height) return;
      this.applyViewportResize(width, height);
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
        this.userNavigationStartCfi = null;
        this.userNavigationOrigin = 'navigation';
        this.pendingLinkReturnTarget = null;
        const restoreCfi = this.pendingAbortRestoreCfi;
        if (restoreCfi && !this.destroying && this.rendition) {
          const hasViewsFn =
            typeof (this.rendition as unknown as ExpandableRendition).views === 'function';
          const viewsEmpty = hasViewsFn && this.getRenderedViews().length === 0;
          const managerCfi = viewsEmpty ? null : this.getManagerStartCfi();
          if (viewsEmpty || (managerCfi !== null && managerCfi !== restoreCfi)) {
            this.preserveCfi(restoreCfi, generation, true);
          }
        }
      }
      return result;
    } catch (error) {
      if (isAborted() || isAbortedViewDisplayError(error)) {
        if (this.isCurrentLocationOperation(generation)) {
          this.userNavigationPending = false;
          this.userNavigationStartCfi = null;
        }
        return onAborted();
      }
      if (userNavigation && this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      this.inFlightDisplayCount = Math.max(0, this.inFlightDisplayCount - 1);
      if (this.activeDisplayAbort === controller) {
        this.activeDisplayAbort = null;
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
                if (opState.isAborted()) {
                  return undefined;
                }
                displayTaskStarted = true;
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
      return this.isCurrentLocationOperation(generation) && !signal?.aborted
        ? 'missing'
        : 'aborted';
    }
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
        isAborted: () => turnCancelled || this.destroying || this.rendition !== rendition,
        shouldSuppressReportLocation: () =>
          turnTaskStarted &&
          (turnCancelled ||
            this.destroying ||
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
      this.pendingPageTurnCancels.add(cancelTurn);
      try {
        await this.runDisplayOperation(async () => {
          turnQueueList = this.getRenditionQueueList(rendition);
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
          }
          await turnPromise;
        });
      } finally {
        this.pendingPageTurnCancels.delete(cancelTurn);
      }
    } catch (error) {
      if (isAbortedViewDisplayError(error) && !this.isCurrentLocationOperation(generation)) {
        return;
      }
      if (this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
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
    const currentStart = userNavigation ? this.getCurrentLocationStart() : null;
    if (userNavigation) {
      this.initialDisplayTarget = null;
    }
    this.userNavigationPending = userNavigation;
    this.userNavigationOrigin = userNavigation ? 'navigation' : 'restore';
    this.pendingLinkReturnTarget = null;
    this.userNavigationStartCfi = currentStart?.cfi ?? null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    const start = this.getCurrentLocationStart();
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
    this.userNavigationStartCfi = start.cfi;
    this.userNavigationOrigin = 'link';
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: start.href };
    previousAbort?.abort();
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
