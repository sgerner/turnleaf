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
  if (
    target?.closest?.('button, a, audio, video, input, select, textarea, [contenteditable="true"]')
  ) {
    return null;
  }
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') return 'previous';
  if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') return 'next';
  return null;
}

interface SpineSection {
  href: string;
  index: number;
  url?: string | undefined;
  document?: Document | undefined;
  contents?: Element | undefined;
  hooks?: EpubSpineHooks | undefined;
  load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
  cfiFromRange: (range: Range) => string;
  unload: () => void;
}

interface EpubSpineContentHook {
  register?:
    | ((callback: (document: Document, section: SpineSection) => Promise<void> | void) => void)
    | undefined;
  deregister?: ((callback: (...args: unknown[]) => unknown) => void) | undefined;
  list?: (() => unknown) | undefined;
  trigger?: ((...args: unknown[]) => Promise<unknown> | unknown) | undefined;
}

interface EpubSpineHooks {
  content?: EpubSpineContentHook | undefined;
}

interface EpubArchiveLike {
  urlCache?: Record<string, string> | undefined;
  getText?: ((url: string) => Promise<string> | undefined) | undefined;
}

export interface EpubBookLike {
  archived?: boolean | undefined;
  archive?: EpubArchiveLike | undefined;
  isOpen?: boolean | undefined;
  opened?: Promise<unknown> | undefined;
  loaded?: { spine?: Promise<unknown> | undefined } | undefined;
  resources?: { replacementUrls?: string[] | undefined } | undefined;
  spine?:
    | {
        hooks?: EpubSpineHooks | undefined;
        spineItems?: SpineSection[] | undefined;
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

function createAbortedViewDisplayError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = ABORTED_VIEW_DISPLAY;
  return error;
}

function isAbortedViewDisplayError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_VIEW_DISPLAY;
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

const FORBIDDEN_EPUB_ELEMENTS = new Set([
  'animate',
  'animatemotion',
  'animatetransform',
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
const MAX_STYLESHEET_CACHE_ENTRIES = 32;
const MAX_STYLESHEET_IMPORT_DEPTH = 4;
const MAX_STYLESHEET_IMPORT_COUNT = 16;
export const MAX_CSS_INPUT_LENGTH = 2 * 1024 * 1024;
export const MAX_CSS_NESTING_DEPTH = 16;
export const MAX_CSS_PARSE_STEPS = 32_768;
const EPUB_ARCHIVE_ORIGIN = 'https://epub.turnleaf.invalid';
const EPUBJS_THEME_STYLE_PREFIX = 'epubjs-inserted-css-';

const SAFE_DATA_IMAGE = /^data:image\/(?:gif|jpe?g|png|webp|avif);base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_MEDIA =
  /^data:(?:audio\/(?:aac|flac|mp3|mp4|mpeg|ogg|opus|vorbis|wav|wave|webm|x-aac|x-aiff|x-flac|x-m4a|x-pn-wav|x-wav|vnd\.wave)|video\/(?:mp4|ogg|quicktime|webm|x-m4v))(?:;codecs=[a-z0-9.,_-]+)?;base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_FONT =
  /^data:(?:font\/(?:woff2?|ttf|otf|sfnt|collection|opentype|truetype)|application\/(?:font-woff2?|font-sfnt|vnd\.ms-opentype|x-font-(?:ttf|truetype|opentype|otf|woff)))(?:;charset=[a-z0-9._-]+)?;base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_STYLESHEET = /^data:text\/css(?:;charset=[^;,\r\n]+)?(?:;base64)?,/i;
const BASE64_PAYLOAD = /^[a-z0-9+/=\t\r\n ]*$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CSS_CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CSS_REQUIRES_TOKENIZATION = /[@(<>\\\u0000-\u0008\u000b-\u001f\u007f]|\/\*/;
const STYLESHEET_REL_TOKEN = /(?:^|\s)stylesheet(?:\s|$)/i;
const AUTHOR_COLOR_PROPERTIES = new Set(['color', 'background', 'background-color']);
const DESCENDANT_COLOR_RESET_SELECTOR =
  ':where(body *:not(a):not(a *):not(svg):not(svg *):not(img):not(video):not(canvas))';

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
  return { value: String.fromCodePoint(codePoint), next: cursor + (codePoint > 0xffff ? 2 : 1) };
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

interface CssParseBudget {
  steps: number;
  maxSteps: number;
  maxDepth: number;
  exceeded: boolean;
}

function createCssParseBudget(
  maxDepth = MAX_CSS_NESTING_DEPTH,
  maxSteps = MAX_CSS_PARSE_STEPS,
): CssParseBudget {
  return { steps: 0, maxSteps, maxDepth, exceeded: false };
}

function consumeCssParseStep(budget: CssParseBudget, count = 1): boolean {
  budget.steps += count;
  if (budget.steps > budget.maxSteps) {
    budget.exceeded = true;
    return false;
  }
  return !budget.exceeded;
}

function tokenizeCss(rawInput: string, budget: CssParseBudget): CssToken[] {
  if (budget.exceeded || rawInput.length > MAX_CSS_INPUT_LENGTH) {
    budget.exceeded = true;
    return [];
  }
  const input = preprocessCssInput(rawInput);
  const tokens: CssToken[] = [];
  const pushToken = (token: CssToken): boolean => {
    if (tokens.length >= budget.maxSteps) {
      budget.exceeded = true;
      return false;
    }
    tokens.push(token);
    return true;
  };
  let cursor = 0;

  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === '/' && input[cursor + 1] === '*') {
      const closeIndex = input.indexOf('*/', cursor + 2);
      const next = closeIndex === -1 ? input.length : closeIndex + 2;
      if (!pushToken({ type: 'comment', value: '', raw: input.slice(cursor, next) })) return [];
      cursor = next;
      continue;
    }
    if (isCssWhitespace(ch)) {
      let next = cursor + 1;
      while (next < input.length && isCssWhitespace(input[next])) next += 1;
      const raw = input.slice(cursor, next);
      if (!pushToken({ type: 'whitespace', value: raw, raw })) return [];
      cursor = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const parsed = consumeCssStringToken(input, cursor);
      if (!pushToken(parsed.token)) return [];
      cursor = parsed.next;
      continue;
    }
    if (ch === '<' && input.startsWith('<!--', cursor)) {
      if (!pushToken({ type: 'cdo', value: '<!--', raw: '<!--' })) return [];
      cursor += 4;
      continue;
    }
    if (ch === '-' && (input.startsWith('-->', cursor) || input.startsWith('--!>', cursor))) {
      const length = input[cursor + 2] === '!' ? 4 : 3;
      const raw = input.slice(cursor, cursor + length);
      if (!pushToken({ type: 'cdc', value: raw, raw })) return [];
      cursor += length;
      continue;
    }
    if (ch === '@' && wouldStartCssIdent(input, cursor + 1)) {
      const ident = consumeCssIdentSequence(input, cursor + 1);
      if (
        !pushToken({
          type: 'at-keyword',
          value: ident.value,
          raw: input.slice(cursor, ident.next),
        })
      ) {
        return [];
      }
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
            if (!pushToken(urlResult.token)) return [];
            cursor = urlResult.next;
            continue;
          }
        }
        if (
          !pushToken({
            type: 'function',
            value: ident.value,
            raw: input.slice(cursor, afterParen),
          })
        ) {
          return [];
        }
        cursor = afterParen;
        continue;
      }
      if (!pushToken({ type: 'ident', value: ident.value, raw: input.slice(cursor, ident.next) })) {
        return [];
      }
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
      if (!pushToken({ type: 'other', value: raw, raw })) return [];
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
    if (!pushToken({ type: singleType, value: ch, raw: ch })) return [];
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

function indexBalancedCssParens(tokens: readonly CssToken[], budget: CssParseBudget): Int32Array {
  const closeIndices = new Int32Array(tokens.length);
  closeIndices.fill(-1);
  if (budget.exceeded) return closeIndices;

  const parenStack: number[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const type = token.type;
    if (type === 'function' || type === 'paren-open') {
      parenStack.push(index);
      if (parenStack.length + braceDepth + bracketDepth > budget.maxDepth) {
        budget.exceeded = true;
        return closeIndices;
      }
    } else if (type === 'paren-close') {
      const openIndex = parenStack.pop();
      if (openIndex !== undefined) {
        closeIndices[openIndex] = index;
      }
    } else if (type === 'brace-open') {
      braceDepth += 1;
      if (parenStack.length + braceDepth + bracketDepth > budget.maxDepth) {
        budget.exceeded = true;
        return closeIndices;
      }
    } else if (type === 'brace-close' && braceDepth > 0) {
      braceDepth -= 1;
    } else if (type === 'other' && token.value === '[') {
      bracketDepth += 1;
      if (parenStack.length + braceDepth + bracketDepth > budget.maxDepth) {
        budget.exceeded = true;
        return closeIndices;
      }
    } else if (type === 'other' && token.value === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
    }
  }

  for (const openIndex of parenStack) {
    closeIndices[openIndex] = tokens.length;
  }
  return closeIndices;
}

function findSingleSignificantStringInRange(
  tokens: readonly CssToken[],
  start: number,
  end: number,
  budget: CssParseBudget,
): string | null {
  let found: string | null = null;
  for (let index = start; index < end; index += 1) {
    if (!consumeCssParseStep(budget)) return null;
    const entry = tokens[index]!;
    if (isCssTrivia(entry)) continue;
    if (found !== null || entry.type !== 'string') return null;
    found = entry.value;
  }
  return found;
}

interface ParsedCssImport {
  target: string | null;
  mediaStart: number;
  mediaEnd: number;
  next: number;
}

function consumeCssImportStatement(
  tokens: readonly CssToken[],
  atIndex: number,
  end: number,
  closeIndices: Int32Array,
  budget: CssParseBudget,
): ParsedCssImport {
  let cursor = atIndex + 1;
  let preludeEnd = end;
  let hasBlock = false;

  while (cursor < end) {
    if (!consumeCssParseStep(budget)) {
      return { target: null, mediaStart: 0, mediaEnd: 0, next: end };
    }
    const current = tokens[cursor]!;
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
      while (cursor < end && braceDepth > 0) {
        if (!consumeCssParseStep(budget)) {
          return { target: null, mediaStart: 0, mediaEnd: 0, next: end };
        }
        const nested = tokens[cursor]!;
        if (nested.type === 'brace-open') braceDepth += 1;
        else if (nested.type === 'brace-close') braceDepth -= 1;
        cursor += 1;
      }
      break;
    }
    if (current.type === 'function' || current.type === 'paren-open') {
      const closeIndex = closeIndices[cursor] ?? end;
      cursor = closeIndex >= 0 && closeIndex < end ? closeIndex + 1 : end;
      continue;
    }
    cursor += 1;
  }

  if (budget.exceeded || hasBlock) {
    return { target: null, mediaStart: 0, mediaEnd: 0, next: cursor };
  }

  let p = atIndex + 1;
  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  const first = p < preludeEnd ? tokens[p] : undefined;
  let target: string;
  if (first?.type === 'string' || first?.type === 'url') {
    target = first.value;
    p += 1;
  } else if (first?.type === 'function' && first.value.toLowerCase() === 'url') {
    const closeIndex = closeIndices[p] ?? preludeEnd;
    const innerEnd = closeIndex >= 0 ? Math.min(closeIndex, preludeEnd) : preludeEnd;
    const urlTarget = findSingleSignificantStringInRange(tokens, p + 1, innerEnd, budget);
    if (budget.exceeded || urlTarget === null) {
      return { target: null, mediaStart: 0, mediaEnd: 0, next: cursor };
    }
    target = urlTarget;
    p = closeIndex >= 0 && closeIndex < preludeEnd ? closeIndex + 1 : preludeEnd;
  } else {
    return { target: null, mediaStart: 0, mediaEnd: 0, next: cursor };
  }

  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  for (let m = p; m < preludeEnd; m += 1) {
    const mediaToken = tokens[m]!;
    if (
      mediaToken.type === 'bad-string' ||
      mediaToken.type === 'bad-url' ||
      mediaToken.type === 'at-keyword'
    ) {
      return { target: null, mediaStart: 0, mediaEnd: 0, next: cursor };
    }
  }

  return { target, mediaStart: p, mediaEnd: preludeEnd, next: cursor };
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

function sanitizeImageSetRange(
  fnName: string,
  tokens: readonly CssToken[],
  innerStart: number,
  innerEnd: number,
  closeIndices: Int32Array,
  resolveResource: CssResourceResolver,
  budget: CssParseBudget,
  depth: number,
): string {
  if (budget.exceeded || depth > budget.maxDepth) {
    budget.exceeded = true;
    return '';
  }

  const safeCandidates: string[] = [];
  let groupStart = innerStart;
  let cursor = innerStart;

  while (cursor <= innerEnd) {
    const isEnd = cursor === innerEnd;
    const token = !isEnd ? tokens[cursor] : undefined;
    if (!isEnd && token?.type !== 'comma') {
      if (!consumeCssParseStep(budget)) return '';
      if (token?.type === 'function' || token?.type === 'paren-open') {
        const closeIndex = closeIndices[cursor] ?? innerEnd;
        cursor = closeIndex >= 0 && closeIndex < innerEnd ? closeIndex + 1 : innerEnd;
      } else {
        cursor += 1;
      }
      continue;
    }

    const groupEnd = cursor;
    cursor += 1;
    let idx = groupStart;
    groupStart = cursor;
    while (idx < groupEnd && isCssTrivia(tokens[idx])) idx += 1;
    const head = idx < groupEnd ? tokens[idx] : undefined;
    if (!head) continue;

    if (head.type === 'string') {
      const resolved = resolveResource(head.value);
      const rest = sanitizeCssTokensRange(
        tokens,
        idx + 1,
        groupEnd,
        closeIndices,
        resolveResource,
        budget,
        depth,
      ).trim();
      if (budget.exceeded) return '';
      if (!resolved) continue;
      const normalizedUrl = `url("${escapeCssString(resolved)}")`;
      safeCandidates.push(rest ? `${normalizedUrl} ${rest}` : normalizedUrl);
      continue;
    }

    const sanitizedGroup = sanitizeCssTokensRange(
      tokens,
      idx,
      groupEnd,
      closeIndices,
      resolveResource,
      budget,
      depth,
    ).trim();
    if (budget.exceeded) return '';
    if (!sanitizedGroup || /^none(?:\s|$)/i.test(sanitizedGroup)) continue;
    safeCandidates.push(sanitizedGroup);
  }

  return safeCandidates.length > 0 ? `${fnName}(${safeCandidates.join(', ')})` : 'none';
}

interface CssSyncImportContext {
  baseURI: string | undefined;
  importDepth: number;
  remainingImports: { count: number };
}

function sanitizeCssTokensRange(
  tokens: readonly CssToken[],
  start: number,
  end: number,
  closeIndices: Int32Array,
  resolveResource: CssResourceResolver,
  budget: CssParseBudget,
  depth: number,
  importContext?: CssSyncImportContext | undefined,
): string {
  if (budget.exceeded || depth > budget.maxDepth) {
    budget.exceeded = true;
    return '';
  }

  let output = '';
  let index = start;

  while (index < end) {
    if (!consumeCssParseStep(budget)) return '';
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
      const parsed = consumeCssImportStatement(tokens, index, end, closeIndices, budget);
      if (budget.exceeded) return '';
      index = parsed.next;
      if (
        importContext &&
        parsed.target !== null &&
        isSafeEpubReference(parsed.target, 'stylesheet', importContext.baseURI)
      ) {
        const media = sanitizeCssTokensRange(
          tokens,
          parsed.mediaStart,
          parsed.mediaEnd,
          closeIndices,
          resolveResource,
          budget,
          depth + 1,
        ).trim();
        if (budget.exceeded) return '';
        if (/^data:/i.test(parsed.target.trim())) {
          if (
            importContext.importDepth < MAX_STYLESHEET_IMPORT_DEPTH &&
            importContext.remainingImports.count > 0
          ) {
            importContext.remainingImports.count -= 1;
            const embedded = decodeDataStylesheet(parsed.target);
            if (embedded !== null) {
              const nestedTokens = tokenizeCss(embedded, budget);
              if (budget.exceeded) return '';
              const nestedClose = indexBalancedCssParens(nestedTokens, budget);
              if (budget.exceeded) return '';
              const sanitizedEmbedded = sanitizeCssTokensRange(
                nestedTokens,
                0,
                nestedTokens.length,
                nestedClose,
                resolveResource,
                budget,
                depth + 1,
                {
                  baseURI: importContext.baseURI,
                  importDepth: importContext.importDepth + 1,
                  remainingImports: importContext.remainingImports,
                },
              ).trim();
              if (budget.exceeded) return '';
              if (sanitizedEmbedded) {
                output += media ? `@media ${media} {\n${sanitizedEmbedded}\n}` : sanitizedEmbedded;
              }
            }
          }
        } else {
          const safeImport = decodedReference(parsed.target);
          if (safeImport) {
            output += `@import "${escapeCssString(safeImport)}"${media ? ` ${media}` : ''};`;
          }
        }
      }
      continue;
    }
    if (token.type === 'function' || token.type === 'paren-open') {
      const closeIndex = closeIndices[index] ?? end;
      const innerStart = index + 1;
      const innerEnd = closeIndex >= 0 ? Math.min(closeIndex, end) : end;
      index = closeIndex >= 0 && closeIndex < end ? closeIndex + 1 : end;
      const nextDepth = depth + 1;
      if (nextDepth > budget.maxDepth) {
        budget.exceeded = true;
        return '';
      }
      if (token.type === 'paren-open') {
        const sanitizedInner = sanitizeCssTokensRange(
          tokens,
          innerStart,
          innerEnd,
          closeIndices,
          resolveResource,
          budget,
          nextDepth,
        );
        if (budget.exceeded) return '';
        output += `(${sanitizedInner})`;
        continue;
      }
      const fnName = token.value.toLowerCase();
      if (fnName === 'url' || fnName === 'src') {
        const urlValue = findSingleSignificantStringInRange(tokens, innerStart, innerEnd, budget);
        if (budget.exceeded) return '';
        if (urlValue !== null) {
          const resolved = resolveResource(urlValue);
          output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
        } else {
          output += 'none';
        }
        continue;
      }
      if (fnName === 'image-set' || fnName === '-webkit-image-set') {
        const sanitizedImageSet = sanitizeImageSetRange(
          fnName,
          tokens,
          innerStart,
          innerEnd,
          closeIndices,
          resolveResource,
          budget,
          nextDepth,
        );
        if (budget.exceeded) return '';
        output += sanitizedImageSet;
        continue;
      }
      if (fnName === 'expression') {
        output += 'none';
        continue;
      }
      const sanitizedInner = sanitizeCssTokensRange(
        tokens,
        innerStart,
        innerEnd,
        closeIndices,
        resolveResource,
        budget,
        nextDepth,
      );
      if (budget.exceeded) return '';
      output += `${token.raw}${sanitizedInner})`;
      continue;
    }
    if (
      token.type === 'other' &&
      token.value === '<' &&
      index + 1 < end &&
      tokens[index + 1]?.value === '/'
    ) {
      output += '< ';
      index += 1;
      continue;
    }
    output += token.raw;
    index += 1;
  }

  return output;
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

function validatePlainCssBounds(value: string, budget: CssParseBudget): boolean {
  if (budget.exceeded || value.length > MAX_CSS_INPUT_LENGTH) {
    budget.exceeded = true;
    return false;
  }
  let braceDepth = 0;
  let bracketDepth = 0;
  let index = 0;
  while (index < value.length) {
    const ch = value[index]!;
    if (ch === "'" || ch === '"') {
      if (!consumeCssParseStep(budget)) return false;
      index = skipCssQuoted(value, index);
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      if (braceDepth + bracketDepth > budget.maxDepth || !consumeCssParseStep(budget)) {
        budget.exceeded = true;
        return false;
      }
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      if (!consumeCssParseStep(budget)) return false;
    } else if (ch === '[') {
      bracketDepth += 1;
      if (braceDepth + bracketDepth > budget.maxDepth || !consumeCssParseStep(budget)) {
        budget.exceeded = true;
        return false;
      }
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      if (!consumeCssParseStep(budget)) return false;
    } else if (ch === ';' || ch === ':' || ch === '!') {
      if (!consumeCssParseStep(budget)) return false;
    }
    index += 1;
  }
  return !budget.exceeded;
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

function stripTrailingImportant(value: string): string {
  type ValueSpan = {
    kind: 'ws' | 'comment' | 'bang' | 'ident' | 'other';
    value?: string | undefined;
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

function stripImportantColorDeclarations(css: string): string {
  if (!css.includes('!')) return css;
  const out: string[] = [];
  let index = 0;
  let atDeclarationStart = true;

  while (index < css.length) {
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

function sanitizeCssWithBudget(
  value: string,
  baseURI: string | undefined,
  budget: CssParseBudget,
  allowRelativeImports = false,
): string | null {
  if (!CSS_REQUIRES_TOKENIZATION.test(value)) {
    if (!validatePlainCssBounds(value, budget)) return null;
    return stripImportantColorDeclarations(value);
  }
  const tokens = tokenizeCss(value, budget);
  if (budget.exceeded) return null;
  const closeIndices = indexBalancedCssParens(tokens, budget);
  if (budget.exceeded) return null;
  const sanitized = sanitizeCssTokensRange(
    tokens,
    0,
    tokens.length,
    closeIndices,
    (reference) => defaultCssResourceResolver(reference, baseURI),
    budget,
    0,
    allowRelativeImports
      ? { baseURI, importDepth: 0, remainingImports: { count: MAX_STYLESHEET_IMPORT_COUNT } }
      : undefined,
  );
  if (budget.exceeded) return null;
  return stripImportantColorDeclarations(sanitized);
}

function sanitizeInlineStyleCss(value: string, baseURI?: string | undefined): string {
  return sanitizeCssWithBudget(value, baseURI, createCssParseBudget(), false) ?? '';
}

export function sanitizeCss(value: string, baseURI?: string | undefined): string {
  return sanitizeCssWithBudget(value, baseURI, createCssParseBudget(), true) ?? '';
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

function isLocalContentUrl(value: string, document: Document): boolean {
  try {
    return isLocalUrlObject(new URL(value, document.baseURI), document.baseURI);
  } catch {
    return false;
  }
}

function decodeDataStylesheet(value: string): string | null {
  const trimmed = value.trim();
  if (!SAFE_DATA_STYLESHEET.test(trimmed)) return null;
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

export type StylesheetCache = Map<string, Promise<string | null>>;
export type StylesheetResolver = (href: string, document: Document) => Promise<string | null>;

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
  const request = loader().catch(() => null);
  if (cache.size >= MAX_STYLESHEET_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, request);
  return request.then((stylesheet) => {
    if (stylesheet === null && cache.get(key) === request) cache.delete(key);
    return stylesheet;
  });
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

function rewriteLocalCssResource(reference: string, stylesheetUrl: URL): string | null {
  if (!isSafeEpubReference(reference, 'resource', stylesheetUrl.href)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  const decoded = decodedReference(trimmed);
  if (!decoded) return null;
  if (decoded.startsWith('#') || decoded.toLowerCase().startsWith('blob:')) return decoded;
  if (stylesheetUrl.protocol === 'blob:') return decoded;
  return resolveSameHostUrl(decoded, stylesheetUrl)?.href ?? null;
}

interface CssImportState {
  remaining: number;
  parseBudget: CssParseBudget;
}

function createCssImportState(): CssImportState {
  return {
    remaining: MAX_STYLESHEET_IMPORT_COUNT,
    parseBudget: createCssParseBudget(),
  };
}

async function sanitizeCssTokensWithImports(
  tokens: readonly CssToken[],
  resolveResource: CssResourceResolver,
  resolveImportTarget: (target: string) => Promise<string | null>,
  budget: CssParseBudget,
): Promise<string | null> {
  if (budget.exceeded) return null;
  const closeIndices = indexBalancedCssParens(tokens, budget);
  if (budget.exceeded) return null;

  if (
    !tokens.some((token) => token.type === 'at-keyword' && token.value.toLowerCase() === 'import')
  ) {
    const sanitized = sanitizeCssTokensRange(
      tokens,
      0,
      tokens.length,
      closeIndices,
      resolveResource,
      budget,
      0,
    );
    return budget.exceeded ? null : stripImportantColorDeclarations(sanitized);
  }

  let output = '';
  let chunkStart = 0;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      if (index > chunkStart) {
        output += sanitizeCssTokensRange(
          tokens,
          chunkStart,
          index,
          closeIndices,
          resolveResource,
          budget,
          0,
        );
        if (budget.exceeded) return null;
      }
      const parsed = consumeCssImportStatement(tokens, index, tokens.length, closeIndices, budget);
      if (budget.exceeded) return null;
      index = parsed.next;
      chunkStart = index;
      if (parsed.target !== null) {
        const importedCss = await resolveImportTarget(parsed.target);
        if (budget.exceeded) return null;
        if (importedCss) {
          const media = sanitizeCssTokensRange(
            tokens,
            parsed.mediaStart,
            parsed.mediaEnd,
            closeIndices,
            resolveResource,
            budget,
            0,
          ).trim();
          if (budget.exceeded) return null;
          output += media ? `@media ${media} {\n${importedCss}\n}` : importedCss;
        }
      }
      continue;
    }
    index += 1;
  }
  if (chunkStart < tokens.length) {
    output += sanitizeCssTokensRange(
      tokens,
      chunkStart,
      tokens.length,
      closeIndices,
      resolveResource,
      budget,
      0,
    );
    if (budget.exceeded) return null;
  }
  return stripImportantColorDeclarations(output);
}

async function resolveLocalStylesheet(
  stylesheetUrl: URL,
  visited: ReadonlySet<string>,
  depth = 0,
  importState: CssImportState = createCssImportState(),
): Promise<string | null> {
  if (depth > MAX_STYLESHEET_IMPORT_DEPTH || importState.parseBudget.exceeded) return null;
  let raw: string;
  try {
    const response = await fetch(stylesheetUrl);
    if (!response.ok) return null;
    raw = await response.text();
  } catch {
    return null;
  }
  const tokens = tokenizeCss(raw, importState.parseBudget);
  if (importState.parseBudget.exceeded) return null;
  const resolveResource: CssResourceResolver = (reference) =>
    rewriteLocalCssResource(reference, stylesheetUrl);
  return sanitizeCssTokensWithImports(
    tokens,
    resolveResource,
    async (target) => {
      if (!isSafeEpubReference(target, 'stylesheet', stylesheetUrl.href)) return null;
      if (importState.remaining <= 0) return null;
      const embedded = decodeDataStylesheet(target);
      if (embedded !== null) {
        importState.remaining -= 1;
        return sanitizeCssWithBudget(embedded, stylesheetUrl.href, importState.parseBudget);
      }
      if (stylesheetUrl.protocol === 'blob:') return null;
      const decoded = decodedReference(target);
      const importedUrl = decoded ? resolveSameHostUrl(decoded, stylesheetUrl) : null;
      if (!importedUrl || !isLocalUrlObject(importedUrl, stylesheetUrl.href)) return null;
      if (visited.has(importedUrl.href)) return null;
      importState.remaining -= 1;
      return resolveLocalStylesheet(
        importedUrl,
        new Set([...visited, importedUrl.href]),
        depth + 1,
        importState,
      );
    },
    importState.parseBudget,
  );
}

async function loadLocalStylesheet(url: URL, cache: StylesheetCache): Promise<string | null> {
  const key = url.href;
  return rememberCachedStylesheet(key, () => resolveLocalStylesheet(url, new Set([key])), cache);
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

function archiveDirectoryOf(pathname: string): string {
  const slashIndex = pathname.lastIndexOf('/');
  return slashIndex >= 0 ? pathname.slice(0, slashIndex + 1) : '/';
}

function rewriteArchivedCssResource(
  reference: string,
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string,
  baseURI?: string | undefined,
): string | null {
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  const decoded = decodedReference(trimmed);
  if (!decoded) return null;
  if (decoded.startsWith('#') || decoded.toLowerCase().startsWith('blob:')) return decoded;
  const assetUrl = resolveArchiveUrl(decoded, stylesheetPath);
  if (!assetUrl) return null;
  const cachedUrl =
    archive.urlCache?.[assetUrl.pathname] ?? archive.urlCache?.[assetUrl.pathname.slice(1)];
  if (cachedUrl !== undefined) {
    return isSafeEpubReference(cachedUrl, 'resource', baseURI) ? cachedUrl : null;
  }
  return relativeArchivePath(sectionDirectory, assetUrl.pathname);
}

async function resolveArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string,
  visited: ReadonlySet<string>,
  depth = 0,
  importState: CssImportState = createCssImportState(),
  baseURI?: string | undefined,
  isAborted?: (() => boolean) | undefined,
): Promise<string | null> {
  if (
    depth > MAX_STYLESHEET_IMPORT_DEPTH ||
    !archive.getText ||
    isAborted?.() ||
    importState.parseBudget.exceeded
  ) {
    return null;
  }
  let raw: string | undefined;
  try {
    raw = await archive.getText(stylesheetPath);
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || isAborted?.()) return null;

  const tokens = tokenizeCss(raw, importState.parseBudget);
  if (importState.parseBudget.exceeded) return null;
  const resolveResource: CssResourceResolver = (reference) =>
    rewriteArchivedCssResource(reference, archive, stylesheetPath, sectionDirectory, baseURI);
  return sanitizeCssTokensWithImports(
    tokens,
    resolveResource,
    async (target) => {
      if (isAborted?.() || !isSafeEpubReference(target, 'stylesheet', baseURI)) return null;
      if (importState.remaining <= 0) return null;
      const embedded = decodeDataStylesheet(target);
      if (embedded !== null) {
        importState.remaining -= 1;
        return sanitizeCssWithBudget(embedded, baseURI, importState.parseBudget);
      }
      const decoded = decodedReference(target);
      const importedUrl = decoded ? resolveArchiveUrl(decoded, stylesheetPath) : null;
      if (!importedUrl || visited.has(importedUrl.pathname)) return null;
      importState.remaining -= 1;
      return resolveArchivedStylesheet(
        archive,
        importedUrl.pathname,
        sectionDirectory,
        new Set([...visited, importedUrl.pathname]),
        depth + 1,
        importState,
        baseURI,
        isAborted,
      );
    },
    importState.parseBudget,
  );
}

async function loadArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string,
  cache: StylesheetCache,
  baseURI?: string | undefined,
  isAborted?: (() => boolean) | undefined,
): Promise<string | null> {
  if (!archive.getText || isAborted?.()) return null;
  const hasCachedUrls = Boolean(archive.urlCache && Object.keys(archive.urlCache).length > 0);
  const key = `archive:${hasCachedUrls ? 'cached' : 'rel'}:${sectionDirectory}->${stylesheetPath}`;
  return rememberCachedStylesheet(
    key,
    () =>
      resolveArchivedStylesheet(
        archive,
        stylesheetPath,
        sectionDirectory,
        new Set([stylesheetPath]),
        0,
        createCssImportState(),
        baseURI,
        isAborted,
      ),
    cache,
  );
}

async function sanitizeStyleBlockCss(
  value: string,
  document: Document,
  resolveStylesheet: StylesheetResolver,
): Promise<string> {
  const importState = createCssImportState();
  if (!CSS_REQUIRES_TOKENIZATION.test(value)) {
    if (!validatePlainCssBounds(value, importState.parseBudget)) return '';
    return stripImportantColorDeclarations(value);
  }
  const tokens = tokenizeCss(value, importState.parseBudget);
  if (importState.parseBudget.exceeded) return '';
  const resolveResource: CssResourceResolver = (reference) =>
    defaultCssResourceResolver(reference, document.baseURI);
  const sanitized = await sanitizeCssTokensWithImports(
    tokens,
    resolveResource,
    async (target) => {
      if (!isSafeEpubReference(target, 'stylesheet', document.baseURI)) return null;
      if (importState.remaining <= 0) return null;
      importState.remaining -= 1;
      const embedded = decodeDataStylesheet(target);
      if (embedded !== null) {
        return sanitizeCssWithBudget(embedded, document.baseURI, importState.parseBudget);
      }
      return resolveStylesheet(target, document);
    },
    importState.parseBudget,
  );
  return sanitized ?? '';
}

async function sanitizeStylesheets(
  document: Document,
  links: HTMLLinkElement[],
  resolveStylesheet: StylesheetResolver,
): Promise<void> {
  if (!links.length) return;
  await Promise.all(
    links.map(async (link) => {
      const href = (link.getAttribute('href') ?? '').trim();
      if (!href) {
        link.remove();
        return;
      }
      const placeholder = document.createComment('');
      link.replaceWith(placeholder);
      const embedded = decodeDataStylesheet(href);
      const stylesheet =
        embedded !== null
          ? sanitizeCssWithBudget(embedded, document.baseURI, createCssParseBudget())
          : await resolveStylesheet(href, document);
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
    document.querySelector('head') ??
    document.documentElement.insertBefore(
      createEpubElement(document, 'head'),
      document.documentElement.firstChild,
    );
  const existing = [...head.children].find(
    (element) =>
      element.localName === 'meta' &&
      element.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
      element.getAttribute('content') === EPUB_CONTENT_SECURITY_POLICY,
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

function nextElementSkippingChildren(node: Element, root: Element): Element | null {
  let cursor: Element | null = node;
  while (cursor && cursor !== root) {
    if (cursor.nextElementSibling) return cursor.nextElementSibling;
    cursor = cursor.parentElement;
  }
  return null;
}

function hasHttpEquivAttribute(element: Element): boolean {
  if (element.hasAttribute('http-equiv')) return true;
  return (
    element.hasAttributes() &&
    element
      .getAttributeNames()
      .some((attributeName) => attributeName.toLowerCase() === 'http-equiv')
  );
}

function hasCaseInsensitiveAttributeValue(
  element: Element,
  targetAttribute: string,
  expectedValue: string,
): boolean {
  const direct = element.getAttribute(targetAttribute);
  if (direct !== null && direct.trim().toLowerCase() === expectedValue) return true;
  if (!element.hasAttributes()) return false;
  for (const attributeName of element.getAttributeNames()) {
    if (attributeName.toLowerCase() === targetAttribute) {
      return (element.getAttribute(attributeName) ?? '').trim().toLowerCase() === expectedValue;
    }
  }
  return false;
}

function replaceWithNormalizedElement<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  element: Element,
  tagName: K,
): HTMLElementTagNameMap[K] {
  const replacement = createEpubElement(document, tagName);
  if (element.hasAttributes()) {
    for (const attributeName of element.getAttributeNames()) {
      replacement.setAttribute(attributeName, element.getAttribute(attributeName) ?? '');
    }
  }
  replacement.textContent = element.textContent ?? '';
  element.replaceWith(replacement);
  return replacement;
}

function sanitizeXmlToHtmlHazards(document: Document): boolean {
  const initialRoot = document.documentElement;
  if (!initialRoot) return false;

  if (
    initialRoot.localName.toLowerCase() === 'parsererror' ||
    document.getElementsByTagName('parsererror').length > 0
  ) {
    while (document.firstChild) {
      document.removeChild(document.firstChild);
    }
    const html = document.createElementNS('http://www.w3.org/1999/xhtml', 'html');
    const head = document.createElementNS('http://www.w3.org/1999/xhtml', 'head');
    const body = document.createElementNS('http://www.w3.org/1999/xhtml', 'body');
    html.append(head, body);
    document.appendChild(html);
    installEpubContentPolicy(document);
    return false;
  }

  const doctype = document.doctype;
  if (
    doctype &&
    (doctype.name.toLowerCase() !== 'html' ||
      Boolean(doctype.publicId) ||
      Boolean(doctype.systemId) ||
      Boolean((doctype as DocumentType & { internalSubset?: string | null }).internalSubset) ||
      new XMLSerializer().serializeToString(doctype).includes('['))
  ) {
    const safeDoctype = document.implementation?.createDocumentType?.('html', '', '');
    if (safeDoctype) {
      doctype.replaceWith(safeDoctype);
    } else {
      doctype.remove();
    }
  }

  const walker = document.createTreeWalker(
    document,
    NodeFilter.SHOW_COMMENT |
      NodeFilter.SHOW_PROCESSING_INSTRUCTION |
      NodeFilter.SHOW_CDATA_SECTION,
  );
  const xmlNodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    xmlNodes.push(node);
  }
  for (const node of xmlNodes) {
    if (node.nodeType === Node.CDATA_SECTION_NODE) {
      node.parentNode?.replaceChild(document.createTextNode(node.nodeValue ?? ''), node);
    } else {
      node.parentNode?.removeChild(node);
    }
  }

  return Boolean(document.documentElement);
}

export async function sanitizeEpubDocument(
  document: Document,
  stylesheetCache: StylesheetCache = new Map(),
  resolveStylesheet?: StylesheetResolver | undefined,
): Promise<void> {
  if (!sanitizeXmlToHtmlHazards(document)) return;
  const root = document.documentElement;
  if (!root) return;

  const effectiveResolver: StylesheetResolver =
    resolveStylesheet ??
    ((href, currentDocument) =>
      isLocalContentUrl(href, currentDocument)
        ? loadLocalStylesheet(new URL(href, currentDocument.baseURI), stylesheetCache)
        : Promise.resolve(null));

  const inlineStyles: HTMLStyleElement[] = [];
  const stylesheetLinks: HTMLLinkElement[] = [];
  let seenSafeBase = false;
  let seenPolicy = false;

  let current: Element | null = root;
  while (current) {
    let element: Element = current;
    const tag = element.localName.toLowerCase();

    if (FORBIDDEN_EPUB_ELEMENTS.has(tag)) {
      const next = nextElementSkippingChildren(element, root);
      element.remove();
      current = next;
      continue;
    }

    if (tag === 'title') {
      const titleText = element.textContent ?? '';
      if (!titleText) {
        const next = nextElementSkippingChildren(element, root);
        element.remove();
        current = next;
        continue;
      }
      if (element.localName !== 'title' && element !== root) {
        element = replaceWithNormalizedElement(document, element, 'title');
      } else if (
        element.childNodes.length !== 1 ||
        element.firstChild?.nodeType !== Node.TEXT_NODE
      ) {
        element.textContent = titleText;
      }
    } else if (tag === 'style' && element.localName !== 'style' && element !== root) {
      element = replaceWithNormalizedElement(document, element, 'style');
    }

    if (tag === 'meta') {
      if (hasCaseInsensitiveAttributeValue(element, 'name', 'referrer')) {
        const next = nextElementSkippingChildren(element, root);
        element.remove();
        current = next;
        continue;
      }
      if (hasHttpEquivAttribute(element)) {
        if (
          !seenPolicy &&
          element.parentElement?.localName.toLowerCase() === 'head' &&
          element.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
          element.getAttribute('content') === EPUB_CONTENT_SECURITY_POLICY
        ) {
          seenPolicy = true;
        } else {
          const next = nextElementSkippingChildren(element, root);
          element.remove();
          current = next;
          continue;
        }
      }
    }

    if (tag === 'base') {
      const href = element.getAttribute('href') ?? '';
      if (seenSafeBase || !isSafeBaseReference(href, document)) {
        const next = nextElementSkippingChildren(element, root);
        element.remove();
        current = next;
        continue;
      }
      seenSafeBase = true;
    }

    const isStylesheetLink =
      tag === 'link' && STYLESHEET_REL_TOKEN.test(element.getAttribute('rel') ?? '');
    if (tag === 'link' && !isStylesheetLink) {
      const next = nextElementSkippingChildren(element, root);
      element.remove();
      current = next;
      continue;
    }

    if (element.hasAttributes()) {
      for (const attributeName of element.getAttributeNames()) {
        const name = attributeName.toLowerCase();
        const colonIndex = name.indexOf(':');
        const localName = colonIndex >= 0 ? name.slice(colonIndex + 1) : name;
        if (
          name === SAVED_TABINDEX_ATTR ||
          name === 'data-turnleaf-sanitized' ||
          name === 'srcdoc' ||
          localName === 'srcdoc' ||
          name === 'xml:base' ||
          name.startsWith('on') ||
          localName.startsWith('on') ||
          name === 'ping' ||
          localName === 'ping'
        ) {
          element.removeAttribute(attributeName);
          continue;
        }
        if (
          name === 'srcset' ||
          localName === 'srcset' ||
          name === 'imagesrcset' ||
          localName === 'imagesrcset'
        ) {
          const value = element.getAttribute(attributeName) ?? '';
          const safeSrcset = sanitizeSrcset(value, document.baseURI);
          if (!safeSrcset) element.removeAttribute(attributeName);
          else if (safeSrcset !== value) element.setAttribute(attributeName, safeSrcset);
          continue;
        }
        if (name === 'style' || localName === 'style') {
          const value = element.getAttribute(attributeName) ?? '';
          const safeStyle = sanitizeInlineStyleCss(value, document.baseURI);
          if (!safeStyle) element.removeAttribute(attributeName);
          else if (safeStyle !== value) element.setAttribute(attributeName, safeStyle);
          continue;
        }
        if (tag === 'base' && (name === 'href' || localName === 'href')) continue;
        if (!RESOURCE_ATTRIBUTES.has(name) && !RESOURCE_ATTRIBUTES.has(localName)) continue;
        const isHref = name === 'href' || localName === 'href';
        const isSrc = name === 'src' || localName === 'src';
        const isMediaSource =
          isSrc &&
          (tag === 'audio' ||
            tag === 'video' ||
            (tag === 'source' &&
              ['audio', 'video'].includes(element.parentElement?.localName.toLowerCase() ?? '')));
        const value = element.getAttribute(attributeName) ?? '';
        const kind: EpubReferenceKind =
          isHref && (tag === 'a' || tag === 'area')
            ? 'link'
            : isHref && isStylesheetLink
              ? 'stylesheet'
              : isMediaSource
                ? 'media'
                : 'resource';
        if (!isSafeEpubReference(value, kind, document.baseURI)) {
          element.removeAttribute(attributeName);
        }
      }
    }

    if (tag === 'style') {
      const styleId = (element.getAttribute('id') ?? '').toLowerCase();
      if (styleId.startsWith(EPUBJS_THEME_STYLE_PREFIX)) {
        if (!element.textContent) element.textContent = ' ';
      } else {
        inlineStyles.push(element as HTMLStyleElement);
      }
    } else if (isStylesheetLink) {
      if (element.hasAttribute('href')) {
        stylesheetLinks.push(element as HTMLLinkElement);
      } else {
        const next = nextElementSkippingChildren(element, root);
        element.remove();
        current = next;
        continue;
      }
    }

    if (tag === 'title') {
      current = nextElementSkippingChildren(element, root);
    } else {
      current = element.firstElementChild ?? nextElementSkippingChildren(element, root);
    }
  }

  if (!document.documentElement) return;
  installEpubContentPolicy(document);

  if (inlineStyles.length > 0) {
    await Promise.all(
      inlineStyles.map(async (style) => {
        const rawCss = style.textContent ?? '';
        if (style.id.toLowerCase().startsWith(EPUBJS_THEME_STYLE_PREFIX) && !rawCss.trim()) return;
        const safeCss = await sanitizeStyleBlockCss(rawCss, document, effectiveResolver);
        if (!safeCss.trim()) {
          if (!style.id.toLowerCase().startsWith(EPUBJS_THEME_STYLE_PREFIX)) style.remove();
          return;
        }
        if (safeCss !== rawCss) style.textContent = safeCss;
      }),
    );
  }

  await sanitizeStylesheets(document, stylesheetLinks, effectiveResolver);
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
}

const spineHookGuards = new WeakMap<object, SpineHookGuardState>();

function stripReservedEpubStyleIds(document: Document): void {
  document.querySelectorAll<HTMLElement>('[id]').forEach((element) => {
    if (element.id.toLowerCase().startsWith(EPUBJS_THEME_STYLE_PREFIX)) {
      element.removeAttribute('id');
    }
  });
}

export interface EpubSpineSanitizerOptions {
  isAborted?: (() => boolean) | undefined;
  onError?: ((error: Error) => void) | undefined;
  sanitizedDocuments?: WeakSet<Document> | undefined;
}

export function registerEpubSpineSanitizer(
  book: EpubBookLike,
  stylesheetCache: StylesheetCache = new Map(),
  options?: EpubSpineSanitizerOptions | undefined,
): { contentHook: EpubSpineContentHook; hookTask: AnySpineHookFn } {
  const contentHook = book?.spine?.hooks?.content;
  if (
    !contentHook ||
    typeof contentHook !== 'object' ||
    typeof contentHook.register !== 'function' ||
    typeof contentHook.trigger !== 'function' ||
    typeof contentHook.list !== 'function'
  ) {
    const error = new Error('EPUB spine content sanitizer hook is unavailable.');
    options?.onError?.(error);
    throw error;
  }

  let guard = spineHookGuards.get(contentHook);
  if (!guard) {
    const originalRegister = contentHook.register;
    const originalTrigger = contentHook.trigger;
    const originalList = contentHook.list;
    const wrappedTasks = new WeakMap<AnySpineHookFn, AnySpineHookFn>();
    const sanitizers = new Set<SpineSanitizerRegistration>();
    guard = { originalRegister, wrappedTasks, sanitizers };
    spineHookGuards.set(contentHook, guard);

    const existingHooks = originalList.call(contentHook);
    if (Array.isArray(existingHooks)) {
      for (let index = 0; index < existingHooks.length; index += 1) {
        const entry = existingHooks[index];
        if (typeof entry === 'function') {
          existingHooks[index] = toAsyncSafeSpineHookFn(entry as AnySpineHookFn, wrappedTasks);
        }
      }
    }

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

    contentHook.trigger = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const activeSanitizers = [...sanitizers].filter((entry) => !entry.isAborted?.());
      try {
        if (typeof contentHook.list !== 'function') {
          throw new Error('EPUB spine content sanitizer hook is unavailable.');
        }
        const registered = contentHook.list();
        for (const entry of activeSanitizers) {
          if (!Array.isArray(registered) || !registered.includes(entry.task)) {
            throw new Error('EPUB spine content sanitizer hook was removed before render.');
          }
        }
        const result = await originalTrigger.apply(this, args);
        const doc = args[0];
        if (doc && typeof doc === 'object') {
          for (const entry of activeSanitizers) {
            if (!entry.isAborted?.() && !entry.sanitizedDocuments.has(doc as Document)) {
              throw new Error(
                'EPUB spine content sanitizer did not complete before serialization.',
              );
            }
          }
        }
        return result;
      } catch (error) {
        const normalized = normalizeError(error, 'EPUB spine content sanitizer failed.');
        for (const entry of activeSanitizers) {
          entry.onError?.(normalized);
        }
        throw normalized;
      }
    };
  }

  const sanitizedDocuments = options?.sanitizedDocuments ?? new WeakSet<Document>();
  const sanitizeSpineContent = async (document: Document, section: SpineSection): Promise<void> => {
    stripReservedEpubStyleIds(document);
    await sanitizeEpubDocument(document, stylesheetCache, async (href, currentDocument) => {
      if (options?.isAborted?.()) return null;
      if (href.toLowerCase().startsWith('blob:')) {
        return isSameOriginBlobUrl(href, currentDocument.baseURI)
          ? loadLocalStylesheet(new URL(href), stylesheetCache)
          : null;
      }
      const sectionPath = section?.url ?? section?.href;
      if (book.archive?.getText && sectionPath) {
        const sectionUrl = resolveArchiveUrl(sectionPath, '/');
        const stylesheetUrl = sectionUrl ? resolveArchiveUrl(href, sectionUrl.pathname) : null;
        if (!stylesheetUrl || !sectionUrl) return null;
        return loadArchivedStylesheet(
          book.archive,
          stylesheetUrl.pathname,
          archiveDirectoryOf(sectionUrl.pathname),
          stylesheetCache,
          currentDocument.baseURI,
          options?.isAborted,
        );
      }
      if (book.archived) return null;
      if (isLocalContentUrl(href, currentDocument)) {
        return loadLocalStylesheet(new URL(href, currentDocument.baseURI), stylesheetCache);
      }
      return null;
    });
    if (!options?.isAborted?.()) {
      sanitizedDocuments.add(document);
    }
  };

  const wrappedSanitize = toAsyncSafeSpineHookFn(
    sanitizeSpineContent as AnySpineHookFn,
    guard.wrappedTasks,
  );
  const registration: SpineSanitizerRegistration = {
    task: wrappedSanitize,
    rawTask: sanitizeSpineContent as AnySpineHookFn,
    sanitizedDocuments,
    isAborted: options?.isAborted,
    onError: options?.onError,
  };

  try {
    guard.originalRegister.call(
      contentHook,
      wrappedSanitize as (document: Document, section: SpineSection) => Promise<void>,
    );
    const registered = contentHook.list();
    if (!Array.isArray(registered) || !registered.includes(wrappedSanitize)) {
      throw new Error('EPUB spine content sanitizer hook failed to register.');
    }
  } catch (error) {
    const normalized = normalizeError(
      error,
      'EPUB spine content sanitizer hook registration failed.',
    );
    options?.onError?.(normalized);
    throw normalized;
  }

  guard.sanitizers.add(registration);
  return { contentHook, hookTask: wrappedSanitize };
}

function observeSpineAssignment(book: object, onSpineChange: () => void): void {
  let currentSpine = (book as { spine?: unknown }).spine;
  try {
    Object.defineProperty(book, 'spine', {
      configurable: true,
      enumerable: true,
      get: () => currentSpine,
      set: (nextSpine: unknown) => {
        currentSpine = nextSpine;
        onSpineChange();
      },
    });
  } catch {
    // Non-configurable mock properties are validated in assertSpineSanitizerReady().
  }
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly sanitizedDocuments = new WeakSet<Document>();
  private readonly patchedSpineHooks = new WeakMap<object, AnySpineHookFn>();
  private readonly patchedSections = new WeakSet<object>();
  private readonly patchedManagers = new WeakSet<object>();
  private installedSpineContentHook: EpubSpineContentHook | null = null;
  private installedSpineHookTask: AnySpineHookFn | null = null;
  private spineSanitizerError: Error | null = null;
  private rejectSpineSanitizerFailed: ((error: Error) => void) | null = null;
  private readonly spineSanitizerFailedPromise: Promise<never>;
  private destroyed = false;
  private bookDestroyed = false;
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

  constructor(private readonly bookUrl: string | ArrayBuffer) {
    this.spineSanitizerFailedPromise = new Promise<never>((_, reject) => {
      this.rejectSpineSanitizerFailed = reject;
    });
    this.spineSanitizerFailedPromise.catch(() => {});

    this.book = ePub(bookUrl as string);
    const book = this.book as unknown as EpubBookLike & object;
    this.installSpineSanitizer(book);
    observeSpineAssignment(book, () => {
      if (!this.destroyed) this.installSpineSanitizer(book);
    });
    void book.loaded?.spine?.then(
      () => {
        if (!this.destroyed) this.installSpineSanitizer(book);
      },
      () => {},
    );
  }

  private recordSpineSanitizerFailure(error: unknown, abortSession: boolean): Error {
    const normalized = normalizeError(
      error,
      'EPUB spine content sanitizer hook could not be installed.',
    );
    this.spineSanitizerError ??= normalized;
    this.rejectSpineSanitizerFailed?.(this.spineSanitizerError);
    (
      this.rendition as unknown as {
        starting?: { promise?: Promise<unknown>; reject?: (reason: unknown) => void };
      } | null
    )?.starting?.promise?.catch?.(() => {});
    (
      this.rendition as unknown as {
        starting?: { reject?: (reason: unknown) => void };
      } | null
    )?.starting?.reject?.(this.spineSanitizerError);
    if (abortSession) this.destroy();
    return this.spineSanitizerError;
  }

  private installSpineSanitizerOnTarget(targetBook: EpubBookLike): {
    contentHook: EpubSpineContentHook;
    hookTask: AnySpineHookFn;
  } | null {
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
        const registered = contentHook.list();
        if (!Array.isArray(registered) || !registered.includes(existingTask)) {
          this.recordSpineSanitizerFailure(
            new Error('EPUB spine content sanitizer hook was cleared before render.'),
            true,
          );
          return null;
        }
        return { contentHook, hookTask: existingTask };
      }
    }

    try {
      const installed = registerEpubSpineSanitizer(targetBook, this.stylesheetCache, {
        isAborted: () => this.destroyed && this.spineSanitizerError === null,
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
    const installed = this.installSpineSanitizerOnTarget(book);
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
          const sectionInstalled = this.installSpineSanitizerOnTarget({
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

        if (typeof section.load === 'function' && !this.patchedSections.has(section)) {
          this.patchedSections.add(section);
          const originalLoad = section.load;
          section.load = async (request) => {
            this.assertSpineSanitizerReady();
            const loaded = await originalLoad.call(section, request);
            const sectionDoc = section.document;
            const abortedCleanly = this.destroyed && this.spineSanitizerError === null;
            if (!abortedCleanly && (!sectionDoc || !this.sanitizedDocuments.has(sectionDoc))) {
              throw this.recordSpineSanitizerFailure(
                new Error('EPUB chapter was not sanitized before serialization.'),
                false,
              );
            }
            return loaded;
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
      typeof contentHook.register !== 'function' ||
      typeof contentHook.trigger !== 'function' ||
      typeof contentHook.list !== 'function'
    ) {
      throw this.recordSpineSanitizerFailure(
        new Error('EPUB spine content sanitizer hook is unavailable.'),
        false,
      );
    }
    const registered = contentHook.list();
    if (
      !Array.isArray(registered) ||
      !this.installedSpineHookTask ||
      !registered.includes(this.installedSpineHookTask)
    ) {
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
  ): Promise<void> {
    try {
      await this.openSession(
        target,
        cfi,
        serverXPath,
        serverPercentage,
        appearance,
        onLocation,
        onTap,
        onSelection,
        onKeyboardNavigation,
      );
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private async openSession(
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
    this.assertSpineSanitizerReady();
    if (this.destroyed) return;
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
      const startCfi = this.userNavigationStartCfi ?? this.current?.start.cfi ?? null;
      const isUserNavigation =
        this.userNavigationPending &&
        (startCfi ? startCfi !== location.start.cfi : !this.reflowPending);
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
    this.renderedListener = () => {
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
        eventTarget?.closest?.(
          'button, audio, video, input, select, textarea, [contenteditable="true"]',
        )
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
    this.assertSpineSanitizerReady();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    this.installViewExpansion(this.rendition);
    if (cfi) {
      try {
        if (await this.displayAtGeneration(cfi, restoreGeneration)) return;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        void error;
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
    this.assertSpineSanitizerReady();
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
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      void error;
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
    const book = this.book as unknown as EpubBookLike & { destroy?: () => void };
    const revokeBookBlobs = () => {
      const urls = new Set([
        ...Object.values(book.archive?.urlCache ?? {}),
        ...(book.resources?.replacementUrls ?? []),
      ]);
      for (const url of urls) {
        if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
      }
    };
    const finalizeBookDestroy = () => {
      if (this.bookDestroyed) return;
      this.bookDestroyed = true;
      revokeBookBlobs();
      try {
        book.destroy?.();
      } catch {
        // Ignore teardown errors when epub.js hooks were absent or partially initialized.
      }
    };
    revokeBookBlobs();
    const hasPendingUnpack =
      (typeof this.bookUrl === 'string' ? this.bookUrl.length > 0 : true) &&
      !book.isOpen &&
      typeof book.opened?.then === 'function';
    if (hasPendingUnpack) {
      void book.opened!.then(finalizeBookDestroy, finalizeBookDestroy);
    } else {
      finalizeBookDestroy();
    }
  }

  private async prepareContents(contents: Contents): Promise<void> {
    const readiness = this.getContentReadiness(contents);
    try {
      await this.harden(contents);
      this.registerContentFocusAndLinks(contents);
      this.syncVisibleColumnLinks();
    } finally {
      readiness.resolve();
    }
  }

  private async harden(contents: Contents): Promise<void> {
    if (!this.sanitizedDocuments.has(contents.document)) {
      await sanitizeEpubDocument(contents.document, this.stylesheetCache);
      if (!this.destroyed) {
        this.sanitizedDocuments.add(contents.document);
      }
    }
    if (!this.destroyed && this.themeCss) {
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
    if (!manager || typeof manager.createView !== 'function' || this.patchedManagers.has(manager)) {
      return;
    }
    this.patchedManagers.add(manager);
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
          'a[href], area[href], audio, video, button, input, select, textarea, [tabindex]',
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
    this.assertSpineSanitizerReady();
    this.displayOperationCount += 1;
    const rendition = this.rendition as
      | (Rendition & {
          on?: (event: string, handler: (error: unknown) => void) => void;
          off?: (event: string, handler: (error: unknown) => void) => void;
        })
      | null;
    let displayErrorListener: ((error: unknown) => void) | null = null;
    const displayErrorPromise = new Promise<never>((_, reject) => {
      displayErrorListener = (error: unknown) => {
        reject(normalizeError(error, 'EPUB section display failed.'));
      };
    });
    displayErrorPromise.catch(() => {});
    if (displayErrorListener && typeof rendition?.on === 'function') {
      rendition.on('displayerror', displayErrorListener);
    }
    try {
      const result = await Promise.race([
        operation(),
        displayErrorPromise,
        this.spineSanitizerFailedPromise,
      ]);
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return result;
    } finally {
      if (displayErrorListener && typeof rendition?.off === 'function') {
        rendition.off('displayerror', displayErrorListener);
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
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      void error;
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
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      void error;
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
