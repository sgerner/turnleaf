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

interface EpubTocItem {
  label: string;
  href: string;
  subitems?: EpubTocItem[];
}

const TURNLEAF_STYLE_ID = 'epubjs-inserted-css-turnleaf';
const TURNLEAF_REFLOW_STYLE_ID = 'epubjs-inserted-css-turnleaf-reflow';
const TURNLEAF_REFLOW_CSS = [
  'a, li, blockquote, code, th, td { overflow-wrap: anywhere; }',
  'pre, pre code { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100% !important; box-sizing: border-box; }',
  'table { width: 100%; max-width: 100% !important; table-layout: fixed; box-sizing: border-box; }',
  '.sr-only { position: absolute !important; width: 1px !important; height: 1px !important; padding: 0 !important; margin: -1px !important; overflow: hidden !important; clip: rect(0, 0, 0, 0) !important; clip-path: inset(50%) !important; white-space: nowrap !important; border: 0 !important; }',
].join('\n');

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
  locationOf?: ((...args: unknown[]) => { left: number; top: number }) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface RenditionViewCollection {
  forEach?: ((callback: (view: ExpandableView) => void) => void) | undefined;
}

interface ExpandableRendition {
  q?:
    | {
        running?: unknown;
        defered?: { promise?: Promise<unknown> | undefined } | undefined;
      }
    | undefined;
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
        resize?: ((...args: unknown[]) => unknown) | undefined;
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
const AUTHOR_STYLE_ATTR = 'data-turnleaf-author-style';
const SAVED_MEDIA_ATTR = 'data-turnleaf-media';
const AUTHOR_COLOR_PROPERTIES = new Set(['color', 'background', 'background-color']);
const DESCENDANT_COLOR_RESET_SELECTOR =
  ':where(body *:not(a):not(a *):not(svg):not(svg *):not(img):not(video):not(canvas))';
const PASSAGE_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';
const FOCUSABLE_LINK_SELECTOR = 'a[href], area[href]';
const SAVED_TABINDEX_ATTR = 'data-turnleaf-tabindex';
const VIEWPORT_RECT_EPSILON = 0.5;

export interface EpubArchiveLike {
  getText?:
    ((url: string, encoding?: string) => Promise<string | undefined> | undefined) | undefined;
  urlCache?: Record<string, string> | undefined;
}

export interface EpubResourcesLike {
  urls?: string[] | undefined;
  cssUrls?: string[] | undefined;
  replacementUrls?: string[] | undefined;
  settings?:
    | {
        resolver?: ((href: string) => string) | undefined;
      }
    | undefined;
}

export interface EpubStylesheetSource {
  archive?: EpubArchiveLike | null | undefined;
  resources?: EpubResourcesLike | null | undefined;
  resolvePath?: ((href: string) => string | undefined) | undefined;
  sectionHref?: string | null | undefined;
  publisherStyles?: boolean | undefined;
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
      const match = statement.match(/@import\s+(?:url\(\s*)?(['"]?)([^'"\s);]+)\1\s*\)?/i);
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

function isInjectedThemeStyle(style: Element): boolean {
  return (style.getAttribute('id') ?? '').startsWith('epubjs-inserted-css-');
}

function markAuthorStyle(style: Element, publisherStyles: boolean): void {
  if (isInjectedThemeStyle(style)) return;
  if (!style.hasAttribute(AUTHOR_STYLE_ATTR)) {
    style.setAttribute(AUTHOR_STYLE_ATTR, '');
    const initialMedia = style.getAttribute('media');
    style.setAttribute(SAVED_MEDIA_ATTR, initialMedia === 'not all' ? '' : (initialMedia ?? ''));
  }
  if (!publisherStyles) {
    const currentMedia = style.getAttribute('media');
    if (currentMedia !== 'not all') {
      style.setAttribute(SAVED_MEDIA_ATTR, currentMedia ?? '');
      style.setAttribute('media', 'not all');
    }
    return;
  }
  if (style.hasAttribute(SAVED_MEDIA_ATTR)) {
    const saved = style.getAttribute(SAVED_MEDIA_ATTR) ?? '';
    if (saved) style.setAttribute('media', saved);
    else style.removeAttribute('media');
  } else if (style.getAttribute('media') === 'not all') {
    style.removeAttribute('media');
  }
}

function syncAuthorStyles(document: Document, publisherStyles: boolean): void {
  document.querySelectorAll('style').forEach((style) => {
    markAuthorStyle(style, publisherStyles);
  });
}

function sanitizeViewportMeta(document: Document): void {
  document.querySelectorAll('meta').forEach((meta) => {
    if ((meta.getAttribute('name') ?? '').trim().toLowerCase() !== 'viewport') return;
    const content = meta.getAttribute('content') ?? '';
    const tokens = content
      .split(',')
      .map((token) => token.trim())
      .filter(Boolean)
      .filter((token) => {
        const [rawKey = '', rawValue = ''] = token.split('=');
        const key = rawKey.trim().toLowerCase();
        const value = rawValue.trim().toLowerCase();
        if (key === 'user-scalable' && (value === 'no' || value === '0' || value === 'false')) {
          return false;
        }
        if (key === 'maximum-scale') {
          const numeric = Number.parseFloat(value);
          if (!Number.isFinite(numeric) || numeric < 5) return false;
        }
        return true;
      });
    if (tokens.length > 0) meta.setAttribute('content', tokens.join(', '));
    else meta.remove();
  });
}

function normalizeArchivePath(value: string): string {
  const withoutFragment = value.split('#')[0]?.split('?')[0]?.trim() ?? '';
  if (!withoutFragment) return '/';
  try {
    return new URL(
      withoutFragment.startsWith('/') ? withoutFragment : `/${withoutFragment}`,
      'https://epub.internal/',
    ).pathname;
  } catch {
    return withoutFragment.startsWith('/') ? withoutFragment : `/${withoutFragment}`;
  }
}

function resolveRelativeArchivePath(href: string, baseArchivePath: string): string {
  const normalizedBase = normalizeArchivePath(baseArchivePath);
  try {
    return new URL(href, `https://epub.internal${normalizedBase}`).pathname;
  } catch {
    return normalizeArchivePath(href);
  }
}

function resolveManifestPath(href: string, source?: EpubStylesheetSource): string {
  const trimmed = href.split('#')[0]?.split('?')[0]?.trim() ?? '';
  if (!trimmed) return '/';
  const resolved =
    source?.resolvePath?.(trimmed) ?? source?.resources?.settings?.resolver?.(trimmed);
  if (typeof resolved === 'string' && resolved.trim() && !/^[a-z][a-z\d+.-]*:/i.test(resolved)) {
    return normalizeArchivePath(resolved);
  }
  return normalizeArchivePath(trimmed);
}

function buildAssetReplacementMap(source?: EpubStylesheetSource): Map<string, string> {
  const replacements = new Map<string, string>();
  const urlCache = source?.archive?.urlCache;
  if (urlCache) {
    for (const [archivePath, replacement] of Object.entries(urlCache)) {
      if (typeof replacement === 'string' && isSafeEpubReference(replacement, 'resource')) {
        replacements.set(normalizeArchivePath(archivePath), replacement);
      }
    }
  }
  const urls = source?.resources?.urls;
  const replacementUrls = source?.resources?.replacementUrls;
  if (Array.isArray(urls) && Array.isArray(replacementUrls)) {
    const count = Math.min(urls.length, replacementUrls.length);
    for (let index = 0; index < count; index += 1) {
      const manifestHref = urls[index];
      const replacement = replacementUrls[index];
      if (
        typeof manifestHref === 'string' &&
        typeof replacement === 'string' &&
        isSafeEpubReference(replacement, 'resource')
      ) {
        replacements.set(resolveManifestPath(manifestHref, source), replacement);
        replacements.set(normalizeArchivePath(manifestHref), replacement);
      }
    }
  }
  return replacements;
}

function resolveStylesheetArchiveCandidates(
  href: string,
  document: Document,
  source?: EpubStylesheetSource,
): string[] {
  const trimmed = href.trim();
  if (!trimmed) return [];
  const candidates: string[] = [];
  const pushCandidate = (candidate: string) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };

  const replacementUrls = source?.resources?.replacementUrls;
  const manifestUrls = source?.resources?.urls;
  if (Array.isArray(replacementUrls) && Array.isArray(manifestUrls)) {
    const index = replacementUrls.indexOf(trimmed);
    const manifestHref = index >= 0 ? manifestUrls[index] : undefined;
    if (typeof manifestHref === 'string') {
      pushCandidate(resolveManifestPath(manifestHref, source));
      pushCandidate(normalizeArchivePath(manifestHref));
    }
  }

  const urlCache = source?.archive?.urlCache;
  if (urlCache) {
    for (const [archivePath, cachedUrl] of Object.entries(urlCache)) {
      if (cachedUrl === trimmed) pushCandidate(normalizeArchivePath(archivePath));
    }
  }

  if (
    !/^[a-z][a-z\d+.-]*:/i.test(trimmed) &&
    !trimmed.startsWith('/') &&
    !trimmed.startsWith('\\') &&
    !trimmed.startsWith('#') &&
    isSafeEpubReference(trimmed, 'stylesheet')
  ) {
    const baseHref = document.querySelector('base')?.getAttribute('href')?.trim() ?? '';
    if (
      baseHref &&
      !/^[a-z][a-z\d+.-]*:/i.test(baseHref) &&
      !baseHref.startsWith('/') &&
      !baseHref.startsWith('\\')
    ) {
      pushCandidate(resolveRelativeArchivePath(trimmed, normalizeArchivePath(baseHref)));
    }
    if (source?.sectionHref) {
      pushCandidate(
        resolveRelativeArchivePath(trimmed, resolveManifestPath(source.sectionHref, source)),
      );
      pushCandidate(resolveRelativeArchivePath(trimmed, normalizeArchivePath(source.sectionHref)));
    }
    pushCandidate(resolveManifestPath(trimmed, source));
    pushCandidate(normalizeArchivePath(trimmed));
  }

  return candidates;
}

async function readArchiveText(
  archive: EpubArchiveLike,
  archivePath: string,
): Promise<string | null> {
  if (typeof archive.getText !== 'function') return null;
  try {
    const text = await archive.getText(archivePath);
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

function substituteArchivedCssUrls(
  cssText: string,
  cssArchivePath: string,
  source: EpubStylesheetSource,
  assetReplacements: Map<string, string>,
): string {
  if (assetReplacements.size === 0) return cssText;
  return cssText.replace(
    /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
    (whole, quote: string, rawUrl: string) => {
      const trimmed = rawUrl.trim();
      if (
        !trimmed ||
        trimmed.startsWith('#') ||
        /^[a-z][a-z\d+.-]*:/i.test(trimmed) ||
        !isSafeEpubReference(trimmed, 'resource')
      ) {
        return whole;
      }
      const hashIndex = trimmed.indexOf('#');
      const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
      const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex) : '';
      const cleanPath = beforeHash.split('?')[0]?.trim() ?? '';
      if (!cleanPath) return whole;
      const resolvedAsset = resolveRelativeArchivePath(cleanPath, cssArchivePath);
      const replacement =
        assetReplacements.get(resolvedAsset) ??
        assetReplacements.get(resolveManifestPath(cleanPath, source));
      if (!replacement) return whole;
      const substitutedUrl =
        replacement.startsWith('blob:') || replacement.startsWith('data:')
          ? replacement
          : `${replacement}${fragment}`;
      const safeQuote = quote || "'";
      return `url(${safeQuote}${substitutedUrl}${safeQuote})`;
    },
  );
}

async function loadArchivedStylesheetByPath(
  archivePath: string,
  cache: StylesheetCache,
  source: EpubStylesheetSource,
  assetReplacements: Map<string, string>,
  visited: Set<string> = new Set(),
): Promise<string | null> {
  const archive = source.archive;
  if (!archive || typeof archive.getText !== 'function') return null;
  const normalizedPath = normalizeArchivePath(archivePath);
  if (visited.has(normalizedPath)) return '';
  const cacheKey = `archive:${normalizedPath}`;
  if (visited.size === 0) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }

  const buildPromise = (async (): Promise<string | null> => {
    const rawCss = await readArchiveText(archive, normalizedPath);
    if (rawCss === null) return null;

    const nextVisited = new Set(visited);
    nextVisited.add(normalizedPath);

    const importMatches = [
      ...rawCss.matchAll(/@import\s+(?:url\(\s*)?(['"]?)([^'"\s);]+)\1\s*\)?\s*;?/gi),
    ];
    let expandedCss = rawCss;
    for (const match of importMatches) {
      const statement = match[0];
      const importRef = match[2]?.trim() ?? '';
      if (
        !importRef ||
        importRef.startsWith('#') ||
        /^[a-z][a-z\d+.-]*:/i.test(importRef) ||
        !isSafeEpubReference(importRef, 'stylesheet')
      ) {
        continue;
      }
      const importedPath = resolveRelativeArchivePath(importRef, normalizedPath);
      const importedCss = await loadArchivedStylesheetByPath(
        importedPath,
        cache,
        source,
        assetReplacements,
        nextVisited,
      );
      if (importedCss !== null) {
        expandedCss = expandedCss.replace(statement, importedCss);
      }
    }

    const withAssets = substituteArchivedCssUrls(
      expandedCss,
      normalizedPath,
      source,
      assetReplacements,
    );
    return sanitizeCss(withAssets);
  })();

  if (visited.size === 0) {
    if (cache.size >= 32) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, buildPromise);
    const result = await buildPromise;
    if (result === null && cache.get(cacheKey) === buildPromise) cache.delete(cacheKey);
    return result;
  }

  return buildPromise;
}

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

async function resolveStylesheetContent(
  href: string,
  document: Document,
  cache: StylesheetCache,
  source: EpubStylesheetSource | undefined,
  assetReplacements: Map<string, string>,
): Promise<string | null> {
  const embedded = decodeDataStylesheet(href);
  if (embedded) return sanitizeCss(embedded);

  if (source?.archive && typeof source.archive.getText === 'function') {
    const candidates = resolveStylesheetArchiveCandidates(href, document, source);
    for (const candidate of candidates) {
      const archived = await loadArchivedStylesheetByPath(
        candidate,
        cache,
        source,
        assetReplacements,
      );
      if (archived !== null) return archived;
    }
    if (href.trim().toLowerCase().startsWith('blob:')) {
      return null;
    }
  }

  return isLocalContentUrl(href, document)
    ? await loadLocalStylesheet(new URL(href, document.baseURI), cache)
    : null;
}

async function sanitizeStylesheets(
  document: Document,
  cache: StylesheetCache,
  source?: EpubStylesheetSource,
): Promise<void> {
  const publisherStyles = source?.publisherStyles ?? true;
  const assetReplacements = buildAssetReplacementMap(source);
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[href]')].filter((link) =>
    (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet'),
  );
  await Promise.all(
    links.map(async (link) => {
      const href = link.getAttribute('href') ?? '';
      const media = link.getAttribute('media');
      const style = document.createElement('style');
      if (media) style.setAttribute('media', media);
      link.replaceWith(style);
      const stylesheet = await resolveStylesheetContent(
        href,
        document,
        cache,
        source,
        assetReplacements,
      );
      if (stylesheet) {
        style.textContent = stylesheet;
        markAuthorStyle(style, publisherStyles);
      } else {
        style.remove();
      }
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
  source?: EpubStylesheetSource,
): Promise<void> {
  const publisherStyles = source?.publisherStyles ?? true;
  document.querySelectorAll('base').forEach((base) => {
    const href = base.getAttribute('href') ?? '';
    if (!isSafeBaseReference(href, document)) base.remove();
  });
  document
    .querySelectorAll('script, iframe, object, embed, form, meta[http-equiv]')
    .forEach((node) => node.remove());
  sanitizeViewportMeta(document);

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
    if (isInjectedThemeStyle(style)) return;
    const current = style.textContent;
    if (current) {
      style.textContent = sanitizeCss(current);
    }
    markAuthorStyle(style, publisherStyles);
  });
  await sanitizeStylesheets(document, stylesheetCache, source);
  installEpubContentPolicy(document);
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly contentReadiness = new WeakMap<Contents, ContentReadiness>();
  private readonly readyContents = new WeakSet<Contents>();
  private readonly viewportPatchedContents = new WeakSet<Contents>();
  private readonly pendingViewWaits = new Set<() => void>();
  private resizeRevision = 0;
  private activeInitialDisplay = false;
  private activeOpenWork: Promise<void> | null = null;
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
    const openWork = (async () => {
      await this.rendition!.started;
      this.bindEpubContainer();
      if (!this.isCurrentLocationOperation(restoreGeneration)) return;
      this.installViewExpansion(this.rendition!);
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
    })();
    this.activeOpenWork = openWork;
    try {
      await openWork;
    } finally {
      if (this.activeOpenWork === openWork) {
        this.activeOpenWork = null;
      }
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
    await this.turnPage(() => this.rendition!.next());
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.turnPage(() => this.rendition!.prev());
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
        previous.letterSpacing !== value.letterSpacing ||
        previous.wordSpacing !== value.wordSpacing ||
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
    this.activeOpenWork = null;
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
      this.patchContentsViewport(contents);
      await this.harden(contents);
      this.registerContentFocusAndLinks(contents);
      this.syncVisibleColumnLinks();
      this.readyContents.add(contents);
    } finally {
      readiness.resolve();
    }
  }

  private patchContentsViewport(contents: Contents): void {
    if (this.viewportPatchedContents.has(contents)) return;
    const target = contents as unknown as {
      viewport?: (options?: Record<string, unknown>) => unknown;
    };
    if (typeof target.viewport !== 'function') return;
    this.viewportPatchedContents.add(contents);
    const originalViewport = target.viewport.bind(contents);
    target.viewport = (options?: Record<string, unknown>) => {
      let sanitizedOptions = options;
      if (options && options.scalable === 'no') {
        const rest = { ...options };
        delete rest.scalable;
        sanitizedOptions = rest;
      }
      const result = originalViewport(sanitizedOptions);
      if (contents.document) sanitizeViewportMeta(contents.document);
      return result;
    };
  }

  private async harden(contents: Contents): Promise<void> {
    const book = this.book as typeof this.book & {
      archive?: EpubArchiveLike;
      resources?: EpubResourcesLike;
      resolve?: (path: string, absolute?: boolean) => string;
      spine?: {
        get?: (target?: number | string) => { href?: string } | undefined;
      };
    };
    const sectionHref =
      (typeof contents.sectionIndex === 'number'
        ? (book.spine?.get?.(contents.sectionIndex)?.href ??
          this.spine?.sections[contents.sectionIndex]?.href)
        : undefined) ?? null;
    await sanitizeEpubDocument(contents.document, this.stylesheetCache, {
      archive: book.archive ?? null,
      resources: book.resources ?? null,
      resolvePath:
        typeof book.resolve === 'function'
          ? (href: string) => book.resolve!(href, true)
          : undefined,
      sectionHref,
      publisherStyles: this.appearance?.publisherStyles ?? true,
    });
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
    if (typeof manager.resize === 'function') {
      const resize = manager.resize.bind(manager);
      manager.resize = (...args: unknown[]) => {
        this.resizeRevision += 1;
        return resize(...args);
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

    if (typeof view.locationOf === 'function') {
      const locationOf = view.locationOf.bind(view);
      view.locationOf = (...args: unknown[]) => {
        if (destroyed || !view.contents) return { left: 0, top: 0 };
        return locationOf(...args);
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
    this.readyContents.delete(contents);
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
      const liveLocation = this.readLiveLocation(this.rendition);
      if (liveLocation) {
        this.rendition.location = liveLocation;
      }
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

  private hasMountedViews(rendition: Rendition, requirePrepared = false): boolean {
    const views = (rendition as unknown as ExpandableRendition).views?.();
    if (!views || typeof views.forEach !== 'function') return false;
    let mounted = false;
    views.forEach((view) => {
      if (
        view &&
        typeof view === 'object' &&
        view.displayed !== false &&
        Boolean(view.contents) &&
        (!requirePrepared ||
          !this.contentReadiness.has(view.contents!) ||
          this.readyContents.has(view.contents!))
      ) {
        mounted = true;
      }
    });
    return mounted;
  }

  private readLiveLocation(rendition: Rendition | null = this.rendition): Location | null {
    if (!rendition || !this.hasMountedViews(rendition, true)) return null;
    const withCurrentLocation = rendition as unknown as {
      currentLocation?: () => unknown;
    };
    if (typeof withCurrentLocation.currentLocation !== 'function') return null;
    try {
      const located = withCurrentLocation.currentLocation() as Partial<Location> | null | undefined;
      if (
        located &&
        typeof located === 'object' &&
        !('then' in located) &&
        typeof located.start?.cfi === 'string' &&
        located.start.cfi.length > 0
      ) {
        return located as Location;
      }
    } catch {
      // Active views can be replaced while measuring currentLocation.
    }
    return null;
  }

  private resolveCurrentStart(): Location['start'] | null {
    return (
      this.readLiveLocation()?.start ??
      this.current?.start ??
      this.rendition?.location?.start ??
      null
    );
  }

  private async settlePendingRenditionWork(rendition: Rendition): Promise<void> {
    const expandable = rendition as unknown as ExpandableRendition;
    const queuePromise = expandable.q?.running ? expandable.q.defered?.promise : undefined;
    if (queuePromise) {
      await queuePromise.catch(() => {});
    }
    const displaying = expandable.displaying?.promise;
    if (displaying) {
      await displaying.catch(() => {});
    }
  }

  private waitForRelocatedOrInterruption(
    rendition: Rendition,
    generation: number,
    resizeRevisionBefore: number,
  ): Promise<void> {
    if (
      !this.isCurrentLocationOperation(generation) ||
      this.resizeRevision !== resizeRevisionBefore ||
      !this.hasMountedViews(rendition)
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingViewWaits.delete(finish);
        rendition.off?.('relocated', finish);
        rendition.off?.('resized', finish);
        resolve();
      };
      const timer = setTimeout(finish, 250);
      this.pendingViewWaits.add(finish);
      rendition.on('relocated', finish);
      rendition.on('resized', finish);
    });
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
      let relocatedDuringAttempt = false;
      const onRelocated = () => {
        relocatedDuringAttempt = true;
      };
      rendition.on('relocated', onRelocated);
      this.activeInitialDisplay = true;
      try {
        await this.runDisplayOperation(async () => {
          if (target === undefined) await rendition.display();
          else await rendition.display(target);
        });
        if (!this.isCurrentLocationOperation(generation)) return false;
        const live = this.readLiveLocation(rendition);
        if (live && !rendition.location?.start?.cfi) {
          rendition.location = live;
        }
        if (
          this.resizeRevision !== resizeRevisionBefore &&
          !this.hasMountedViews(rendition, true)
        ) {
          await this.settlePendingRenditionWork(rendition);
          if (!this.isCurrentLocationOperation(generation)) return false;
          if (!this.hasMountedViews(rendition, true)) {
            continue;
          }
        }
        if (!relocatedDuringAttempt && !this.current?.start?.cfi) {
          await this.waitForRelocatedOrInterruption(rendition, generation, this.resizeRevision);
          if (!this.isCurrentLocationOperation(generation)) return false;
          if (!this.hasMountedViews(rendition, true)) {
            await this.settlePendingRenditionWork(rendition);
            if (!this.isCurrentLocationOperation(generation)) return false;
            if (
              !this.hasMountedViews(rendition, true) &&
              this.resizeRevision !== resizeRevisionBefore
            ) {
              continue;
            }
          }
        }
        return this.isCurrentLocationOperation(generation);
      } catch (error) {
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (isAbortedViewDisplayError(error)) {
          if (this.resizeRevision !== resizeRevisionBefore) {
            await this.settlePendingRenditionWork(rendition);
            if (!this.isCurrentLocationOperation(generation)) return false;
            if (this.hasMountedViews(rendition, true)) {
              return true;
            }
            continue;
          }
          return false;
        }
        throw error;
      } finally {
        rendition.off?.('relocated', onRelocated);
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

  private async waitForMountedViewBeforeTurn(): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const rendition = this.rendition;
      if (!rendition || this.hasMountedViews(rendition, true)) return;
      const expandable = rendition as unknown as ExpandableRendition;
      if (expandable.q?.running || expandable.displaying?.promise) {
        await this.settlePendingRenditionWork(rendition);
        continue;
      }
      if (this.activeOpenWork) {
        await this.activeOpenWork.catch(() => {});
        continue;
      }
      const restoreTarget =
        this.current?.start.cfi ?? rendition.location?.start?.cfi ?? this.initialDisplayTarget;
      if (restoreTarget !== null && restoreTarget !== undefined) {
        await this.runDisplayOperation(() =>
          restoreTarget ? rendition.display(restoreTarget) : rendition.display(),
        ).catch(() => {});
      }
      return;
    }
  }

  private async turnPage(step: () => Promise<unknown>): Promise<void> {
    await this.waitForMountedViewBeforeTurn();
    if (!this.rendition) return;
    const generation = this.beginLocationOperation(true);
    const startCfi = this.userNavigationStartCfi;
    try {
      for (
        let attempt = 0;
        attempt < 4 && this.isCurrentLocationOperation(generation);
        attempt += 1
      ) {
        const rendition = this.rendition;
        if (!rendition) return;
        if (!this.hasMountedViews(rendition, true)) {
          await this.settlePendingRenditionWork(rendition);
          if (!this.isCurrentLocationOperation(generation)) return;
          if (!this.hasMountedViews(rendition, true) && startCfi) {
            await this.runDisplayOperation(() => rendition.display(startCfi)).catch(() => {});
            if (!this.isCurrentLocationOperation(generation)) return;
          }
        }
        const resizeRevisionBefore = this.resizeRevision;
        let relocatedChangedLocation = false;
        const onRelocated = (location: Location) => {
          if (!startCfi || location.start.cfi !== startCfi) {
            relocatedChangedLocation = true;
          }
        };
        rendition.on('relocated', onRelocated);
        try {
          await this.runDisplayOperation(step);
          if (!this.isCurrentLocationOperation(generation)) return;
          const live = this.readLiveLocation(rendition);
          if (live) {
            rendition.location = live;
          }
          const advancedCfi =
            live && (!startCfi || live.start.cfi !== startCfi) ? live.start.cfi : null;
          if (
            this.resizeRevision !== resizeRevisionBefore &&
            !relocatedChangedLocation &&
            !advancedCfi
          ) {
            continue;
          }
          if (!relocatedChangedLocation) {
            await this.waitForRelocatedOrInterruption(rendition, generation, this.resizeRevision);
            if (!this.isCurrentLocationOperation(generation)) return;
            await this.settlePendingRenditionWork(rendition);
            if (!this.isCurrentLocationOperation(generation)) return;
          }
          return;
        } catch (error) {
          if (
            this.isCurrentLocationOperation(generation) &&
            isAbortedViewDisplayError(error) &&
            this.resizeRevision !== resizeRevisionBefore
          ) {
            continue;
          }
          throw error;
        } finally {
          rendition.off?.('relocated', onRelocated);
        }
      }
    } catch (error) {
      if (this.isCurrentLocationOperation(generation)) {
        this.userNavigationPending = false;
        this.userNavigationStartCfi = null;
      }
      throw error;
    }
  }

  private async navigate(display: () => Promise<unknown>): Promise<void> {
    const generation = this.beginLocationOperation(true);
    try {
      await this.runDisplayOperation(display);
      const rendition = this.rendition;
      if (rendition && this.isCurrentLocationOperation(generation)) {
        const live = this.readLiveLocation(rendition);
        if (live) {
          rendition.location = live;
        }
      }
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
    this.userNavigationStartCfi = userNavigation ? (this.resolveCurrentStart()?.cfi ?? null) : null;
    return this.locationGeneration;
  }

  private beginLinkedNavigation(): void {
    const start = this.resolveCurrentStart();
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
      ? `p { margin-bottom: ${value.paragraphSpacing}em; hyphens: ${hyphens}; -webkit-hyphens: ${hyphens}; overflow-wrap: anywhere; }`
      : `p { margin-bottom: ${value.paragraphSpacing}em; text-align: ${value.alignment}; hyphens: ${hyphens}; -webkit-hyphens: ${hyphens}; overflow-wrap: anywhere; }`;
    const linkSubtreeRule = shouldResetDescendantColors
      ? `a, a * { color: ${palette.link} !important; background-color: transparent !important; }`
      : `a, a * { color: ${palette.link} !important; }`;
    const rules = [
      `html { font-size: ${value.fontSize}px; background: transparent !important; background-color: transparent !important; color-scheme: ${value.mode}; box-sizing: border-box; }`,
      `body { color: ${palette.text} !important; background: transparent !important; background-color: transparent !important; font-family: ${family} !important; font-size: ${value.fontSize}px !important; line-height: ${value.lineHeight}; letter-spacing: ${value.letterSpacing}em; word-spacing: ${value.wordSpacing}em; text-align: ${bodyTextAlign}; hyphens: ${hyphens}; -webkit-hyphens: ${hyphens}; overflow-wrap: anywhere; padding: 0.5rem 0 ${value.bottomMargin}px 0 !important; box-sizing: border-box; }`,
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
    syncAuthorStyles(document, this.appearance?.publisherStyles ?? true);
    sanitizeViewportMeta(document);

    const head =
      document.head ??
      document.documentElement?.insertBefore(
        document.createElement('head'),
        document.documentElement.firstChild,
      );
    if (!head) return;

    let reflowStyle = document.getElementById(TURNLEAF_REFLOW_STYLE_ID) as HTMLStyleElement | null;
    if (!reflowStyle) {
      reflowStyle = document.createElement('style');
      reflowStyle.id = TURNLEAF_REFLOW_STYLE_ID;
      reflowStyle.textContent = TURNLEAF_REFLOW_CSS;
      head.appendChild(reflowStyle);
    } else if (reflowStyle.textContent !== TURNLEAF_REFLOW_CSS) {
      reflowStyle.textContent = TURNLEAF_REFLOW_CSS;
    }

    let style = document.getElementById(TURNLEAF_STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement('style');
      style.id = TURNLEAF_STYLE_ID;
      head.appendChild(style);
    }
    if (style.textContent !== css) {
      style.textContent = css;
    }

    const authorStyles = document.querySelectorAll(`style[${AUTHOR_STYLE_ATTR}]`);
    const lastAuthorStyle = authorStyles[authorStyles.length - 1];
    if (
      lastAuthorStyle &&
      lastAuthorStyle.parentNode === reflowStyle.parentNode &&
      Boolean(
        reflowStyle.compareDocumentPosition(lastAuthorStyle) & Node.DOCUMENT_POSITION_FOLLOWING,
      )
    ) {
      lastAuthorStyle.after(reflowStyle);
    }
    if (
      lastAuthorStyle &&
      lastAuthorStyle.parentNode === style.parentNode &&
      Boolean(style.compareDocumentPosition(lastAuthorStyle) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      lastAuthorStyle.after(style);
    }
    if (
      reflowStyle.parentNode === style.parentNode &&
      Boolean(style.compareDocumentPosition(reflowStyle) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      style.before(reflowStyle);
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
