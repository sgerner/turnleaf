import ePub, { type Book, type Contents, type Location, type Rendition } from 'epubjs';
import type { RenditionOptions } from 'epubjs/types/rendition';
import { t } from '../i18n/index.svelte';
import type { StoredAnnotation } from './annotations';
import type { Appearance, ReadingMode } from './appearance';
import { parseCssColor, resolveReaderPalette, type ResolvedReaderPalette } from './color-contrast';
import {
  normalizeReaderSearchQuery,
  searchSectionDocument,
  type ReaderSearchResult,
} from './search';
import {
  TURNLEAF_DOM_MARK_CLASS,
  parseKavitaXPath,
  resolveContentXPath,
  toKavitaXPath,
} from './kavita-xpath';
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

export type ReaderHighlight = Pick<StoredAnnotation, 'cfi'> &
  Partial<Pick<StoredAnnotation, 'id' | 'excerpt' | 'note' | 'createdAt'>>;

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
const TURNLEAF_MARKS_STYLE_ID = 'epubjs-inserted-css-turnleaf-marks';

type PaginatedRenditionOptions = RenditionOptions & {
  gap?: number;
};

interface ContentReadiness {
  promise: Promise<void>;
  resolve: () => void;
}

type LeaseableSpineSection = SpineSection & {
  contents?: unknown;
  document?: Document | undefined;
  unload?: (() => void) | undefined;
};

interface SectionLeaseState {
  transientCount: number;
  displayCount: number;
  viewCount: number;
  transientOwned: boolean;
  loadPromise: Promise<unknown> | null;
}

interface ExpandableContents {
  resizeCheck?: (() => void) | undefined;
}

interface ExpandableView {
  section?: SpineSection | undefined;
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
  ':where(body *:not(a):not(a *):not(svg):not(svg *):not(img):not(video):not(canvas):not(.turnleaf-dom-mark))';
const PASSAGE_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';
const FOCUSABLE_LINK_SELECTOR = 'a[href], area[href], button.turnleaf-note-trigger';
const SAVED_TABINDEX_ATTR = 'data-turnleaf-tabindex';
const VIEWPORT_RECT_EPSILON = 0.5;
const INLINE_NOTE_CLASS = 'turnleaf-inline-note';
const NOTE_TRIGGER_CLASS = 'turnleaf-note-trigger';
const JUMP_TARGET_ATTR = 'data-turnleaf-target';
const IGNORED_TEXT_ANCESTOR_SELECTOR = `script, style, noscript, template, .${INLINE_NOTE_CLASS}, .${NOTE_TRIGGER_CLASS}`;
const BLOCK_CONTAINERS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

function createHtmlElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
): HTMLElementTagNameMap[K] {
  const ns = doc.documentElement?.namespaceURI;
  return (ns ? doc.createElementNS(ns, tag) : doc.createElement(tag)) as HTMLElementTagNameMap[K];
}

function findDocumentBody(doc: Document | null | undefined): Element | null {
  if (!doc) return null;
  if (doc.body) return doc.body;
  const root = doc.documentElement;
  if (!root) return null;
  return [...root.children].find((child) => child.localName.toLowerCase() === 'body') ?? null;
}

function parseCfiParts(cfi: string): {
  spineIndex: number | null;
  startPath: string;
  endPath: string | null;
} | null {
  const trimmed = cfi.trim();
  if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(8, -1);
  const bangIndex = inner.indexOf('!');
  if (bangIndex <= 0 || bangIndex >= inner.length - 1) return null;
  const base = inner.slice(0, bangIndex);
  const local = inner.slice(bangIndex + 1);
  const spineMatch = base.match(/^\/6\/(\d+)/);
  if (!spineMatch?.[1]) return null;
  const rawSpineStep = Number(spineMatch[1]);
  if (!Number.isInteger(rawSpineStep) || rawSpineStep < 2 || rawSpineStep % 2 !== 0) {
    return null;
  }
  const spineIndex = rawSpineStep / 2 - 1;

  const rangeParts = splitTopLevelCfiRange(local);
  if (rangeParts) {
    return {
      spineIndex,
      startPath: `${rangeParts.common}${rangeParts.start}`,
      endPath: `${rangeParts.common}${rangeParts.end}`,
    };
  }
  return { spineIndex, startPath: local, endPath: null };
}

function splitTopLevelCfiRange(
  local: string,
): { common: string; start: string; end: string } | null {
  const commas: number[] = [];
  let bracketDepth = 0;
  for (let i = 0; i < local.length; i += 1) {
    const ch = local[i];
    if (ch === '^') {
      i += 1;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ',' && bracketDepth === 0) commas.push(i);
  }
  if (commas.length !== 2) return null;
  const [first, second] = commas as [number, number];
  const common = local.slice(0, first);
  const start = local.slice(first + 1, second);
  const end = local.slice(second + 1);
  if (!start || !end) return null;
  return { common, start, end };
}

function collectTextNodesInSubtree(node: Node): Text[] {
  if (node.nodeType === Node.TEXT_NODE) {
    return [node as Text];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const el = node as Element;
  if (el.classList.contains(INLINE_NOTE_CLASS) || el.classList.contains(NOTE_TRIGGER_CLASS)) {
    return [];
  }
  const texts: Text[] = [];
  for (const child of el.childNodes) {
    texts.push(...collectTextNodesInSubtree(child));
  }
  return texts;
}

function resolveCfiEndpoint(
  doc: Document,
  path: string,
  ignoreDomMarks: boolean,
): { container: Node; offset: number | null } | null {
  if (!doc.documentElement || !path.startsWith('/')) return null;
  const stepPattern = /\/(\d+)(?:\[([^\]]*)\])?(?::(\d+))?(?:\[[^\]]*\])?/g;
  let current: Node = doc.documentElement;
  let matchedLength = 0;
  let match: RegExpExecArray | null;

  while ((match = stepPattern.exec(path)) !== null) {
    if (match.index !== matchedLength) return null;
    matchedLength = stepPattern.lastIndex;
    const stepNum = Number(match[1]);
    if (!Number.isInteger(stepNum) || stepNum < 1) return null;
    const assertion = match[2] ?? '';
    const offsetStr = match[3];
    const hasOffset = offsetStr !== undefined;
    const offset = hasOffset ? Number(offsetStr) : null;

    if (stepNum % 2 === 0) {
      if (current.nodeType !== Node.ELEMENT_NODE) return null;
      const rawId = assertion.split(';')[0]?.split(',')[0] ?? '';
      let targetElement: Element | null;
      if (rawId) {
        const byId =
          (typeof doc.getElementById === 'function' ? doc.getElementById(rawId) : null) ??
          [...(current as Element).children].find((child) => child.getAttribute('id') === rawId) ??
          null;
        if (!byId || (ignoreDomMarks && byId.classList.contains(TURNLEAF_DOM_MARK_CLASS))) {
          return null;
        }
        targetElement = byId;
      } else {
        const index = stepNum / 2 - 1;
        const children = [...(current as Element).children].filter(
          (child) => !ignoreDomMarks || !child.classList.contains(TURNLEAF_DOM_MARK_CLASS),
        );
        targetElement = children[index] ?? null;
      }
      if (!targetElement) return null;
      current = targetElement;
      if (hasOffset) {
        if (offset === null || offset < 0) return null;
        if (matchedLength !== path.length) return null;
        const firstGroup = collectLogicalTextGroups(targetElement, ignoreDomMarks)[0];
        if (!firstGroup) {
          if (offset === 0) return { container: targetElement, offset: 0 };
          return null;
        }
        return resolveOffsetInTextGroup(firstGroup, offset);
      }
    } else {
      if (current.nodeType !== Node.ELEMENT_NODE) return null;
      const groupIndex = (stepNum - 1) / 2;
      const groups = collectLogicalTextGroups(current as Element, ignoreDomMarks);
      const group = groups[groupIndex];
      if (!group) return null;
      const resolvedOffset = offset ?? 0;
      if (resolvedOffset < 0) return null;
      return resolveOffsetInTextGroup(group, resolvedOffset);
    }
  }

  if (matchedLength === 0 || matchedLength !== path.length) return null;
  return { container: current, offset: null };
}

