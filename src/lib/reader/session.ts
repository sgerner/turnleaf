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

interface SerializableSpineSection {
  output?: string;
  url?: string;
}

type SpineSerializeCallback = (
  output: string,
  section: SerializableSpineSection,
) => Promise<void> | void;

interface EpubSerializeHookRegistry {
  register?: (callback: SpineSerializeCallback) => void;
  deregister?: (callback: SpineSerializeCallback) => void;
  trigger?: (output: string, section: SerializableSpineSection) => Promise<unknown> | unknown;
  list?: () => unknown;
}

type EpubQueueRendition = Rendition & {
  q?: {
    enqueue?: <T>(cb: () => T | Promise<T>) => Promise<T>;
    clear?: () => void;
    stop?: () => void;
  };
  manager?: {
    views?: { length?: number };
    next?: () => Promise<unknown> | unknown;
    prev?: () => Promise<unknown> | unknown;
    currentLocation?: () => unknown;
  };
  located?: (location: unknown) => Location | undefined;
  reportLocation?: () => Promise<unknown> | unknown;
};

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
const SANITIZER_HOOK_ERROR = 'TurnleafSanitizerHookError';

function createAbortedViewDisplayError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = ABORTED_VIEW_DISPLAY;
  return error;
}

function isAbortedViewDisplayError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_VIEW_DISPLAY;
}

function createSanitizerHookError(message: string): Error {
  const error = new Error(message);
  error.name = SANITIZER_HOOK_ERROR;
  return error;
}

function isSanitizerHookError(error: unknown): boolean {
  return error instanceof Error && error.name === SANITIZER_HOOK_ERROR;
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
const SANITIZED_HEAD_ATTR = 'data-turnleaf-sanitized';
const TURNLEAF_STYLE_ATTR = 'data-turnleaf-style';
const VIEWPORT_RECT_EPSILON = 0.5;
const appCreatedThemeStyles = new WeakSet<HTMLStyleElement>();
const installedViewManagers = new WeakSet<object>();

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
  return stripImportantColorDeclarations(withoutUnsafeUrls).replace(/<\/(?=style)/gi, '<\\/');
}