function collectLogicalTextGroups(parent: Element, ignoreDomMarks: boolean): Text[][] {
  if (!ignoreDomMarks) {
    return [...parent.childNodes]
      .filter((node): node is Text => node.nodeType === Node.TEXT_NODE)
      .map((node) => [node]);
  }
  const groups: Text[][] = [];
  let activeGroup: Text[] | null = null;
  for (const child of parent.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (!activeGroup) {
        activeGroup = [];
        groups.push(activeGroup);
      }
      activeGroup.push(child as Text);
    } else if (
      child.nodeType === Node.ELEMENT_NODE &&
      (child as Element).classList.contains(TURNLEAF_DOM_MARK_CLASS)
    ) {
      if (!activeGroup) {
        activeGroup = [];
        groups.push(activeGroup);
      }
      activeGroup.push(...collectTextNodesInSubtree(child));
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      activeGroup = null;
    }
  }
  return groups.filter((group) => group.length > 0);
}

function resolveOffsetInTextGroup(
  group: Text[],
  offset: number,
): { container: Text; offset: number } | null {
  let remaining = offset;
  for (let i = 0; i < group.length; i += 1) {
    const node = group[i]!;
    const len = node.data.length;
    if (remaining < len || (remaining === len && i === group.length - 1)) {
      return { container: node, offset: remaining };
    }
    remaining -= len;
  }
  return null;
}

function resolveEpubCfiInDocument(
  doc: Document,
  cfi: string,
  ignoreDomMarks: boolean,
): Range | null {
  const parsed = parseCfiParts(cfi);
  if (!parsed || typeof doc.createRange !== 'function') return null;
  const start = resolveCfiEndpoint(doc, parsed.startPath, ignoreDomMarks);
  if (!start) return null;
  try {
    const range = doc.createRange();
    if (start.offset === null) {
      range.setStart(start.container, 0);
    } else {
      range.setStart(start.container, start.offset);
    }
    if (parsed.endPath !== null) {
      const end = resolveCfiEndpoint(doc, parsed.endPath, ignoreDomMarks);
      if (!end) return null;
      if (end.offset === null) {
        range.setEnd(end.container, 0);
      } else {
        range.setEnd(end.container, end.offset);
      }
    } else {
      range.collapse(true);
    }
    return range;
  } catch {
    return null;
  }
}

interface TextSliceSpec {
  node: Text;
  start: number;
  end: number;
  highlightIndex: number | null;
  isLastHighlightSegment: boolean;
  isJumpTarget: boolean;
}

function collectRangeTextSlices(
  doc: Document,
  range: Range,
): Array<{ node: Text; start: number; end: number }> {
  if (range.collapsed) return [];
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const node = range.startContainer as Text;
    if (
      range.endOffset > range.startOffset &&
      !node.parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)
    ) {
      return [{ node, start: range.startOffset, end: range.endOffset }];
    }
    return [];
  }

  const root =
    range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? (range.commonAncestorContainer.parentNode ?? findDocumentBody(doc))
      : range.commonAncestorContainer;
  if (!root) return [];

  const slices: Array<{ node: Text; start: number; end: number }> = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    const len = textNode.data.length;
    if (len === 0) continue;
    if (textNode.parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)) continue;
    try {
      if (typeof range.intersectsNode === 'function' && !range.intersectsNode(textNode)) continue;
    } catch {
      continue;
    }
    const start = textNode === range.startContainer ? range.startOffset : 0;
    const end = textNode === range.endContainer ? range.endOffset : len;
    if (end <= start) continue;
    const sliceText = textNode.data.slice(start, end);
    if (
      !/\S/.test(sliceText) &&
      start === 0 &&
      end === len &&
      textNode.parentElement &&
      BLOCK_CONTAINERS.has(textNode.parentElement.localName.toLowerCase())
    ) {
      continue;
    }
    slices.push({ node: textNode, start, end });
  }
  return slices;
}

function expandCollapsedTargetSlice(
  doc: Document,
  range: Range,
): { node: Text; start: number; end: number } | null {
  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    const textNode = range.startContainer as Text;
    const text = textNode.data;
    if (text.length > 0 && !textNode.parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)) {
      let start = Math.min(Math.max(0, range.startOffset), text.length);
      while (start < text.length && /\s/.test(text[start]!)) start += 1;
      if (start < text.length) {
        let end = start + 1;
        while (end < text.length && !/\s/.test(text[end]!)) end += 1;
        return { node: textNode, start, end };
      }
      let end = Math.min(range.startOffset, text.length);
      while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
      if (end > 0) {
        let wordStart = end - 1;
        while (wordStart > 0 && !/\s/.test(text[wordStart - 1]!)) wordStart -= 1;
        return { node: textNode, start: wordStart, end };
      }
    }
  }
  const container =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  if (!container) return null;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    if (textNode.parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)) continue;
    const nonSpace = textNode.data.search(/\S/);
    if (nonSpace >= 0) {
      let end = nonSpace + 1;
      while (end < textNode.data.length && !/\s/.test(textNode.data[end]!)) end += 1;
      return { node: textNode, start: nonSpace, end };
    }
  }
  return null;
}

function unwrapTurnleafMarks(body: Element): void {
  for (const uiNode of body.querySelectorAll(`.${INLINE_NOTE_CLASS}, .${NOTE_TRIGGER_CLASS}`)) {
    uiNode.remove();
  }
  for (const mark of body.querySelectorAll(`.${TURNLEAF_DOM_MARK_CLASS}`)) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    mark.remove();
  }
  body.normalize();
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
  private readonly sectionLeases = new WeakMap<object, SectionLeaseState>();
  private readonly viewSectionReleases = new WeakMap<object, () => void>();
  private readonly deferredSectionUnloads = new Set<LeaseableSpineSection>();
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
  private marksCss = '';
  private reflowPending = false;
  private appearance: Appearance | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private viewportTarget: HTMLElement | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private displayOperationCount = 0;
  private aligningFocusTarget: Element | null = null;
  private renderedListener: ((section?: SpineSection) => void) | null = null;
  private resizedListener: (() => void) | null = null;
  private unloadedHookRegistered = false;
  private readonly trackedContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private readonly handledNoteEvents = new WeakSet<Event>();
  private highlights: ReaderHighlight[] = [];
  private activeTargetCfi: string | null = null;
  private appliedThemeKey: string | null = null;
  private onOpenAnnotation: ((annotationId: string) => void) | null = null;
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
    onOpenAnnotation?: (annotationId: string) => void,
  ): Promise<void> {
    this.viewportTarget = target;
    this.onOpenAnnotation = onOpenAnnotation ?? null;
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
      ignoreClass: TURNLEAF_DOM_MARK_CLASS,
      resizeOnOrientationChange: true,
      allowScriptedContent: false,
    });
    this.observeViewport(target);
    this.bindEpubContainer();
    this.rendition.hooks.content.register((contents: Contents) => this.prepareContents(contents));
    if (!this.unloadedHookRegistered && this.rendition.hooks.unloaded?.register) {
      this.unloadedHookRegistered = true;
      this.rendition.hooks.unloaded.register(
        (view: { contents?: Contents; section?: SpineSection } | undefined) => {
          if (view && typeof view === 'object') {
            this.viewSectionReleases.get(view)?.();
          }
          if (view?.contents) this.cleanupContents(view.contents);
        },
      );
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
            onSelection({
              cfi: this.canonicalCfiFromRange(contents, selection!.getRangeAt(0)),
              text,
            });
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
    this.relocated = (rawLocation) => {
      const location = this.normalizeLocation(rawLocation);
      if (typeof location.start?.index === 'number') {
        const relocatedSection = this.getSpine().sections[location.start.index];
        if (relocatedSection) {
          this.getSectionLease(relocatedSection).transientOwned = false;
        }
      }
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
    this.renderedListener = (section?: SpineSection) => {
      if (section && typeof section === 'object') {
        this.getSectionLease(section).transientOwned = false;
      }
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
        void this.runDisplayOperation(
          () =>
            fallbackTarget ? this.rendition!.display(fallbackTarget) : this.rendition!.display(),
          fallbackTarget,
        ).catch(() => {});
      }
    };
    this.rendition.on('rendered', this.renderedListener);
    this.rendition.on('displayed', this.renderedListener);
    this.rendition.on('resized', this.resizedListener);
    this.contentClick = (event, contents) => {
      if (this.handleNoteActivation(event, contents)) return;
      const eventTarget = event.target as Element | null;
      const selection = contents.window.getSelection();
      if (selection && !selection.isCollapsed) return;
      const link = eventTarget?.closest?.('a') as HTMLAnchorElement | null;
      if (link) {
        const href = link.getAttribute('href') ?? '';
        if (isSafeEpubReference(href, 'link')) this.beginLinkedNavigation(href);
        return;
      }
      if (
        event.defaultPrevented ||
        eventTarget?.closest?.(
          'button, input, select, textarea, [contenteditable="true"], mark.turnleaf-dom-mark[data-has-note="true"]',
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
    const normalized = this.normalizeLocation(location);
    const start = normalized.start;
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

  updateHighlights(annotations: ReadonlyArray<ReaderHighlight>): void {
    const previousCfis = new Set(this.highlights.map((entry) => entry.cfi));
    const nextHighlights: ReaderHighlight[] = [];
    const seenCfis = new Set<string>();
    for (const annotation of annotations) {
      const cfi = annotation.cfi.trim();
      if (!cfi || seenCfis.has(cfi)) continue;
      seenCfis.add(cfi);
      nextHighlights.push({
        cfi,
        ...(annotation.id !== undefined ? { id: annotation.id } : {}),
        ...(annotation.excerpt !== undefined ? { excerpt: annotation.excerpt } : {}),
        ...(annotation.note !== undefined ? { note: annotation.note } : {}),
        ...(annotation.createdAt !== undefined ? { createdAt: annotation.createdAt } : {}),
      });
    }
    if (
      this.activeTargetCfi &&
      previousCfis.has(this.activeTargetCfi) &&
      !seenCfis.has(this.activeTargetCfi)
    ) {
      this.activeTargetCfi = null;
    }
    this.highlights = nextHighlights;
    if (!this.rendition) return;
    this.renderAllLoadedMarks();
    this.syncVisibleColumnLinks();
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
          const cfi = this.canonicalCfiFromRange(contents, range);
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
      const reachedLimit = await this.withTransientSection(section, request, () => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!section.document) return false;
        const matches = searchSectionDocument(
          section.document,
          normalizedQuery,
          (range) => this.sectionCfiFromRange(section, range),
          { limit: remaining, signal },
        );
        for (const match of matches) {
          results.push({
            cfi: match.cfi,
            excerpt: match.excerpt,
            href: section.href,
            spineIndex: section.index,
          });
          if (results.length >= limit) return true;
        }
        return false;
      });
      if (reachedLimit) return results;
    }
    return results;
  }

  async display(href: string, userNavigation = true): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    if (this.activeTargetCfi !== null) {
      this.activeTargetCfi = null;
      this.renderAllLoadedMarks();
    }
    const target = this.resolveDisplayTarget(href);
    if (userNavigation) {
      await this.navigate(() => this.rendition!.display(target), target);
      return;
    }
    const generation = this.beginLocationOperation(false);
    await this.displayAtGeneration(target, generation);
  }

  async displayCfi(cfi: string, userNavigation = true): Promise<boolean> {
    const rendition = this.rendition;
    const trimmed = cfi.trim();
    if (!rendition || !trimmed) return false;
    const parsed = parseCfiParts(trimmed);
    if (!parsed) return false;

    const { sections } = this.getSpine();
    if (
      parsed.spineIndex !== null &&
      sections.length > 0 &&
      (parsed.spineIndex < 0 || parsed.spineIndex >= sections.length)
    ) {
      return false;
    }

    const preloadedContents = this.findContentsForSpineIndex(parsed.spineIndex);
    if (preloadedContents?.document && !this.resolveCleanCfiRange(trimmed, preloadedContents)) {
      return false;
    }

    const savedNavigationState = {
      pending: this.userNavigationPending,
      startCfi: this.userNavigationStartCfi,
      origin: this.userNavigationOrigin,
      linkReturnTarget: this.pendingLinkReturnTarget,
    };
    const navGeneration = this.beginLocationOperation(userNavigation);
    let retainedDisplaySection: LeaseableSpineSection | null = null;
    try {
      if (preloadedContents?.document) {
        if (parsed.spineIndex !== null) {
          const existingSection = sections[parsed.spineIndex] as LeaseableSpineSection | undefined;
          if (existingSection) {
            this.retainDisplaySection(existingSection);
            retainedDisplaySection = existingSection;
          }
        }
      } else if (parsed.spineIndex !== null) {
        const targetSection = sections[parsed.spineIndex] as LeaseableSpineSection | undefined;
        const bookLoader = (this.book as { load?: (url: string) => Promise<Document> }).load;
        if (
          targetSection &&
          typeof targetSection.load === 'function' &&
          typeof bookLoader === 'function'
        ) {
          let validPrecheck = false;
          try {
            validPrecheck = await this.withTransientSection(
              targetSection,
              bookLoader.bind(this.book),
              () => {
                if (!this.isCurrentLocationOperation(navGeneration)) {
                  return false;
                }
                const liveContents = this.findContentsForSpineIndex(parsed.spineIndex);
                if (liveContents?.document) {
                  if (!this.resolveCleanCfiRange(trimmed, liveContents)) {
                    return false;
                  }
                } else if (
                  targetSection.document &&
                  !resolveEpubCfiInDocument(targetSection.document, trimmed, true)
                ) {
                  return false;
                }
                this.retainDisplaySection(targetSection);
                retainedDisplaySection = targetSection;
                return true;
              },
            );
          } catch {
            validPrecheck = false;
          }
          if (!validPrecheck) {
            if (this.isCurrentLocationOperation(navGeneration)) {
              this.userNavigationPending = savedNavigationState.pending;
              this.userNavigationStartCfi = savedNavigationState.startCfi;
              this.userNavigationOrigin = savedNavigationState.origin;
              this.pendingLinkReturnTarget = savedNavigationState.linkReturnTarget;
            }
            return false;
          }
        }
      }

      if (!this.isCurrentLocationOperation(navGeneration)) {
        return false;
      }

      try {
        await this.runDisplayOperation(
          () => rendition.display(trimmed),
          retainedDisplaySection ?? trimmed,
          navGeneration,
        );
      } catch (error) {
        this.clearPendingNavigationIfCurrent(
          navGeneration,
          savedNavigationState.origin,
          savedNavigationState.linkReturnTarget,
        );
        throw error;
      }
      if (!this.isCurrentLocationOperation(navGeneration)) {
        return false;
      }
      const activeContents =
        this.findContentsForSpineIndex(parsed.spineIndex) ??
        (parsed.spineIndex === null ? this.getActiveContents()[0] : null);
      if (activeContents?.document) {
        const cleanRange = this.resolveCleanCfiRange(trimmed, activeContents);
        const confirmedByRendition =
          this.current?.start.cfi === trimmed || rendition.location?.start?.cfi === trimmed;
        if (!cleanRange && !confirmedByRendition) {
          this.clearPendingNavigationIfCurrent(
            navGeneration,
            savedNavigationState.origin,
            savedNavigationState.linkReturnTarget,
          );
          return false;
        }
        if (cleanRange) {
          this.activeTargetCfi = trimmed;
          this.clearTextSelection();
          this.renderAllLoadedMarks();
          this.syncVisibleColumnLinks();
          this.focusJumpTarget();
        } else {
          this.clearTextSelection();
        }
      } else {
        this.clearTextSelection();
      }
      return true;
    } catch {
      this.clearPendingNavigationIfCurrent(
        navGeneration,
        savedNavigationState.origin,
        savedNavigationState.linkReturnTarget,
      );
      return false;
    } finally {
      if (retainedDisplaySection) {
        this.releaseDisplaySection(retainedDisplaySection);
      }
    }
  }

  focusJumpTarget(): boolean {
    if (!this.rendition) return false;
    for (const contents of this.getActiveContents()) {
      const doc = contents.document;
      const targetMark = doc?.querySelector<HTMLElement>(`[${JUMP_TARGET_ATTR}]`) ?? null;
      if (!targetMark) continue;
      this.clearTextSelection();
      this.aligningFocusTarget = targetMark;
      try {
        const frame = contents.window?.frameElement as HTMLElement | null | undefined;
        frame?.focus?.({ preventScroll: true });
        targetMark.focus({ preventScroll: true });
        this.clearTextSelection();
      } finally {
        this.aligningFocusTarget = null;
      }
      return true;
    }
    return false;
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
    const nextMarksCss = this.buildMarksCss(palette);
    const themeChanged =
      !previous ||
      previous.mode !== value.mode ||
      tokensChanged ||
      layoutChanged ||
      nextCss !== this.themeCss ||
      nextMarksCss !== this.marksCss;
    if (!themeChanged) return;

    this.appliedThemeKey = nextThemeKey;

    if (this.viewportTarget) {
      this.viewportTarget.style.background = palette.background;
      this.viewportTarget.style.colorScheme = value.mode;
    }

    this.themeCss = nextCss;
    this.marksCss = nextMarksCss;
    this.syncThemeCss(nextCss, nextMarksCss);
    this.syncHighlightUnderlayStacking();
    if (!layoutChanged) return;
    this.expandActiveViews(rendition);
    this.syncVisibleColumnLinks();
    const cfi = this.current?.start.cfi ?? rendition.location?.start.cfi ?? null;
    if (!cfi) return;
    if (this.userNavigationPending) {
      this.reflowPending = true;
      return;
    }
    this.preserveCfi(cfi, this.locationGeneration, true);
  }

  destroy(): void {
    this.locationGeneration += 1;
    this.deferredSectionUnloads.clear();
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
    this.onOpenAnnotation = null;
    this.current = null;
    this.userNavigationStartCfi = null;
    this.appearance = null;
    this.themeCss = '';
    this.marksCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlights = [];
    this.activeTargetCfi = null;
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
    if (typeof contents.sectionIndex === 'number') {
      const section = this.getSpine().sections[contents.sectionIndex];
      if (section) {
        this.getSectionLease(section).transientOwned = false;
      }
    }
    const readiness = this.getContentReadiness(contents);
    try {
      await this.harden(contents);
      this.registerContentFocusAndLinks(contents);
      this.renderContentsMarks(contents);
      this.syncVisibleColumnLinks();
    } finally {
      readiness.resolve();
    }
  }

  private async harden(contents: Contents): Promise<void> {
    await sanitizeEpubDocument(contents.document, this.stylesheetCache);
    if (this.themeCss || this.marksCss) {
      this.applyThemeCssToDocument(contents.document, this.themeCss, this.marksCss);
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
      const candidateSection = args[0];
      const view = createView(...args);
      if (view && typeof view === 'object') {
        const ownedSection =
          view.section ??
          (candidateSection && typeof candidateSection === 'object'
            ? (candidateSection as SpineSection)
            : undefined);
        this.wrapViewLifecycle(view, ownedSection);
      }
      return view;
    };
  }

  private wrapViewLifecycle(view: ExpandableView, ownedSection?: SpineSection): void {
    let destroyed = false;
    let sectionReleased = false;
    let displayInFlight = false;
    let callerAwaitsDisplay = false;
    let activeDisplaying: ExpandableRendition['displaying'] = undefined;
    let rejectDestroyed: (reason?: unknown) => void = () => {};
    const destroyedPromise = new Promise<never>((_resolve, reject) => {
      rejectDestroyed = reject;
    });
    destroyedPromise.catch(() => {});

    if (ownedSection) {
      const lease = this.getSectionLease(ownedSection);
      lease.viewCount += 1;
      lease.transientOwned = false;
    }
    const releaseViewSection = () => {
      if (sectionReleased) return;
      sectionReleased = true;
      if (ownedSection) {
        const sectionWithContents = ownedSection as LeaseableSpineSection;
        const lease = this.getSectionLease(sectionWithContents);
        lease.viewCount = Math.max(0, lease.viewCount - 1);
        this.maybeUnloadSection(sectionWithContents, lease);
      }
    };
    this.viewSectionReleases.set(view, releaseViewSection);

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
        try {
          abortPendingDisplay();
          return destroy(...args);
        } finally {
          releaseViewSection();
        }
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
    if (view.displayed === false) return;
    if (view.displayed === true && !view.contents) return;
    (view.contents as unknown as ExpandableContents | undefined)?.resizeCheck?.();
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

    const handleClick = (event: MouseEvent) => {
      this.handleNoteActivation(event, contents);
    };

    doc.addEventListener('focusin', handleFocusIn);
    doc.addEventListener('click', handleClick);
    this.addContentCleanup(contents, () => {
      doc.removeEventListener('focusin', handleFocusIn);
      doc.removeEventListener('click', handleClick);
      if (doc.querySelectorAll) {
        for (const link of doc.querySelectorAll<HTMLElement>(`[${SAVED_TABINDEX_ATTR}]`)) {
          this.restoreSavedTabIndex(link);
        }
      }
    });
  }

  private handleNoteActivation(event: Event, contents?: Contents): boolean {
    const target = event.target as Element | null;
    const noteControl = target?.closest?.(
      `.${NOTE_TRIGGER_CLASS}, mark.${TURNLEAF_DOM_MARK_CLASS}[data-has-note="true"]`,
    );
    if (!noteControl) return false;
    if (!noteControl.classList.contains(NOTE_TRIGGER_CLASS)) {
      const selection = contents?.window?.getSelection?.();
      if (selection && !selection.isCollapsed) return true;
    }
    if (!this.handledNoteEvents.has(event)) {
      this.handledNoteEvents.add(event);
      const annotationId = noteControl.getAttribute('data-annotation-id') ?? '';
      if (annotationId) this.onOpenAnnotation?.(annotationId);
    }
    return true;
  }

  private getAllLoadedContents(): Contents[] {
    const seen = new Set<Contents>();
    const list: Contents[] = [];
    for (const item of [...this.getActiveContents(), ...this.trackedContents]) {
      if (item && !seen.has(item)) {
        seen.add(item);
        list.push(item);
      }
    }
    return list;
  }

  private findContentsForSpineIndex(spineIndex: number | null): Contents | null {
    const all = this.getAllLoadedContents();
    if (spineIndex !== null) {
      const exact = all.find((item) => item.sectionIndex === spineIndex);
      if (exact) return exact;
      const currentIndex =
        this.current?.start?.index ??
        (this.rendition?.location?.start as { index?: number } | undefined)?.index;
      if (currentIndex === undefined ? spineIndex === 0 : currentIndex === spineIndex) {
        const untagged = all.find((item) => item.sectionIndex === undefined);
        return untagged ?? null;
      }
      return null;
    }
    return this.getActiveContents()[0] ?? all[0] ?? null;
  }

  private renderAllLoadedMarks(): void {
    for (const contents of this.getAllLoadedContents()) {
      this.renderContentsMarks(contents);
    }
  }

  private renderContentsMarks(contents: Contents): void {
    const doc = contents.document;
    const body = findDocumentBody(doc);
    if (!doc || !body) return;

    const hadExistingMarks =
      typeof body.querySelector === 'function' &&
      body.querySelector(`.${TURNLEAF_DOM_MARK_CLASS}`) !== null;
    if (!hadExistingMarks && this.highlights.length === 0 && !this.activeTargetCfi) {
      return;
    }

    const activeEl = doc.activeElement as Element | null;
    const focusedTriggerId = activeEl?.classList?.contains(NOTE_TRIGGER_CLASS)
      ? (activeEl.getAttribute('data-annotation-id') ?? null)
      : null;
    const hadTargetFocus = Boolean(activeEl?.hasAttribute?.(JUMP_TARGET_ATTR));

    unwrapTurnleafMarks(body);

    const sectionIndex = typeof contents.sectionIndex === 'number' ? contents.sectionIndex : null;
    const sliceSpecsByNode = new Map<Text, TextSliceSpec[]>();
    const noteIdsByHighlight = new Map<number, string>();
    let matchedJumpHighlightIndex: number | null = null;
    let noteCounter = 0;

    const addSlice = (spec: TextSliceSpec): void => {
      const list = sliceSpecsByNode.get(spec.node);
      if (list) list.push(spec);
      else sliceSpecsByNode.set(spec.node, [spec]);
    };

    const nextUniqueNoteId = (): string => {
      let candidate = `turnleaf-note-${noteCounter}`;
      noteCounter += 1;
      while (typeof doc.getElementById === 'function' && doc.getElementById(candidate)) {
        candidate = `turnleaf-note-${noteCounter}`;
        noteCounter += 1;
      }
      return candidate;
    };

    for (let index = 0; index < this.highlights.length; index += 1) {
      const highlight = this.highlights[index]!;
      const parsed = parseCfiParts(highlight.cfi);
      if (
        sectionIndex !== null &&
        parsed?.spineIndex !== null &&
        parsed !== null &&
        parsed.spineIndex !== sectionIndex
      ) {
        continue;
      }
      const range = this.resolveCleanCfiRange(highlight.cfi, contents);
      if (!range || range.collapsed) continue;
      const slices = collectRangeTextSlices(doc, range);
      if (slices.length === 0) continue;

      if (highlight.note?.trim()) {
        noteIdsByHighlight.set(index, nextUniqueNoteId());
      }
      const isJumpTargetHighlight = this.activeTargetCfi === highlight.cfi;
      if (isJumpTargetHighlight) matchedJumpHighlightIndex = index;

      for (let s = 0; s < slices.length; s += 1) {
        const slice = slices[s]!;
        addSlice({
          node: slice.node,
          start: slice.start,
          end: slice.end,
          highlightIndex: index,
          isLastHighlightSegment: s === slices.length - 1,
          isJumpTarget: isJumpTargetHighlight && s === 0,
        });
      }
    }

    let standaloneEmptyTargetContainer: Element | null = null;
    if (this.activeTargetCfi && matchedJumpHighlightIndex === null) {
      const parsedTarget = parseCfiParts(this.activeTargetCfi);
      const inThisSection =
        sectionIndex === null ||
        parsedTarget === null ||
        parsedTarget.spineIndex === null ||
        parsedTarget.spineIndex === sectionIndex;
      if (inThisSection) {
        const targetRange = this.resolveCleanCfiRange(this.activeTargetCfi, contents);
        if (targetRange) {
          const targetSlices = targetRange.collapsed
            ? (() => {
                const single = expandCollapsedTargetSlice(doc, targetRange);
                return single ? [single] : [];
              })()
            : collectRangeTextSlices(doc, targetRange);
          if (targetSlices.length > 0) {
            for (let s = 0; s < targetSlices.length; s += 1) {
              const slice = targetSlices[s]!;
              addSlice({
                node: slice.node,
                start: slice.start,
                end: slice.end,
                highlightIndex: null,
                isLastHighlightSegment: false,
                isJumpTarget: s === 0,
              });
            }
          } else {
            standaloneEmptyTargetContainer =
              targetRange.startContainer.nodeType === Node.ELEMENT_NODE
                ? (targetRange.startContainer as Element)
                : targetRange.startContainer.parentElement;
          }
        }
      }
    }

    const sortedNodes = [...sliceSpecsByNode.keys()].sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1,
    );

    let jumpTargetApplied = false;
    for (const textNode of sortedNodes) {
      const specs = sliceSpecsByNode.get(textNode);
      if (!specs?.length || !textNode.parentNode) continue;

      const boundaries = [...new Set(specs.flatMap((spec) => [spec.start, spec.end]))].sort(
        (a, b) => a - b,
      );
      const atomicSegments: Array<{
        start: number;
        end: number;
        highlightIndex: number | null;
        endingHighlights: number[];
        isJumpTarget: boolean;
      }> = [];

      for (let b = 0; b < boundaries.length - 1; b += 1) {
        const segStart = boundaries[b]!;
        const segEnd = boundaries[b + 1]!;
        if (segEnd <= segStart) continue;
        const covering = specs.filter((spec) => spec.start <= segStart && spec.end >= segEnd);
        if (covering.length === 0) continue;
        let primaryHighlight: number | null = null;
        const endingHighlights: number[] = [];
        let segIsJump = false;
        for (const spec of covering) {
          if (spec.highlightIndex !== null) {
            primaryHighlight = spec.highlightIndex;
            if (spec.isLastHighlightSegment && spec.end === segEnd) {
              endingHighlights.push(spec.highlightIndex);
            }
          }
          if (spec.isJumpTarget && spec.start === segStart) {
            segIsJump = true;
          }
        }
        atomicSegments.push({
          start: segStart,
          end: segEnd,
          highlightIndex: primaryHighlight,
          endingHighlights,
          isJumpTarget: segIsJump,
        });
      }

      for (let i = atomicSegments.length - 1; i >= 0; i -= 1) {
        const seg = atomicSegments[i]!;
        if (seg.end < textNode.data.length) {
          textNode.splitText(seg.end);
        }
        const targetSlice = seg.start > 0 ? textNode.splitText(seg.start) : textNode;
        const parent = targetSlice.parentNode;
        if (!parent) continue;

        const mark = createHtmlElement(doc, 'mark');
        mark.className = TURNLEAF_DOM_MARK_CLASS;

        if (seg.highlightIndex !== null) {
          const highlight = this.highlights[seg.highlightIndex]!;
          mark.setAttribute('data-annotation-cfi', highlight.cfi);
          if (highlight.id) mark.setAttribute('data-annotation-id', highlight.id);
          const noteId = noteIdsByHighlight.get(seg.highlightIndex);
          if (noteId) {
            mark.setAttribute('data-has-note', 'true');
            mark.setAttribute('aria-details', noteId);
          }
        }

        if (seg.isJumpTarget && !jumpTargetApplied) {
          jumpTargetApplied = true;
          mark.setAttribute('tabindex', '-1');
          mark.setAttribute(JUMP_TARGET_ATTR, '');
          if (this.activeTargetCfi && !mark.hasAttribute('data-annotation-cfi')) {
            mark.setAttribute('data-annotation-cfi', this.activeTargetCfi);
          }
        }

        parent.insertBefore(mark, targetSlice);
        mark.appendChild(targetSlice);

        let insertAfter: Node = mark;
        for (const endingIdx of seg.endingHighlights) {
          const highlight = this.highlights[endingIdx]!;
          const noteText = highlight.note?.trim() ?? '';
          const noteId = noteIdsByHighlight.get(endingIdx);
          if (!noteText || !noteId) continue;

          const noteSpan = createHtmlElement(doc, 'span');
          noteSpan.id = noteId;
          noteSpan.className = `${TURNLEAF_DOM_MARK_CLASS} ${INLINE_NOTE_CLASS}`;
          noteSpan.setAttribute('role', 'note');
          noteSpan.setAttribute('aria-label', `${t('reader.annotations.note')}: ${noteText}`);
          if (highlight.id) noteSpan.setAttribute('data-annotation-id', highlight.id);

          const triggerBtn = createHtmlElement(doc, 'button');
          triggerBtn.type = 'button';
          triggerBtn.className = `${TURNLEAF_DOM_MARK_CLASS} ${NOTE_TRIGGER_CLASS}`;
          triggerBtn.setAttribute('aria-details', noteId);
          const excerptText = highlight.excerpt?.trim() ?? '';
          triggerBtn.setAttribute(
            'aria-label',
            excerptText
              ? t('reader.annotations.editNoteAriaLabel', { excerpt: excerptText })
              : `${t('reader.annotations.editNote')}: ${noteText}`,
          );
          triggerBtn.setAttribute('data-annotation-cfi', highlight.cfi);
          if (highlight.id) triggerBtn.setAttribute('data-annotation-id', highlight.id);

          parent.insertBefore(noteSpan, insertAfter.nextSibling);
          parent.insertBefore(triggerBtn, noteSpan.nextSibling);
          insertAfter = triggerBtn;
        }
      }
    }

    if (!jumpTargetApplied && standaloneEmptyTargetContainer && this.activeTargetCfi) {
      const mark = createHtmlElement(doc, 'mark');
      mark.className = TURNLEAF_DOM_MARK_CLASS;
      mark.setAttribute('tabindex', '-1');
      mark.setAttribute(JUMP_TARGET_ATTR, '');
      mark.setAttribute('data-annotation-cfi', this.activeTargetCfi);
      standaloneEmptyTargetContainer.insertBefore(mark, standaloneEmptyTargetContainer.firstChild);
    }

    if (focusedTriggerId) {
      const restoredTrigger = [
        ...body.querySelectorAll<HTMLElement>(`.${NOTE_TRIGGER_CLASS}`),
      ].find((btn) => btn.getAttribute('data-annotation-id') === focusedTriggerId);
      restoredTrigger?.focus({ preventScroll: true });
    } else if (hadTargetFocus) {
      body.querySelector<HTMLElement>(`[${JUMP_TARGET_ATTR}]`)?.focus({ preventScroll: true });
    }
  }

  private normalizeLocation(location: Location): Location {
    if (!location?.start?.cfi) return location;
    const normalizedStartCfi = this.normalizeLocationCfi(location.start.cfi, location.start.index);
    const normalizedEndCfi = location.end?.cfi
      ? this.normalizeLocationCfi(location.end.cfi, location.end.index)
      : undefined;
    if (
      normalizedStartCfi === location.start.cfi &&
      (normalizedEndCfi === undefined || normalizedEndCfi === location.end.cfi)
    ) {
      return location;
    }
    return {
      ...location,
      start: {
        ...location.start,
        cfi: normalizedStartCfi,
      },
      ...(location.end
        ? {
            end: {
              ...location.end,
              ...(normalizedEndCfi !== undefined ? { cfi: normalizedEndCfi } : {}),
            },
          }
        : {}),
    };
  }

  private normalizeLocationCfi(cfi: string, spineIndex: number): string {
    if (!cfi || !cfi.startsWith('epubcfi(')) return cfi;
    const contents = this.findContentsForSpineIndex(spineIndex);
    const doc = contents?.document;
    if (!contents || !doc?.querySelector?.(`.${TURNLEAF_DOM_MARK_CLASS}`)) {
      return cfi;
    }
    const rawRange =
      resolveEpubCfiInDocument(doc, cfi, false) ??
      (() => {
        try {
          return contents.range?.(cfi) ?? null;
        } catch {
          return null;
        }
      })();
    if (!rawRange) return cfi;
    try {
      return this.canonicalCfiFromRange(contents, rawRange) || cfi;
    } catch {
      return cfi;
    }
  }

  private canonicalCfiFromRange(contents: Contents, range: Range): string {
    const doc = contents.document;
    if (!doc) return contents.cfiFromRange(range, TURNLEAF_DOM_MARK_CLASS);
    const hasDomMarks =
      typeof doc.querySelector === 'function' &&
      doc.querySelector(`.${TURNLEAF_DOM_MARK_CLASS}`) !== null;
    if (
      !hasDomMarks ||
      (range.startContainer.nodeType === Node.TEXT_NODE &&
        range.endContainer.nodeType === Node.TEXT_NODE)
    ) {
      return contents.cfiFromRange(range, TURNLEAF_DOM_MARK_CLASS);
    }

    if (range.collapsed) {
      const container =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      if (container) {
        const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if ((node as Text).parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)) continue;
          const textRange = doc.createRange();
          textRange.setStart(node, 0);
          textRange.collapse(true);
          return contents.cfiFromRange(textRange, TURNLEAF_DOM_MARK_CLASS);
        }
        if (typeof contents.cfiFromNode === 'function') {
          return contents.cfiFromNode(container, TURNLEAF_DOM_MARK_CLASS);
        }
      }
      return contents.cfiFromRange(range, TURNLEAF_DOM_MARK_CLASS);
    }

    const slices = collectRangeTextSlices(doc, range);
    if (slices.length > 0) {
      const first = slices[0]!;
      const last = slices[slices.length - 1]!;
      const textRange = doc.createRange();
      textRange.setStart(first.node, first.start);
      textRange.setEnd(last.node, last.end);
      return contents.cfiFromRange(textRange, TURNLEAF_DOM_MARK_CLASS);
    }
    if (
      range.startContainer.nodeType === Node.ELEMENT_NODE &&
      typeof contents.cfiFromNode === 'function'
    ) {
      return contents.cfiFromNode(range.startContainer, TURNLEAF_DOM_MARK_CLASS);
    }
    return contents.cfiFromRange(range, TURNLEAF_DOM_MARK_CLASS);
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
    const annotationCfi = element.getAttribute('data-annotation-cfi');
    if (annotationCfi) return annotationCfi;
    try {
      const range = contents.document.createRange();
      range.selectNodeContents(element);
      const cfi = this.canonicalCfiFromRange(contents, range);
      if (cfi) return cfi;
    } catch {
      // Fall back to node CFI when element contents cannot form a range.
    }
    try {
      return contents.cfiFromNode?.(element, TURNLEAF_DOM_MARK_CLASS) ?? null;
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

  private getSectionLease(section: object): SectionLeaseState {
    const existing = this.sectionLeases.get(section);
    if (existing) return existing;
    const created: SectionLeaseState = {
      transientCount: 0,
      displayCount: 0,
      viewCount: 0,
      transientOwned: false,
      loadPromise: null,
    };
    this.sectionLeases.set(section, created);
    return created;
  }

  private resolveTargetSpineSection(
    target?: string | LeaseableSpineSection,
  ): LeaseableSpineSection | null {
    if (target === undefined) return null;
    if (target && typeof target === 'object') return target;
    const { sections, indexes, hrefs } = this.getSpine();
    if (sections.length === 0) return null;
    if (target === '') {
      return sections[0] ?? null;
    }
    if (target.startsWith('epubcfi(')) {
      const parsed = parseCfiParts(target);
      if (parsed?.spineIndex !== null && parsed !== null) {
        return sections[parsed.spineIndex] ?? null;
      }
      return null;
    }
    if (target.startsWith('#')) {
      const spineById = (
        this.book.spine as typeof this.book.spine & {
          spineById?: Record<string, number | undefined>;
        }
      ).spineById;
      const byId = spineById?.[target.slice(1)];
      if (typeof byId === 'number') return sections[byId] ?? null;
      const currentIndex = this.current?.start?.index;
      return typeof currentIndex === 'number' ? (sections[currentIndex] ?? null) : null;
    }
    const hashIndex = target.indexOf('#');
    const rawHref = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
    const directIndex = indexes.get(rawHref);
    if (directIndex !== undefined) return sections[directIndex] ?? null;
    const matched = matchSpineHref(rawHref, hrefs);
    if (matched !== null) {
      const matchedIndex = indexes.get(matched);
      if (matchedIndex !== undefined) return sections[matchedIndex] ?? null;
    }
    return null;
  }

  private retainDisplaySection(section: LeaseableSpineSection): void {
    this.getSectionLease(section).displayCount += 1;
  }

  private releaseDisplaySection(section: LeaseableSpineSection): void {
    const lease = this.getSectionLease(section);
    lease.displayCount = Math.max(0, lease.displayCount - 1);
    this.maybeUnloadSection(section, lease);
  }

  private sectionCfiFromRange(section: SpineSection, range: Range): string {
    if (section.document?.querySelector?.(`.${TURNLEAF_DOM_MARK_CLASS}`)) {
      const liveContents = this.findContentsForSpineIndex(section.index);
      if (liveContents?.document === section.document) {
        return this.canonicalCfiFromRange(liveContents, range);
      }
    }
    return (section.cfiFromRange as (targetRange: Range, ignoreClass?: string) => string)(
      range,
      TURNLEAF_DOM_MARK_CLASS,
    );
  }

  private markActiveSpineSectionOwned(): void {
    const { sections } = this.getSpine();
    const activeIndex =
      this.current?.start?.index ??
      (this.rendition?.location?.start as { index?: number } | undefined)?.index;
    if (typeof activeIndex === 'number') {
      const activeSection = sections[activeIndex];
      if (activeSection?.contents) {
        this.getSectionLease(activeSection).transientOwned = false;
      }
    }
    for (const contents of this.getAllLoadedContents()) {
      if (typeof contents.sectionIndex === 'number') {
        const loadedSection = sections[contents.sectionIndex];
        if (loadedSection?.contents) {
          this.getSectionLease(loadedSection).transientOwned = false;
        }
      }
    }
  }

  private maybeUnloadSection(
    section: LeaseableSpineSection,
    lease = this.getSectionLease(section),
  ): void {
    if (!lease.transientOwned) return;
    if (
      lease.transientCount > 0 ||
      lease.loadPromise !== null ||
      lease.displayCount > 0 ||
      lease.viewCount > 0
    ) {
      return;
    }
    if (this.displayOperationCount > 0) {
      this.deferredSectionUnloads.add(section);
      return;
    }
    lease.transientOwned = false;
    this.deferredSectionUnloads.delete(section);
    section.unload?.();
  }

  private async withTransientSection<T>(
    section: LeaseableSpineSection,
    request: (url: string) => Promise<Document>,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    const lease = this.getSectionLease(section);
    if (
      !section.contents &&
      lease.transientCount === 0 &&
      lease.loadPromise === null &&
      lease.displayCount === 0 &&
      lease.viewCount === 0
    ) {
      lease.transientOwned = true;
    }
    lease.transientCount += 1;
    try {
      if (!section.contents) {
        let pending = lease.loadPromise;
        if (!pending) {
          const guardedRequest = async (url: string): Promise<Document> => {
            const loadedDoc = await request(url);
            return section.contents && section.document ? section.document : loadedDoc;
          };
          const started = Promise.resolve(section.load(guardedRequest)).finally(() => {
            if (lease.loadPromise === started) {
              lease.loadPromise = null;
            }
          });
          lease.loadPromise = started;
          pending = started;
        }
        await pending;
      }
      return await fn();
    } finally {
      lease.transientCount = Math.max(0, lease.transientCount - 1);
      this.maybeUnloadSection(section, lease);
    }
  }

  private async runDisplayOperation<T>(
    operation: () => Promise<T>,
    target?: string | LeaseableSpineSection,
    generation?: number,
  ): Promise<T> {
    const targetSection = target !== undefined ? this.resolveTargetSpineSection(target) : null;
    if (targetSection) this.retainDisplaySection(targetSection);
    this.displayOperationCount += 1;
    try {
      const result = await operation();
      if (
        targetSection &&
        (generation === undefined || this.isCurrentLocationOperation(generation))
      ) {
        this.getSectionLease(targetSection).transientOwned = false;
      }
      this.markActiveSpineSectionOwned();
      return result;
    } finally {
      const container = this.bindEpubContainer();
      if (container) this.lockedScrollLeft = container.scrollLeft;
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
      if (targetSection) {
        this.releaseDisplaySection(targetSection);
      }
      if (this.displayOperationCount === 0 && this.deferredSectionUnloads.size > 0) {
        this.markActiveSpineSectionOwned();
        for (const pendingSection of [...this.deferredSectionUnloads]) {
          this.maybeUnloadSection(pendingSection);
        }
      }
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

  private resolveCleanCfiRange(cfi: string, contents?: Contents): Range | null {
    const doc = contents?.document;
    if (doc && typeof doc.createRange === 'function' && cfi.startsWith('epubcfi(')) {
      return resolveEpubCfiInDocument(doc, cfi, true);
    }
    return this.resolveSingleCfiRange(cfi, contents);
  }

  private resolveSingleCfiRange(cfi: string, contents?: Contents): Range | null {
    if (!cfi) return null;
    const doc = contents?.document;
    if (
      doc &&
      cfi.startsWith('epubcfi(') &&
      typeof doc.querySelector === 'function' &&
      doc.querySelector(`.${TURNLEAF_DOM_MARK_CLASS}`) !== null
    ) {
      const resolved = resolveEpubCfiInDocument(doc, cfi, true);
      if (resolved) return resolved;
    }
    try {
      const fromContents = contents?.range?.(cfi, TURNLEAF_DOM_MARK_CLASS);
      if (fromContents) return fromContents;
    } catch {
      // Try rendition range lookup next.
    }
    try {
      const fromRendition = this.rendition?.getRange?.(cfi, TURNLEAF_DOM_MARK_CLASS) ?? null;
      if (fromRendition) return fromRendition;
    } catch {
      // Fall back to document CFI step resolution below.
    }
    if (doc && cfi.startsWith('epubcfi(')) {
      return resolveEpubCfiInDocument(doc, cfi, true);
    }
    return null;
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
          cfi = this.canonicalCfiFromRange(primaryContents, pageRange) || cfi;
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
      const contents = this.findContentsForSpineIndex(spineIndex) ?? undefined;
      const range =
        this.resolveSingleCfiRange(cfi, contents) ??
        this.rendition.getRange?.(cfi, TURNLEAF_DOM_MARK_CLASS) ??
        null;
      if (!range) return null;
      let element =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      while (element?.classList?.contains(TURNLEAF_DOM_MARK_CLASS)) {
        element = element.parentElement;
      }
      if (!element) return null;
      const parts: string[] = [];
      while (element && element.localName !== 'body' && element.localName !== 'html') {
        if (!element.classList?.contains(TURNLEAF_DOM_MARK_CLASS)) {
          const tag = element.localName;
          let index = 1;
          for (
            let sibling = element.previousElementSibling;
            sibling;
            sibling = sibling.previousElementSibling
          ) {
            if (sibling.classList?.contains(TURNLEAF_DOM_MARK_CLASS)) continue;
            if (sibling.localName === tag) index += 1;
          }
          parts.push(`${tag}[${index}]`);
        }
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
        await this.runDisplayOperation(
          async () => {
            if (target === undefined) await rendition.display();
            else await rendition.display(target);
          },
          target ?? '',
          generation,
        );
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
      await this.runDisplayOperation(() => rendition.display(section.href), section, generation);
      if (!this.isCurrentLocationOperation(generation)) return false;
      if (target.contentXPath === '/html/body') return true;
      const contents = (rendition.getContents() as unknown as Contents[]).find(
        (item) => item.sectionIndex === target.spineIndex,
      );
      if (!contents) return false;
      const node = resolveContentXPath(contents.document, target.contentXPath);
      if (!node) return false;
      const cfi = this.cfiFromXPathNode(contents, node);
      const resolvedRange =
        (contents.range(cfi, TURNLEAF_DOM_MARK_CLASS) as Range | null) ??
        (contents.document.querySelector?.(`.${TURNLEAF_DOM_MARK_CLASS}`)
          ? resolveEpubCfiInDocument(contents.document, cfi, true)
          : null);
      if (!resolvedRange) return false;
      await this.runDisplayOperation(() => rendition.display(cfi), section, generation);
      return this.isCurrentLocationOperation(generation);
    } catch {
      // A server XPath from a changed EPUB is not safe to guess around.
      return false;
    }
  }

  private cfiFromXPathNode(contents: Contents, node: Element): string {
    const walker = contents.document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if ((current as Text).parentElement?.closest(IGNORED_TEXT_ANCESTOR_SELECTOR)) continue;
      const offset = current.textContent?.search(/\S/) ?? -1;
      if (offset >= 0) {
        const range = contents.document.createRange();
        range.setStart(current, offset);
        range.collapse(true);
        return contents.cfiFromRange(range, TURNLEAF_DOM_MARK_CLASS);
      }
    }
    return contents.cfiFromNode(node, TURNLEAF_DOM_MARK_CLASS);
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

  private async navigate(display: () => Promise<unknown>, target?: string): Promise<void> {
    const generation = this.beginLocationOperation(true);
    try {
      await this.runDisplayOperation(display, target, generation);
    } catch (error) {
      this.clearPendingNavigationIfCurrent(generation);
      throw error;
    }
  }

  private clearPendingNavigationIfCurrent(
    generation: number,
    restoreOrigin?: ReaderLocationOrigin,
    restoreLinkReturnTarget?: ReaderLinkReturnTarget | null,
  ): void {
    if (this.isCurrentLocationOperation(generation)) {
      this.userNavigationPending = false;
      this.userNavigationStartCfi = null;
      if (restoreOrigin !== undefined) {
        this.userNavigationOrigin = restoreOrigin;
      }
      if (restoreLinkReturnTarget !== undefined) {
        this.pendingLinkReturnTarget = restoreLinkReturnTarget;
      }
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

  private beginLinkedNavigation(href?: string): void {
    const start = this.current?.start ?? this.rendition?.location?.start;
    if (!start) return;
    if (href) {
      const targetSection = this.resolveTargetSpineSection(href);
      if (targetSection) {
        this.getSectionLease(targetSection).transientOwned = false;
      }
    }
    this.locationGeneration += 1;
    this.userNavigationPending = true;
    this.userNavigationStartCfi = start.cfi;
    this.userNavigationOrigin = 'link';
    this.pendingLinkReturnTarget = { cfi: start.cfi, href: start.href };
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private preserveCfi(cfi: string, generation: number, alreadyExpanded = false): void {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || this.userNavigationPending) {
      return;
    }
    if (!alreadyExpanded) {
      this.expandActiveViews(rendition);
    }
    void this.runDisplayOperation(() => rendition.display(cfi), cfi).catch(() => {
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

  private buildMarksCss(palette: ResolvedReaderPalette): string {
    const highlightFillRgb = parseCssColor(palette.highlight.fill) ?? [250, 204, 21];
    const highlightBackground = `rgba(${highlightFillRgb[0]}, ${highlightFillRgb[1]}, ${highlightFillRgb[2]}, ${palette.highlight['fill-opacity']})`;
    return [
      `mark.turnleaf-dom-mark { background: ${highlightBackground} !important; background-color: ${highlightBackground} !important; color: ${palette.text} !important; box-shadow: inset 0 0 0 1px ${palette.highlight.stroke}; border-radius: 0.125em; padding: 0; }`,
      `a mark.turnleaf-dom-mark { color: ${palette.link} !important; }`,
      `mark.turnleaf-dom-mark[data-has-note="true"] { text-decoration-line: underline !important; text-decoration-style: dashed !important; text-decoration-color: ${palette.highlight.stroke} !important; text-decoration-thickness: 2px !important; text-underline-offset: 0.16em !important; }`,
      `.turnleaf-inline-note { display: inline-block !important; width: 0 !important; height: 0 !important; overflow: hidden !important; padding: 0 !important; margin: 0 !important; border: 0 !important; background: transparent !important; }`,
      `.turnleaf-note-trigger { appearance: none; display: inline-flex; align-items: center; justify-content: center; vertical-align: middle; min-width: 1.5rem; min-height: 1.5rem; padding: 0 0.2em; margin-inline-start: 0.15em; border: 1px solid ${palette.text}; border-radius: 9999px; background: ${palette.background} !important; background-color: ${palette.background} !important; color: ${palette.text} !important; font: inherit; font-size: 0.75em; line-height: 1; cursor: pointer; }`,
      `.turnleaf-note-trigger::before { content: "✎"; content: "✎" / ""; }`,
      `.turnleaf-note-trigger:focus-visible { outline: 3px solid ${palette.focusOuter} !important; outline-width: 3px !important; outline-style: solid !important; outline-color: ${palette.focusOuter} !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px ${palette.focusInner} !important; }`,
      `[data-turnleaf-target] { outline: 3px solid ${palette.focusOuter} !important; outline-width: 3px !important; outline-style: solid !important; outline-color: ${palette.focusOuter} !important; outline-offset: 2px !important; box-shadow: inset 0 0 0 1px ${palette.highlight.stroke}, 0 0 0 2px ${palette.focusInner} !important; border-radius: 0.125em; }`,
    ].join('\n');
  }

  private syncThemeCss(css: string, marksCss: string): void {
    const rawContents = (this.rendition?.getContents?.() ?? []) as unknown;
    const list = Array.isArray(rawContents) ? rawContents : [rawContents];
    const documents = new Set<Document>();
    const apply = (doc: Document | null | undefined) => {
      if (doc && !documents.has(doc)) {
        documents.add(doc);
        this.applyThemeCssToDocument(doc, css, marksCss);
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

  private applyThemeCssToDocument(
    document: Document | null | undefined,
    css: string,
    marksCss: string,
  ): void {
    if (!document || typeof document.getElementById !== 'function') return;
    if (css) {
      this.upsertStyleElement(document, TURNLEAF_STYLE_ID, css);
    }
    if (marksCss) {
      this.upsertStyleElement(document, TURNLEAF_MARKS_STYLE_ID, marksCss);
    }
  }

  private upsertStyleElement(document: Document, id: string, css: string): void {
    let style = document.getElementById(id) as HTMLStyleElement | null;
    if (!style) {
      const head =
        document.head ??
        document.documentElement?.insertBefore(
          document.createElement('head'),
          document.documentElement.firstChild,
        );
      if (!head) return;
      style = document.createElement('style');
      style.id = id;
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