function isLocalBaseUrl(url: URL): boolean {
  if (['blob:', 'file:', 'capacitor:', 'ionic:'].includes(url.protocol)) return true;
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function resolveDocumentBaseUrl(document: Document): string {
  const baseHref = document
    .querySelector<HTMLBaseElement>('head > base[href]')
    ?.getAttribute('href');
  if (baseHref) {
    try {
      const candidate = new URL(baseHref, document.baseURI);
      if (isLocalBaseUrl(candidate)) return candidate.href;
    } catch {
      // Fall through to document.baseURI.
    }
  }
  return document.baseURI;
}

function isLocalContentUrl(value: string, document: Document): boolean {
  try {
    return isLocalBaseUrl(new URL(value, resolveDocumentBaseUrl(document)));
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

async function loadLocalStylesheet(
  url: URL,
  cache: StylesheetCache,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) throw createAbortedViewDisplayError();
  const key = url.href;
  const existing = cache.get(key);
  if (existing) {
    const cached = await existing;
    if (signal?.aborted) throw createAbortedViewDisplayError();
    return cached;
  }
  const request = (signal ? fetch(url, { signal }) : fetch(url))
    .then(async (response) => (response.ok ? sanitizeCss(await response.text()) : null))
    .catch((error) => {
      if (signal?.aborted) throw createAbortedViewDisplayError();
      void error;
      return null;
    });
  if (cache.size >= 32) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, request);
  try {
    const stylesheet = await request;
    if (stylesheet === null && cache.get(key) === request) cache.delete(key);
    if (signal?.aborted) throw createAbortedViewDisplayError();
    return stylesheet;
  } catch (error) {
    if (cache.get(key) === request) cache.delete(key);
    throw error;
  }
}

function getStylesheetLinks(document: Document): HTMLLinkElement[] {
  return [...document.querySelectorAll<HTMLLinkElement>('link[href]')].filter((link) =>
    (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet'),
  );
}

async function sanitizeStylesheets(
  document: Document,
  cache: StylesheetCache,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createAbortedViewDisplayError();
  const baseUrl = resolveDocumentBaseUrl(document);
  const links = getStylesheetLinks(document);
  await Promise.all(
    links.map(async (link) => {
      const href = link.getAttribute('href') ?? '';
      const style = document.createElement('style');
      link.replaceWith(style);
      const embedded = decodeDataStylesheet(href);
      const stylesheet = embedded
        ? sanitizeCss(embedded)
        : isLocalContentUrl(href, document)
          ? await loadLocalStylesheet(new URL(href, baseUrl), cache, signal)
          : null;
      if (signal?.aborted) throw createAbortedViewDisplayError();
      if (stylesheet) style.textContent = stylesheet;
      else style.remove();
    }),
  );
}

function ensureDocumentHead(document: Document): HTMLElement {
  return (
    document.head ??
    document.querySelector<HTMLElement>('head') ??
    document.documentElement.insertBefore(
      document.createElement('head'),
      document.documentElement.firstChild,
    )
  );
}

function installEpubContentPolicy(document: Document): void {
  const head = ensureDocumentHead(document);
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

function parseSerializedChapterDocument(markup: string): Document {
  const parser = new DOMParser();
  const xmlDocument = parser.parseFromString(markup, 'application/xhtml+xml');
  if (
    !xmlDocument.querySelector('parsererror') &&
    xmlDocument.documentElement?.namespaceURI === 'http://www.w3.org/1999/xhtml'
  ) {
    const htmlDocument = parser.parseFromString(
      '<!DOCTYPE html><html><head></head><body></body></html>',
      'text/html',
    );
    htmlDocument.replaceChild(
      htmlDocument.importNode(xmlDocument.documentElement, true),
      htmlDocument.documentElement,
    );
    return htmlDocument;
  }
  return parser.parseFromString(markup, 'text/html');
}

function createSanitizedHeadToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `turnleaf-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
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
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createAbortedViewDisplayError();
  document.querySelectorAll('base').forEach((base) => {
    const href = base.getAttribute('href') ?? '';
    if (!isSafeBaseReference(href, document)) {
      base.remove();
      return;
    }
    for (const attribute of [...base.attributes]) {
      if (attribute.name.toLowerCase() !== 'href') {
        base.removeAttribute(attribute.name);
      }
    }
  });
  document
    .querySelectorAll(
      'script, iframe, object, embed, form, meta[http-equiv], noscript, noembed, noframes, plaintext, xmp, applet, template',
    )
    .forEach((node) => node.remove());

  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    const isAppStyle = appCreatedThemeStyles.has(element as HTMLStyleElement);
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (!isAppStyle && (name === SANITIZED_HEAD_ATTR || name === TURNLEAF_STYLE_ATTR)) {
        element.removeAttribute(attribute.name);
        continue;
      }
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
    if (appCreatedThemeStyles.has(style)) return;
    if (style.getAttribute('id') === TURNLEAF_STYLE_ID) {
      style.removeAttribute('id');
    }
    const current = style.textContent;
    if (!current) return;
    style.textContent = sanitizeCss(current);
  });
  await sanitizeStylesheets(document, stylesheetCache, signal);
  if (signal?.aborted) throw createAbortedViewDisplayError();
  installEpubContentPolicy(document);
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly sanitizedHeadToken = createSanitizedHeadToken();
  private readonly documentThemeStyles = new WeakMap<Document, HTMLStyleElement>();
  private readonly contentReadiness = new WeakMap<Contents, ContentReadiness>();
  private readonly pendingViewWaits = new Set<() => void>();
  private readonly pendingTeardownSettles = new Set<() => void>();
  private teardownController = new AbortController();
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
  private themeAppliedToRendition = false;
  private serializeHook: SpineSerializeCallback | null = null;
  private bookOpenedSettled = false;
  private destroyed = false;
  private highlightStyleKey: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private viewportTarget: HTMLElement | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private readonly pendingUserNavigations = new Set<symbol>();
  private hasRelocatedInUserNavigationChain = false;
  private queuedPageSteps = 0;
  private hasIssuedDisplay = false;
  private lastDisplayTarget: string | undefined = undefined;
  private anchorCfi: string | null = null;
  private preserveExplicitAnchor = false;
  private resizeGeneration = 0;
  private activeResizeWork: Promise<void> | null = null;
  private aligningFocusTarget: Element | null = null;
  private renderedListener: (() => void) | null = null;
  private resizedListener: (() => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private highlightCfis = new Set<string>();
  private appliedThemeKey: string | null = null;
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
    this.destroyed = false;
    this.bookOpenedSettled = false;
    if (this.teardownController.signal.aborted) {
      this.teardownController = new AbortController();
    }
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
    this.installViewExpansion(this.rendition);
    this.bindEpubContainer();
    const bookOpened = (this.book as { opened?: Promise<unknown> }).opened;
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
      const previousCfi = this.current?.start.cfi ?? null;
      const startCfi = this.userNavigationStartCfi ?? previousCfi;
      const isTrailingDuplicateNavigationEcho =
        this.userNavigationPending &&
        this.hasRelocatedInUserNavigationChain &&
        !this.reflowPending &&
        previousCfi !== null &&
        previousCfi === location.start.cfi &&
        this.current?.end?.cfi === location.end?.cfi &&
        this.current?.start.displayed.page === location.start.displayed.page &&
        this.current?.start.displayed.total === location.start.displayed.total;
      if (isTrailingDuplicateNavigationEcho) {
        if (this.pendingUserNavigations.size === 0 && this.queuedPageSteps === 0) {
          this.userNavigationPending = false;
          this.hasRelocatedInUserNavigationChain = false;
          this.userNavigationStartCfi = null;
          this.userNavigationOrigin = 'navigation';
          this.pendingLinkReturnTarget = null;
          this.preserveExplicitAnchor = false;
        }
        return;
      }
      const isUserNavigation =
        this.userNavigationPending &&
        (startCfi ? startCfi !== location.start.cfi : !this.reflowPending);
      const origin = isUserNavigation ? this.userNavigationOrigin : 'restore';
      const returnTarget = origin === 'link' ? this.pendingLinkReturnTarget : null;
      if (startCfi !== location.start.cfi) onSelection?.(null);
      this.current = location;
      this.initialDisplayTarget = null;
      this.lastDisplayTarget = location.start.cfi;
      if (origin !== 'restore') {
        if (!this.preserveExplicitAnchor || !this.anchorCfi) {
          this.anchorCfi = location.start.cfi;
        }
      } else if (!this.anchorCfi) {
        this.anchorCfi = location.start.cfi;
      }
      if (isUserNavigation || this.userNavigationOrigin === 'link') {
        const firstToken = this.pendingUserNavigations.values().next().value;
        if (firstToken !== undefined) {
          this.pendingUserNavigations.delete(firstToken);
        }
        if (this.pendingUserNavigations.size > 0 || this.queuedPageSteps > 0) {
          this.hasRelocatedInUserNavigationChain = true;
          this.userNavigationStartCfi = location.start.cfi;
          if (this.userNavigationOrigin === 'link') {
            this.userNavigationOrigin = 'navigation';
            this.pendingLinkReturnTarget = null;
          }
        } else {
          this.userNavigationPending = false;
          this.hasRelocatedInUserNavigationChain = false;
          this.userNavigationStartCfi = null;
          this.userNavigationOrigin = 'navigation';
          this.pendingLinkReturnTarget = null;
          this.preserveExplicitAnchor = false;
        }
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
    this.renderedListener = () => {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncHighlightUnderlayStacking();
      this.syncVisibleColumnLinks();
    };
    this.resizedListener = () => {
      this.resizeRevision += 1;
      this.handleRenditionResized();
    };
    this.rendition.on('rendered', this.renderedListener);
    this.rendition.on('displayed', this.renderedListener);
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
    await this.raceUntilDestroyed(Promise.resolve(this.rendition.started), undefined);
    if (this.destroyed || !this.rendition) return;
    if (bookOpened && typeof bookOpened.then === 'function') {
      await this.raceUntilDestroyed(bookOpened, undefined);
      if (this.destroyed || !this.rendition) return;
    }
    this.bookOpenedSettled = true;
    this.ensureSerializeHookRegistered();
    this.installViewExpansion(this.rendition);
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    if (cfi) {
      try {
        if (await this.displayAtGeneration(cfi, restoreGeneration)) return;
      } catch (error) {
        if (isSanitizerHookError(error)) throw error;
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
    await this.stepPage('next');
  }

  async previous(): Promise<void> {
    await this.stepPage('prev');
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
    const previousAnchor = this.anchorCfi;
    const previousTarget = this.lastDisplayTarget;
    const nextAnchor = target.startsWith('epubcfi(') ? target : null;
    this.anchorCfi = nextAnchor;
    this.lastDisplayTarget = target;
    try {
      await this.navigate(
        () => this.callRenditionDisplay(this.rendition!, target),
        nextAnchor !== null,
      );
    } catch (error) {
      if (this.anchorCfi === nextAnchor) this.anchorCfi = previousAnchor;
      if (this.lastDisplayTarget === target) this.lastDisplayTarget = previousTarget;
      if (this.destroyed && isAbortedViewDisplayError(error)) return;
      throw error;
    }
  }

  async displayCfi(cfi: string): Promise<boolean> {
    if (!this.rendition) return false;
    const previousAnchor = this.anchorCfi;
    const previousTarget = this.lastDisplayTarget;
    this.anchorCfi = cfi;
    this.lastDisplayTarget = cfi;
    try {
      await this.navigate(() => this.callRenditionDisplay(this.rendition!, cfi), true);
      return !this.destroyed;
    } catch (error) {
      if (this.anchorCfi === cfi) this.anchorCfi = previousAnchor;
      if (this.lastDisplayTarget === cfi) this.lastDisplayTarget = previousTarget;
      if (isSanitizerHookError(error)) throw error;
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
      this.themeAppliedToRendition &&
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
      !this.themeAppliedToRendition ||
      !previous ||
      previous.mode !== value.mode ||
      tokensChanged ||
      layoutChanged ||
      nextCss !== this.themeCss;
    if (!themeChanged && !highlightsNeedUpdate) return;

    this.themeAppliedToRendition = true;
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
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? this.anchorCfi ?? null;
    if (!cfi) return;
    if (this.userNavigationPending) {
      this.reflowPending = true;
      return;
    }
    this.preserveCfi(cfi, this.locationGeneration);
  }

  destroy(): void {
    this.destroyed = true;
    this.locationGeneration += 1;
    this.teardownController.abort(createAbortedViewDisplayError());
    if (this.serializeHook) {
      this.getSerializeHookRegistry()?.deregister?.(this.serializeHook);
      this.serializeHook = null;
    }
    for (const abort of [...this.pendingViewWaits]) {
      abort();
    }
    this.pendingViewWaits.clear();
    for (const settle of [...this.pendingTeardownSettles]) {
      settle();
    }
    this.pendingTeardownSettles.clear();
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
    (this.rendition as EpubQueueRendition | null)?.q?.stop?.();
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
    this.pendingUserNavigations.clear();
    this.hasRelocatedInUserNavigationChain = false;
    this.queuedPageSteps = 0;
    this.hasIssuedDisplay = false;
    this.lastDisplayTarget = undefined;
    this.anchorCfi = null;
    this.preserveExplicitAnchor = false;
    this.resizeGeneration += 1;
    this.activeResizeWork = null;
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
    this.themeAppliedToRendition = false;
    this.bookOpenedSettled = false;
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
      const doc = contents.document;
      if (doc && !this.hasSanitizedHeadStyles(doc)) {
        await this.harden(contents);
      } else if (doc && this.themeCss) {
        this.applyThemeCssToDocument(doc, this.themeCss);
      }
      this.registerContentFocusAndLinks(contents);
      this.syncVisibleColumnLinks();
    } catch (error) {
      if (this.destroyed && isAbortedViewDisplayError(error)) return;
      throw error;
    } finally {
      readiness.resolve();
    }
  }

  private async harden(contents: Contents): Promise<void> {
    const signal = this.teardownController.signal;
    const doc = contents.document;
    if (doc?.head) {
      this.resolveOwnedThemeStyle(doc, doc.head);
    }
    await this.rejectUntilDestroyed(sanitizeEpubDocument(doc, this.stylesheetCache, signal));
    if (this.destroyed || signal.aborted) {
      throw createAbortedViewDisplayError();
    }
    if (doc) {
      ensureDocumentHead(doc).setAttribute(SANITIZED_HEAD_ATTR, this.sanitizedHeadToken);
      if (this.themeCss) {
        this.applyThemeCssToDocument(doc, this.themeCss);
      }
    }
  }

  private hasSanitizedHeadStyles(document: Document): boolean {
    const head = document.head ?? document.querySelector<HTMLElement>('head');
    if (!head) return false;
    if (head.getAttribute(SANITIZED_HEAD_ATTR) !== this.sanitizedHeadToken) return false;
    return getStylesheetLinks(document).length === 0;
  }

  private getSerializeHookRegistry(): EpubSerializeHookRegistry | null {
    const spine = (
      this.book as typeof this.book & {
        spine?: {
          hooks?: {
            serialize?: EpubSerializeHookRegistry;
          };
        };
      }
    ).spine;
    return spine?.hooks?.serialize ?? null;
  }

  private ensureSerializeHookRegistered(): void {
    if (this.destroyed || !this.rendition) {
      throw createAbortedViewDisplayError();
    }
    const serializeHooks = this.getSerializeHookRegistry();
    if (
      !serializeHooks ||
      typeof serializeHooks.register !== 'function' ||
      typeof serializeHooks.trigger !== 'function' ||
      typeof serializeHooks.list !== 'function'
    ) {
      throw createSanitizerHookError('EPUB chapter sanitizer hook registry is unavailable.');
    }
    const existingHooks = serializeHooks.list();
    if (!Array.isArray(existingHooks)) {
      throw createSanitizerHookError('EPUB chapter sanitizer hook list is invalid.');
    }
    if (
      this.serializeHook &&
      existingHooks.length > 0 &&
      existingHooks[existingHooks.length - 1] === this.serializeHook
    ) {
      return;
    }
    if (this.serializeHook && existingHooks.includes(this.serializeHook)) {
      if (typeof serializeHooks.deregister !== 'function') {
        throw createSanitizerHookError('Failed to reorder EPUB chapter sanitizer hook.');
      }
      serializeHooks.deregister(this.serializeHook);
      this.serializeHook = null;
    } else if (this.serializeHook) {
      serializeHooks.deregister?.(this.serializeHook);
      this.serializeHook = null;
    }
    const hook: SpineSerializeCallback = (output, section) =>
      this.serializeSection(output, section);
    serializeHooks.register(hook);
    const registeredHooks = serializeHooks.list();
    if (
      !Array.isArray(registeredHooks) ||
      registeredHooks.length === 0 ||
      registeredHooks[registeredHooks.length - 1] !== hook
    ) {
      serializeHooks.deregister?.(hook);
      throw createSanitizerHookError('Failed to register EPUB chapter sanitizer hook.');
    }
    this.serializeHook = hook;
  }

  private callRenditionDisplay(rendition: Rendition, target?: string): Promise<unknown> {
    if (this.destroyed || this.rendition !== rendition) {
      return Promise.reject(createAbortedViewDisplayError());
    }
    if (!this.bookOpenedSettled) {
      const bookOpened = (this.book as { opened?: Promise<unknown> }).opened;
      if (bookOpened && typeof bookOpened.then === 'function') {
        return this.rejectUntilDestroyed(bookOpened).then(() => {
          if (this.destroyed || this.rendition !== rendition) {
            throw createAbortedViewDisplayError();
          }
          this.bookOpenedSettled = true;
          this.ensureSerializeHookRegistered();
          const delayedDisplay =
            target === undefined ? rendition.display() : rendition.display(target);
          return this.rejectUntilDestroyed(Promise.resolve(delayedDisplay));
        });
      }
      this.bookOpenedSettled = true;
    }
    this.ensureSerializeHookRegistered();
    const displayed = target === undefined ? rendition.display() : rendition.display(target);
    return this.rejectUntilDestroyed(Promise.resolve(displayed));
  }

  private async serializeSection(output: string, section: SerializableSpineSection): Promise<void> {
    const signal = this.teardownController.signal;
    if (this.destroyed || signal.aborted) {
      if (section) section.output = '';
      throw createAbortedViewDisplayError();
    }
    const rawMarkup =
      typeof section?.output === 'string' && section.output.length > 0 ? section.output : output;
    if (section) section.output = '';
    const chapterDocument = parseSerializedChapterDocument(rawMarkup ?? '');
    const sectionUrl = typeof section?.url === 'string' ? section.url : '';
    if (sectionUrl.startsWith('/') && isSafeEpubReference(sectionUrl.slice(1), 'link')) {
      const base = chapterDocument.querySelector('head > base');
      if (base?.getAttribute('href') === `null${sectionUrl}`) {
        base.setAttribute('href', `http://localhost${sectionUrl}`);
      }
    }
    await this.rejectUntilDestroyed(
      sanitizeEpubDocument(chapterDocument, this.stylesheetCache, signal),
    );
    if (this.destroyed || signal.aborted) {
      if (section) section.output = '';
      throw createAbortedViewDisplayError();
    }
    if (!chapterDocument.documentElement) {
      if (section) section.output = '';
      throw new Error('Failed to serialize sanitized EPUB chapter.');
    }
    const head = ensureDocumentHead(chapterDocument);
    head.setAttribute(SANITIZED_HEAD_ATTR, this.sanitizedHeadToken);
    if (this.themeCss) {
      this.applyThemeCssToDocument(chapterDocument, this.themeCss);
    }
    section.output = `<!DOCTYPE html>\n${chapterDocument.documentElement.outerHTML}`;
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
    if (installedViewManagers.has(manager)) return;
    installedViewManagers.add(manager);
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
    const previousAnchor = this.anchorCfi;
    const previousTarget = this.lastDisplayTarget;
    this.anchorCfi = cfi;
    this.lastDisplayTarget = cfi;
    try {
      await this.navigate(() => this.callRenditionDisplay(this.rendition!, cfi), true);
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
      if (this.anchorCfi === cfi) this.anchorCfi = previousAnchor;
      if (this.lastDisplayTarget === cfi) this.lastDisplayTarget = previousTarget;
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
      const countBefore = this.displayOperationCount;
      this.displayOperationCount += 1;
      try {
        this.rendition.resize(width, height);
      } finally {
        this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
        if (this.displayOperationCount === countBefore) {
          const container = this.bindEpubContainer();
          if (container) this.lockedScrollLeft = container.scrollLeft;
          this.syncVisibleColumnLinks();
        }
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

  private captureRenderedLocationCfi(): string | null {
    const rendition = this.rendition as EpubQueueRendition | null;
    if (
      !rendition ||
      !rendition.manager?.views?.length ||
      typeof rendition.manager.currentLocation !== 'function' ||
      typeof rendition.located !== 'function'
    ) {
      return null;
    }
    try {
      const raw = rendition.manager.currentLocation();
      if (!raw || typeof (raw as { then?: unknown }).then === 'function') return null;
      const located = rendition.located(raw);
      return located?.start?.cfi ?? null;
    } catch {
      return null;
    }
  }

  private async stepPage(direction: 'next' | 'prev'): Promise<void> {
    const rendition = this.rendition as EpubQueueRendition | null;
    if (!rendition) throw new Error('Reader is not open.');
    this.ensureSerializeHookRegistered();
    const canStepThroughQueue =
      typeof rendition.q?.enqueue === 'function' &&
      typeof rendition.reportLocation === 'function' &&
      typeof (direction === 'next' ? rendition.manager?.next : rendition.manager?.prev) ===
        'function';
    if (!canStepThroughQueue) {
      try {
        await this.navigate(
          () =>
            this.rejectUntilDestroyed(
              Promise.resolve(direction === 'next' ? rendition.next() : rendition.prev()),
            ),
          false,
        );
      } catch (error) {
        if (this.destroyed && isAbortedViewDisplayError(error)) return;
        throw error;
      }
      return;
    }

    this.queuedPageSteps += 1;
    let decrementedQueuedStep = false;
    const releaseQueuedStep = (): number => {
      if (!decrementedQueuedStep) {
        decrementedQueuedStep = true;
        this.queuedPageSteps = Math.max(0, this.queuedPageSteps - 1);
      }
      return this.queuedPageSteps;
    };

    try {
      const deferredRelocation = await this.navigate<{
        pendingRelocation: Promise<void>;
        releaseNavigationToken: () => void;
      } | null>(async (releaseNavigationToken, retainNavigationToken) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (this.destroyed || this.rendition !== rendition) {
            releaseNavigationToken();
            return null;
          }
          while (this.activeResizeWork) {
            await this.activeResizeWork;
            if (this.destroyed || this.rendition !== rendition) {
              releaseNavigationToken();
              return null;
            }
          }
          const resizeGenBefore = this.resizeGeneration;
          const stepOutcome = await this.raceUntilDestroyed(
            Promise.resolve(
              rendition.q!.enqueue!(async () => {
                if (this.destroyed || this.rendition !== rendition) {
                  return { status: 'aborted' as const };
                }
                this.ensureSerializeHookRegistered();
                if (
                  !rendition.manager?.views?.length ||
                  this.resizeGeneration !== resizeGenBefore
                ) {
                  return { status: 'retry-after-resize' as const };
                }
                const movePromise = Promise.resolve(
                  direction === 'next' ? rendition.manager.next!() : rendition.manager.prev!(),
                );
                await this.raceUntilDestroyed(movePromise, undefined);
                if (this.destroyed || this.rendition !== rendition) {
                  return { status: 'aborted' as const };
                }
                if (
                  !rendition.manager?.views?.length ||
                  this.resizeGeneration !== resizeGenBefore
                ) {
                  return { status: 'retry-after-resize' as const };
                }
                const cfi = this.captureRenderedLocationCfi();
                if (cfi) {
                  this.anchorCfi = cfi;
                  this.lastDisplayTarget = cfi;
                }
                const remainingQueuedSteps = releaseQueuedStep();
                if (remainingQueuedSteps > 0) {
                  return { status: 'coalesced' as const };
                }
                return {
                  status: 'report' as const,
                  reportPromise: Promise.resolve(rendition.reportLocation!()),
                };
              }),
            ),
            { status: 'aborted' as const },
          );
          if (stepOutcome.status === 'aborted' || stepOutcome.status === 'coalesced') {
            releaseNavigationToken();
            return null;
          }
          if (stepOutcome.status === 'report') {
            await this.raceUntilDestroyed(stepOutcome.reportPromise, undefined);
            if (this.destroyed || this.rendition !== rendition) {
              releaseNavigationToken();
              return null;
            }
            retainNavigationToken();
            return {
              pendingRelocation: this.awaitQueuedRelocation(),
              releaseNavigationToken,
            };
          }
        }
        releaseNavigationToken();
        return null;
      }, false);
      if (deferredRelocation) {
        try {
          await deferredRelocation.pendingRelocation;
        } finally {
          deferredRelocation.releaseNavigationToken();
        }
      }
    } finally {
      releaseQueuedStep();
    }
  }

  private handleRenditionResized(): void {
    const rendition = this.rendition as EpubQueueRendition | null;
    if (!rendition || this.destroyed) return;
    if (typeof rendition.q?.enqueue !== 'function') {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      if (
        !rendition.location?.start?.cfi &&
        !this.activeInitialDisplay &&
        this.initialDisplayTarget !== null
      ) {
        const fallbackTarget = this.initialDisplayTarget;
        void this.runDisplayOperation(() =>
          this.callRenditionDisplay(rendition, fallbackTarget || undefined),
        ).catch(() => {});
      }
      return;
    }

    const hasRenditionLocation = Boolean(rendition.location?.start?.cfi);
    (rendition as unknown as { location?: Location | undefined }).location = undefined;
    if (!hasRenditionLocation && (!this.hasIssuedDisplay || this.activeInitialDisplay)) {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.syncVisibleColumnLinks();
      return;
    }

    const generation = ++this.resizeGeneration;
    this.displayOperationCount += 1;
    const work = (async () => {
      await Promise.resolve();
      if (this.destroyed || this.rendition !== rendition || generation !== this.resizeGeneration) {
        return;
      }
      try {
        const target = this.anchorCfi ?? this.current?.start.cfi ?? this.lastDisplayTarget;
        await this.callRenditionDisplay(rendition, target);
        await this.awaitQueuedRelocation();
        await this.nextAnimationTurn();
      } catch {
        // Ignore aborted resize reflows during teardown or section switches.
      }
    })().finally(() => {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      if (this.activeResizeWork === work) {
        this.activeResizeWork = null;
      }
      this.syncVisibleColumnLinks();
    });
    this.activeResizeWork = work;
  }

  private async awaitQueuedRelocation(): Promise<void> {
    const rendition = this.rendition as EpubQueueRendition | null;
    if (!rendition || typeof rendition.q?.enqueue !== 'function' || this.destroyed) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.pendingTeardownSettles.delete(finish);
        rendition.off?.('relocated', finish);
        resolve();
      };
      this.pendingTeardownSettles.add(finish);
      if (this.destroyed || this.rendition !== rendition) {
        finish();
        return;
      }
      rendition.on?.('relocated', finish);
      try {
        void Promise.resolve(
          rendition.q!.enqueue!(() => {
            if (settled || this.destroyed || this.rendition !== rendition) {
              finish();
              return;
            }
            void this.nextAnimationTurn()
              .then(() => {
                if (settled || this.destroyed || this.rendition !== rendition) return;
                return this.nextAnimationTurn();
              })
              .then(finish, finish);
          }),
        ).catch(finish);
      } catch {
        finish();
      }
    });
  }

  private nextAnimationTurn(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let rafId: number | null = null;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.pendingTeardownSettles.delete(finish);
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        if (timerId !== null) {
          clearTimeout(timerId);
        }
        resolve();
      };
      this.pendingTeardownSettles.add(finish);
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => finish());
      } else {
        timerId = setTimeout(finish, 0);
      }
    });
  }

  private raceUntilDestroyed<T, TDestroyed>(
    promise: PromiseLike<T>,
    destroyedValue: TDestroyed,
  ): Promise<T | TDestroyed> {
    if (this.destroyed) {
      Promise.resolve(promise).catch(() => {});
      return Promise.resolve(destroyedValue);
    }
    return new Promise<T | TDestroyed>((resolve, reject) => {
      let settled = false;
      const onDestroy = () => {
        if (settled) return;
        settled = true;
        resolve(destroyedValue);
      };
      this.pendingTeardownSettles.add(onDestroy);
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          this.pendingTeardownSettles.delete(onDestroy);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.pendingTeardownSettles.delete(onDestroy);
          reject(error);
        },
      );
    });
  }

  private rejectUntilDestroyed<T>(promise: PromiseLike<T>): Promise<T> {
    if (this.destroyed) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(createAbortedViewDisplayError());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onDestroy = () => {
        if (settled) return;
        settled = true;
        reject(createAbortedViewDisplayError());
      };
      this.pendingTeardownSettles.add(onDestroy);
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          this.pendingTeardownSettles.delete(onDestroy);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.pendingTeardownSettles.delete(onDestroy);
          reject(error);
        },
      );
    });
  }

  private async displayAtGeneration(
    target: string | undefined,
    generation: number,
  ): Promise<boolean> {
    const previousAnchor = this.anchorCfi;
    const previousTarget = this.lastDisplayTarget;
    const nextAnchor = target?.startsWith('epubcfi(') ? target : null;
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition) return false;
      this.hasIssuedDisplay = true;
      this.anchorCfi = nextAnchor;
      this.lastDisplayTarget = target;
      if (!rendition.location?.start?.cfi) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      try {
        await this.runDisplayOperation(async () => {
          this.activeInitialDisplay = true;
          try {
            await this.callRenditionDisplay(rendition, target);
          } finally {
            this.activeInitialDisplay = false;
          }
          await this.awaitQueuedRelocation();
          while (this.activeResizeWork) {
            await this.activeResizeWork;
          }
        });
        if (!this.isCurrentLocationOperation(generation)) {
          if (this.anchorCfi === nextAnchor) this.anchorCfi = previousAnchor;
          if (this.lastDisplayTarget === target) this.lastDisplayTarget = previousTarget;
          return false;
        }
        const expandable = rendition as unknown as EpubQueueRendition;
        if (
          this.resizeRevision !== resizeRevisionBefore &&
          typeof expandable.q?.enqueue === 'function' &&
          (expandable.manager?.views?.length === 0 || !rendition.location?.start?.cfi)
        ) {
          continue;
        }
        return true;
      } catch (error) {
        if (!this.isCurrentLocationOperation(generation)) {
          if (this.anchorCfi === nextAnchor) this.anchorCfi = previousAnchor;
          if (this.lastDisplayTarget === target) this.lastDisplayTarget = previousTarget;
          return false;
        }
        if (isAbortedViewDisplayError(error)) {
          if (this.resizeRevision !== resizeRevisionBefore && !rendition.location?.start?.cfi) {
            continue;
          }
          if (this.anchorCfi === nextAnchor) this.anchorCfi = previousAnchor;
          if (this.lastDisplayTarget === target) this.lastDisplayTarget = previousTarget;
          return false;
        }
        if (this.anchorCfi === nextAnchor) this.anchorCfi = previousAnchor;
        if (this.lastDisplayTarget === target) this.lastDisplayTarget = previousTarget;
        throw error;
      }
    }
    return false;
  }

  private async displayXPath(xpath: string, generation: number): Promise<boolean> {
    if (!this.rendition || !this.isCurrentLocationOperation(generation)) return false;
    const target = parseKavitaXPath(xpath);
    if (!target) return false;
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return false;
    const previousAnchor = this.anchorCfi;
    const previousTarget = this.lastDisplayTarget;
    let attemptedAnchor: string | null = null;
    let attemptedTarget: string = section.href;
    const restorePreviousTarget = () => {
      if (this.anchorCfi === attemptedAnchor) this.anchorCfi = previousAnchor;
      if (this.lastDisplayTarget === attemptedTarget) this.lastDisplayTarget = previousTarget;
    };
    while (this.isCurrentLocationOperation(generation)) {
      const rendition = this.rendition;
      if (!rendition) {
        restorePreviousTarget();
        return false;
      }
      const resizeRevisionBefore = this.resizeRevision;
      attemptedAnchor = null;
      attemptedTarget = section.href;
      try {
        this.hasIssuedDisplay = true;
        this.anchorCfi = attemptedAnchor;
        this.lastDisplayTarget = attemptedTarget;
        await this.runDisplayOperation(async () => {
          this.activeInitialDisplay = true;
          try {
            await this.callRenditionDisplay(rendition, section.href);
          } finally {
            this.activeInitialDisplay = false;
          }
          if (target.contentXPath === '/html/body') {
            await this.awaitQueuedRelocation();
            while (this.activeResizeWork) {
              await this.activeResizeWork;
            }
          }
        });
        if (!this.isCurrentLocationOperation(generation)) {
          restorePreviousTarget();
          return false;
        }
        const expandable = rendition as unknown as EpubQueueRendition;
        if (target.contentXPath === '/html/body') {
          if (
            this.resizeRevision !== resizeRevisionBefore &&
            typeof expandable.q?.enqueue === 'function' &&
            (expandable.manager?.views?.length === 0 || !rendition.location?.start?.cfi)
          ) {
            continue;
          }
          return true;
        }
        const contents = (rendition.getContents() as unknown as Contents[]).find(
          (item) => item.sectionIndex === target.spineIndex,
        );
        if (!contents) {
          if (this.resizeRevision !== resizeRevisionBefore) continue;
          restorePreviousTarget();
          return false;
        }
        const node = resolveContentXPath(contents.document, target.contentXPath);
        if (!node) {
          restorePreviousTarget();
          return false;
        }
        const cfi = this.cfiFromXPathNode(contents, node);
        if (!(contents.range(cfi) as Range | null)) {
          restorePreviousTarget();
          return false;
        }
        attemptedAnchor = cfi;
        attemptedTarget = cfi;
        this.anchorCfi = cfi;
        this.lastDisplayTarget = cfi;
        await this.runDisplayOperation(async () => {
          this.activeInitialDisplay = true;
          try {
            await this.callRenditionDisplay(rendition, cfi);
          } finally {
            this.activeInitialDisplay = false;
          }
          await this.awaitQueuedRelocation();
          while (this.activeResizeWork) {
            await this.activeResizeWork;
          }
        });
        if (!this.isCurrentLocationOperation(generation)) {
          restorePreviousTarget();
          return false;
        }
        if (
          this.resizeRevision !== resizeRevisionBefore &&
          typeof expandable.q?.enqueue === 'function' &&
          (expandable.manager?.views?.length === 0 || !rendition.location?.start?.cfi)
        ) {
          continue;
        }
        return true;
      } catch (error) {
        if (isSanitizerHookError(error)) {
          restorePreviousTarget();
          throw error;
        }
        if (
          this.isCurrentLocationOperation(generation) &&
          isAbortedViewDisplayError(error) &&
          this.resizeRevision !== resizeRevisionBefore
        ) {
          continue;
        }
        restorePreviousTarget();
        // A server XPath from a changed EPUB is not safe to guess around.
        return false;
      }
    }
    restorePreviousTarget();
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
    } catch (error) {
      if (isSanitizerHookError(error)) throw error;
      return false;
    }
  }

  private async navigate<T>(
    display: (releaseNavigationToken: () => void, retainNavigationToken: () => void) => Promise<T>,
    preserveExplicitAnchor = false,
  ): Promise<T> {
    const generation = this.beginLocationOperation(true);
    this.preserveExplicitAnchor = preserveExplicitAnchor;
    const token = Symbol('user-navigation');
    this.pendingUserNavigations.add(token);
    const releaseNavigationToken = () => {
      this.pendingUserNavigations.delete(token);
      if (
        this.isCurrentLocationOperation(generation) &&
        this.pendingUserNavigations.size === 0 &&
        this.queuedPageSteps === 0
      ) {
        this.userNavigationPending = false;
        this.hasRelocatedInUserNavigationChain = false;
        this.userNavigationStartCfi = null;
        this.preserveExplicitAnchor = false;
      }
    };
    const retainNavigationToken = () => {
      if (!this.isCurrentLocationOperation(generation)) return;
      if (!this.pendingUserNavigations.has(token)) {
        this.pendingUserNavigations.add(token);
        if (this.current !== null) {
          this.hasRelocatedInUserNavigationChain = true;
        }
      }
      this.userNavigationPending = true;
    };
    try {
      return await this.runDisplayOperation(() =>
        display(releaseNavigationToken, retainNavigationToken),
      );
    } catch (error) {
      releaseNavigationToken();
      throw error;
    }
  }

  private beginLocationOperation(userNavigation: boolean): number {
    this.locationGeneration += 1;
    if (!userNavigation) {
      this.pendingUserNavigations.clear();
      this.hasRelocatedInUserNavigationChain = false;
      this.preserveExplicitAnchor = false;
    } else if (!this.userNavigationPending) {
      this.hasRelocatedInUserNavigationChain = false;
    }
    this.userNavigationPending = userNavigation;
    this.userNavigationOrigin = userNavigation ? 'navigation' : 'restore';
    this.pendingLinkReturnTarget = null;
    this.userNavigationStartCfi = userNavigation
      ? (this.current?.start.cfi ?? this.rendition?.location?.start.cfi ?? null)
      : null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    const start = this.current?.start ?? this.rendition?.location?.start;
    if (!start) return;
    this.locationGeneration += 1;
    this.pendingUserNavigations.clear();
    this.hasRelocatedInUserNavigationChain = false;
    this.userNavigationPending = true;
    this.preserveExplicitAnchor = false;
    this.anchorCfi = null;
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
    void this.runDisplayOperation(() => this.callRenditionDisplay(rendition, cfi)).catch(() => {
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

  private resolveOwnedThemeStyle(document: Document, head: HTMLElement): HTMLStyleElement | null {
    const cached = this.documentThemeStyles.get(document);
    if (cached && cached.parentNode === head && appCreatedThemeStyles.has(cached)) {
      return cached;
    }
    if (head.getAttribute(SANITIZED_HEAD_ATTR) === this.sanitizedHeadToken) {
      for (const child of Array.from(head.children)) {
        if (
          child.localName === 'style' &&
          child.getAttribute(TURNLEAF_STYLE_ATTR) === this.sanitizedHeadToken
        ) {
          const serializedStyle = child as HTMLStyleElement;
          appCreatedThemeStyles.add(serializedStyle);
          this.documentThemeStyles.set(document, serializedStyle);
          return serializedStyle;
        }
      }
    }
    return null;
  }

  private applyThemeCssToDocument(document: Document | null | undefined, css: string): void {
    if (!document || !css) return;
    const head =
      document.head ??
      document.querySelector?.<HTMLElement>('head') ??
      document.documentElement?.insertBefore(
        document.createElement('head'),
        document.documentElement.firstChild,
      );
    if (!head) return;
    let style = this.resolveOwnedThemeStyle(document, head);
    if (!style) {
      style = document.createElement('style');
      style.id = TURNLEAF_STYLE_ID;
      style.setAttribute(TURNLEAF_STYLE_ATTR, this.sanitizedHeadToken);
      appCreatedThemeStyles.add(style);
      head.appendChild(style);
      this.documentThemeStyles.set(document, style);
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
