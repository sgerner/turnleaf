import EpubCFI from 'epubjs/src/epubcfi';

export const MAX_READER_SEARCH_RESULTS = 1000;

export interface ReaderSearchExcerptSegment {
  text: string;
  match: boolean;
}

export interface ReaderSearchResult {
  cfi: string;
  excerpt: string;
  segments: ReaderSearchExcerptSegment[];
  href: string;
  spineIndex: number;
}

export interface ReaderSectionSearchMatch {
  cfi: string;
  excerpt: string;
  segments?: ReaderSearchExcerptSegment[];
}

export interface ReaderSectionSearchCursor {
  query: string;
  lowerOffset: number;
  segmentIndex: number;
}

export interface ReaderSearchCursor {
  query: string;
  sectionIndex: number;
  sectionCursor: ReaderSectionSearchCursor | null;
}

export interface ReaderSectionSearchBatch {
  matches: ReaderSectionSearchMatch[];
  hasMore: boolean;
  nextCursor: ReaderSectionSearchCursor | null;
}

export interface ReaderSectionSearchOptions {
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
  includeSegments?: boolean | undefined;
  onHasMore?: ((hasMore: boolean) => void) | undefined;
  cursor?: ReaderSectionSearchCursor | null | undefined;
}

export type ReaderSearchStepDirection = 'next' | 'prev';

const DEFAULT_EXCERPT_LIMIT = 180;
const SHOW_ELEMENT_NODES = 1;
const SHOW_TEXT_NODES = 4;
const BLOCK_SEPARATOR = '\0';
const epubCfiComparator = new EpubCFI();

const SIMPLE_ASCII_NO_DOUBLE_SPACE = /^(?!.* {2})[\x20-\x7E]*$/;
const FORMAT_CONTROLS_REGEX = /[\u00AD\u200B-\u200F\u2060\uFEFF]/g;
const FORMAT_CONTROLS_TEST_REGEX = /[\u00AD\u200B-\u200F\u2060\uFEFF]/;
const SINGLE_QUOTES_REGEX = /[\u02BC\u2018\u2019\u201B\u2032]/g;
const DOUBLE_QUOTES_REGEX = /[\u201C-\u201F\u2033]/g;
const TYPOGRAPHIC_DASHES_REGEX = /[\u2010-\u2015\u2212]/g;
const LATIN_WITH_MARKS_REGEX = /\p{Script=Latin}[\p{Script=Latin}\p{Mn}]*/gu;
const NON_SPACING_MARKS_REGEX = /\p{Mn}+/gu;
const RAW_CLUSTER_REGEX =
  /[\u00AD\u200B-\u200F\u2060\uFEFF]|[^\S\uFEFF]|[\u1100-\u11FF]+|[^\s\u00AD\u200B-\u200F\u2060\uFEFF](?:[\u00AD\u200B-\u200F\u2060\uFEFF]*(?=\p{M})\p{M}+|\p{M}+)*/gu;

const IGNORED_TAGS = new Set(['head', 'script', 'style', 'noscript', 'template']);
const IGNORED_CLASSES = ['turnleaf-inline-note', 'turnleaf-note-trigger'] as const;

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

interface TextSegment {
  node: Text;
  raw: string;
  lower: string;
  lowerStart: number;
  lowerEnd: number;
  blockIndex: number;
  rawOffsetInBlock: number;
  skipLeadingSpace: boolean;
  identityMapping: boolean;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function elementTagName(element: Element): string {
  const rawName = element.localName || element.nodeName;
  const separator = rawName.indexOf(':');
  return (separator >= 0 ? rawName.slice(separator + 1) : rawName).toLowerCase();
}

function isIgnoredElement(element: Element, tag: string): boolean {
  if (IGNORED_TAGS.has(tag)) return true;
  const classList = element.classList;
  if (!classList) return false;
  for (const className of IGNORED_CLASSES) {
    if (classList.contains(className)) return true;
  }
  return false;
}

function resolveAncestorBlock(start: Element | null, root: Element): Element | null {
  let block: Element | null = null;
  for (let current = start; current; current = current.parentElement) {
    const tag = elementTagName(current);
    if (isIgnoredElement(current, tag)) return null;
    if (!block && BLOCK_TAGS.has(tag)) {
      block = current;
    }
    if (current === root) break;
  }
  return block ?? root;
}

function stripLatinNonSpacingMarks(segment: string): string {
  return segment.normalize('NFD').replace(NON_SPACING_MARKS_REGEX, '').normalize('NFC');
}

function foldClusterChars(cluster: string): string {
  if (cluster.length === 1) {
    const code = cluster.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : cluster;
    }
  }
  const stripped = FORMAT_CONTROLS_TEST_REGEX.test(cluster)
    ? cluster.replace(FORMAT_CONTROLS_REGEX, '')
    : cluster;
  if (!stripped) return '';
  return stripped
    .replace(DOUBLE_QUOTES_REGEX, '"')
    .normalize('NFKC')
    .replace(SINGLE_QUOTES_REGEX, "'")
    .replace(DOUBLE_QUOTES_REGEX, '"')
    .replace(TYPOGRAPHIC_DASHES_REGEX, '-')
    .toLowerCase()
    .replace(LATIN_WITH_MARKS_REGEX, stripLatinNonSpacingMarks);
}

function stripExcerptControls(value: string): string {
  return FORMAT_CONTROLS_TEST_REGEX.test(value) ? value.replace(FORMAT_CONTROLS_REGEX, '') : value;
}

function foldSegmentText(
  raw: string,
  skipLeadingSpace: boolean,
): { lower: string; endsWithSpace: boolean; identityMapping: boolean } {
  const hasLeadingSpace = raw.length > 0 && raw.charCodeAt(0) === 0x20;
  if (!(skipLeadingSpace && hasLeadingSpace) && SIMPLE_ASCII_NO_DOUBLE_SPACE.test(raw)) {
    const lower = raw.toLowerCase();
    return {
      lower,
      endsWithSpace: lower.endsWith(' '),
      identityMapping: true,
    };
  }

  let out = '';
  let inSpace = skipLeadingSpace;
  RAW_CLUSTER_REGEX.lastIndex = 0;
  for (
    let match = RAW_CLUSTER_REGEX.exec(raw);
    match !== null;
    match = RAW_CLUSTER_REGEX.exec(raw)
  ) {
    const folded = foldClusterChars(match[0]);
    if (!folded) continue;
    for (const ch of folded) {
      if (/\s/.test(ch)) {
        if (!inSpace) {
          out += ' ';
          inSpace = true;
        }
      } else {
        out += ch;
        inSpace = false;
      }
    }
  }
  return {
    lower: out,
    endsWithSpace: inSpace,
    identityMapping: false,
  };
}

function findSegmentIndex(
  segments: readonly TextSegment[],
  lowerOffset: number,
  minIndex = 0,
): number {
  let low = minIndex;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const segment = segments[mid];
    if (!segment) return -1;
    if (lowerOffset < segment.lowerStart) {
      high = mid - 1;
    } else if (lowerOffset >= segment.lowerEnd) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function mapSegmentOffsetToRaw(segment: TextSegment, lowerOffset: number, isEnd: boolean): number {
  const { raw, lower, skipLeadingSpace, identityMapping } = segment;
  if (identityMapping) {
    if (lowerOffset <= 0) return 0;
    if (lowerOffset >= lower.length) return raw.length;
    return lowerOffset;
  }
  if (isEnd && lowerOffset <= 0) return 0;

  let lowerIndex = 0;
  let inSpace = skipLeadingSpace;
  RAW_CLUSTER_REGEX.lastIndex = 0;
  for (
    let match = RAW_CLUSTER_REGEX.exec(raw);
    match !== null;
    match = RAW_CLUSTER_REGEX.exec(raw)
  ) {
    const cluster = match[0];
    const rawIndex = match.index;
    const nextRawIndex = rawIndex + cluster.length;
    const folded = foldClusterChars(cluster);
    let emittedLength = 0;
    if (folded) {
      for (const ch of folded) {
        if (/\s/.test(ch)) {
          if (!inSpace) {
            emittedLength += 1;
            inSpace = true;
          }
        } else {
          emittedLength += ch.length;
          inSpace = false;
        }
      }
    }
    const nextLowerIndex = lowerIndex + emittedLength;
    if (isEnd ? nextLowerIndex >= lowerOffset : nextLowerIndex > lowerOffset) {
      if (isEnd) {
        return lowerOffset <= lowerIndex ? rawIndex : nextRawIndex;
      }
      return rawIndex;
    }
    lowerIndex = nextLowerIndex;
  }
  return raw.length;
}

function pushExcerptSegment(
  target: ReaderSearchExcerptSegment[],
  text: string,
  match: boolean,
): void {
  if (!text) return;
  const previous = target[target.length - 1];
  if (previous && previous.match === match) {
    previous.text += text;
    return;
  }
  target.push({ text, match });
}

export function buildBlockExcerptSegments(
  blockText: string,
  matchStart: number,
  matchEnd: number,
  limit = DEFAULT_EXCERPT_LIMIT,
): { excerpt: string; segments: ReaderSearchExcerptSegment[] } {
  const safeStart = Math.max(0, Math.min(blockText.length, matchStart));
  const safeEnd = Math.max(safeStart, Math.min(blockText.length, matchEnd));
  let sliceStart = Math.max(0, safeStart - limit);
  let beforeRaw = stripExcerptControls(blockText.slice(sliceStart, safeStart));
  while (sliceStart > 0 && beforeRaw.length < limit) {
    const step = Math.max(limit, limit - beforeRaw.length);
    sliceStart = Math.max(0, sliceStart - step);
    beforeRaw = stripExcerptControls(blockText.slice(sliceStart, safeStart));
  }

  let sliceEnd = Math.min(blockText.length, safeEnd + limit);
  let afterRaw = stripExcerptControls(blockText.slice(safeEnd, sliceEnd));
  while (sliceEnd < blockText.length && afterRaw.length < limit) {
    const step = Math.max(limit, limit - afterRaw.length);
    sliceEnd = Math.min(blockText.length, sliceEnd + step);
    afterRaw = stripExcerptControls(blockText.slice(safeEnd, sliceEnd));
  }

  const before = beforeRaw.replace(/\s+/g, ' ');
  const matchedRaw = stripExcerptControls(blockText.slice(safeStart, safeEnd)).replace(/\s+/g, ' ');
  const after = afterRaw.replace(/\s+/g, ' ');
  const trimmedBefore = sliceStart === 0 ? before.trimStart() : before;
  const trimmedAfter = sliceEnd === blockText.length ? after.trimEnd() : after;
  const matchedLeading =
    sliceStart === 0 && trimmedBefore.length === 0 ? matchedRaw.trimStart() : matchedRaw;
  const matched =
    sliceEnd === blockText.length && trimmedAfter.length === 0
      ? matchedLeading.trimEnd()
      : matchedLeading;

  if (
    sliceStart === 0 &&
    sliceEnd === blockText.length &&
    trimmedBefore.length + matched.length + trimmedAfter.length <= limit
  ) {
    const segments: ReaderSearchExcerptSegment[] = [];
    pushExcerptSegment(segments, trimmedBefore, false);
    pushExcerptSegment(segments, matched, true);
    pushExcerptSegment(segments, trimmedAfter, false);
    return {
      excerpt: `${trimmedBefore}${matched}${trimmedAfter}`,
      segments,
    };
  }

  if (matched.length >= limit - 2) {
    const normalizedMatch = matched.trim();
    if (normalizedMatch.length <= limit) {
      const segments: ReaderSearchExcerptSegment[] = [];
      pushExcerptSegment(segments, normalizedMatch, true);
      return { excerpt: normalizedMatch, segments };
    }
    const start = Math.max(0, Math.floor((normalizedMatch.length - limit) / 2));
    const inner = normalizedMatch.slice(start, start + Math.max(0, limit - 2));
    const segments: ReaderSearchExcerptSegment[] = [];
    pushExcerptSegment(segments, '…', false);
    pushExcerptSegment(segments, inner, true);
    pushExcerptSegment(segments, '…', false);
    return {
      excerpt: `…${inner}…`,
      segments,
    };
  }

  const budget = Math.max(0, limit - 2 - matched.length);
  const halfBudget = Math.floor(budget / 2);

  if (sliceStart === 0 && trimmedBefore.length <= halfBudget) {
    const maxBody = Math.max(0, limit - 1);
    const afterAllowance = Math.max(0, maxBody - trimmedBefore.length - matched.length);
    const clippedAfter = trimmedAfter.slice(0, afterAllowance).trimEnd();
    const segments: ReaderSearchExcerptSegment[] = [];
    pushExcerptSegment(segments, trimmedBefore, false);
    pushExcerptSegment(segments, matched, true);
    pushExcerptSegment(segments, `${clippedAfter}…`, false);
    return {
      excerpt: `${trimmedBefore}${matched}${clippedAfter}…`,
      segments,
    };
  }

  if (sliceEnd === blockText.length && trimmedAfter.length <= halfBudget) {
    const maxBody = Math.max(0, limit - 1);
    const beforeAllowance = Math.max(0, maxBody - matched.length - trimmedAfter.length);
    const clippedBefore =
      beforeAllowance > 0 ? trimmedBefore.slice(-beforeAllowance).trimStart() : '';
    const segments: ReaderSearchExcerptSegment[] = [];
    pushExcerptSegment(segments, `…${clippedBefore}`, false);
    pushExcerptSegment(segments, matched, true);
    pushExcerptSegment(segments, trimmedAfter, false);
    return {
      excerpt: `…${clippedBefore}${matched}${trimmedAfter}`,
      segments,
    };
  }

  const leftTake = Math.min(
    trimmedBefore.length,
    Math.max(halfBudget, budget - trimmedAfter.length),
  );
  const rightTake = Math.min(trimmedAfter.length, budget - leftTake);
  const midLeft = leftTake > 0 ? trimmedBefore.slice(-leftTake).trimStart() : '';
  const midRight = rightTake > 0 ? trimmedAfter.slice(0, rightTake).trimEnd() : '';
  const prefix = sliceStart > 0 || leftTake < trimmedBefore.length ? '…' : '';
  const suffix = sliceEnd < blockText.length || rightTake < trimmedAfter.length ? '…' : '';
  const segments: ReaderSearchExcerptSegment[] = [];
  pushExcerptSegment(segments, `${prefix}${midLeft}`, false);
  pushExcerptSegment(segments, matched, true);
  pushExcerptSegment(segments, `${midRight}${suffix}`, false);
  return {
    excerpt: `${prefix}${midLeft}${matched}${midRight}${suffix}`,
    segments,
  };
}

export function normalizeReaderSearchQuery(value: string): string {
  if (!value) return '';
  if (SIMPLE_ASCII_NO_DOUBLE_SPACE.test(value)) {
    return value.trim().toLowerCase();
  }
  return foldSegmentText(value, true).lower.trimEnd();
}

export function clipReaderSearchExcerpt(value: string, limit = DEFAULT_EXCERPT_LIMIT): string {
  const excerpt = stripExcerptControls(value).replace(/\s+/g, ' ').trim();
  if (excerpt.length <= limit) return excerpt;
  const start = Math.max(0, Math.floor((excerpt.length - limit) / 2));
  return `…${excerpt.slice(start, start + Math.max(0, limit - 2))}…`;
}

export function compareSearchCfis(cfiA: string, cfiB: string): number | null {
  const first = cfiA.trim();
  const second = cfiB.trim();
  if (!first || !second) return null;
  if (first === second) return 0;
  if (!first.startsWith('epubcfi(') || !second.startsWith('epubcfi(')) {
    return null;
  }
  try {
    const result = epubCfiComparator.compare(first, second);
    return typeof result === 'number' && Number.isFinite(result) ? Math.sign(result) : null;
  } catch {
    return null;
  }
}

export function sortChapterSearchMatches<T extends { cfi: string }>(matches: readonly T[]): T[] {
  if (matches.length <= 1) return [...matches];
  return matches
    .map((item, originalIndex) => ({ item, originalIndex }))
    .sort((left, right) => {
      const cmp = compareSearchCfis(left.item.cfi, right.item.cfi);
      if (cmp !== null && cmp !== 0) return cmp;
      return left.originalIndex - right.originalIndex;
    })
    .map((entry) => entry.item);
}

export function selectChapterStepMatch<T extends { cfi: string }>(
  orderedMatches: readonly T[],
  pivotCfi: string | null | undefined,
  direction: ReaderSearchStepDirection,
  inclusive: boolean,
): { match: T; index: number } | null {
  if (orderedMatches.length === 0) return null;
  const normalizedPivot = pivotCfi?.trim() ?? '';
  if (!normalizedPivot) {
    const edgeIndex = direction === 'next' ? 0 : orderedMatches.length - 1;
    const edgeMatch = orderedMatches[edgeIndex];
    return edgeMatch ? { match: edgeMatch, index: edgeIndex } : null;
  }

  const exactIndex = orderedMatches.findIndex((candidate) => candidate.cfi === normalizedPivot);
  if (exactIndex >= 0) {
    const targetIndex = inclusive
      ? exactIndex
      : direction === 'next'
        ? exactIndex + 1
        : exactIndex - 1;
    const target = orderedMatches[targetIndex];
    return target ? { match: target, index: targetIndex } : null;
  }

  if (direction === 'next') {
    let sawComparable = false;
    for (let index = 0; index < orderedMatches.length; index += 1) {
      const candidate = orderedMatches[index]!;
      const cmp = compareSearchCfis(candidate.cfi, normalizedPivot);
      if (cmp === null) continue;
      sawComparable = true;
      if (inclusive ? cmp >= 0 : cmp > 0) {
        return { match: candidate, index };
      }
    }
    if (!sawComparable) {
      return { match: orderedMatches[0]!, index: 0 };
    }
    return null;
  }

  let sawComparable = false;
  for (let index = orderedMatches.length - 1; index >= 0; index -= 1) {
    const candidate = orderedMatches[index]!;
    const cmp = compareSearchCfis(candidate.cfi, normalizedPivot);
    if (cmp === null) continue;
    sawComparable = true;
    if (inclusive ? cmp <= 0 : cmp < 0) {
      return { match: candidate, index };
    }
  }
  if (!sawComparable) {
    const lastIndex = orderedMatches.length - 1;
    return { match: orderedMatches[lastIndex]!, index: lastIndex };
  }
  return null;
}

export function searchSectionMatches(
  document: Document,
  query: string,
  cfiFromRange: (range: Range) => string,
  options: Omit<ReaderSectionSearchOptions, 'onHasMore'> = {},
): ReaderSectionSearchBatch {
  const { signal, limit = Number.POSITIVE_INFINITY, includeSegments = false, cursor } = options;
  throwIfAborted(signal);

  const normalizedQuery = normalizeReaderSearchQuery(query);
  if (!normalizedQuery || normalizedQuery.includes(BLOCK_SEPARATOR) || !(limit > 0)) {
    return { matches: [], hasMore: false, nextCursor: null };
  }

  const root = document.body ?? document.querySelector?.('body') ?? document.documentElement;
  if (!root || elementTagName(root) === 'head') {
    return { matches: [], hasMore: false, nextCursor: null };
  }

  const queryLower = normalizedQuery;
  if (!queryLower) return { matches: [], hasMore: false, nextCursor: null };

  const segments: TextSegment[] = [];
  const blocks: string[] = [];
  const lowerChunks: string[] = [];
  let lowerCursor = 0;
  let currentBlock: Element | null = null;
  let currentBlockIndex = -1;
  let lastParent: Element | null = null;
  let lastResolvedBlock: Element | null = null;
  let prevEndedWithSpace = false;

  const hasLineBreaks =
    typeof root.querySelector === 'function' ? root.querySelector('br') !== null : true;
  const whatToShow = hasLineBreaks ? SHOW_TEXT_NODES | SHOW_ELEMENT_NODES : SHOW_TEXT_NODES;

  const walker = document.createTreeWalker(root, whatToShow);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    throwIfAborted(signal);

    if (current.nodeType === 1) {
      const element = current as Element;
      if (elementTagName(element) === 'br') {
        const block = resolveAncestorBlock(element.parentElement, root);
        if (block && block === currentBlock && !prevEndedWithSpace && segments.length > 0) {
          lowerChunks.push(' ');
          lowerCursor += 1;
          blocks[currentBlockIndex] = `${blocks[currentBlockIndex] ?? ''} `;
          prevEndedWithSpace = true;
        }
      }
      continue;
    }

    const textNode = current as Text;
    const raw = textNode.data;
    if (!raw) continue;

    const parent = textNode.parentElement;
    let block: Element | null;
    if (parent && parent === lastParent) {
      block = lastResolvedBlock;
    } else {
      block = resolveAncestorBlock(parent, root);
      lastParent = parent;
      lastResolvedBlock = block;
    }
    if (!block) continue;

    if (block !== currentBlock) {
      if (segments.length > 0) {
        lowerChunks.push(BLOCK_SEPARATOR);
        lowerCursor += 1;
      }
      currentBlock = block;
      currentBlockIndex = blocks.length;
      blocks.push('');
      prevEndedWithSpace = false;
    }

    const existingBlockText = blocks[currentBlockIndex] ?? '';
    const rawOffsetInBlock = existingBlockText.length;
    blocks[currentBlockIndex] = existingBlockText + raw;

    const skipLeadingSpace = prevEndedWithSpace;
    const { lower, endsWithSpace, identityMapping } = foldSegmentText(raw, skipLeadingSpace);
    prevEndedWithSpace = endsWithSpace;
    if (!lower) continue;

    const lowerStart = lowerCursor;
    const lowerEnd = lowerStart + lower.length;
    lowerCursor = lowerEnd;
    lowerChunks.push(lower);

    segments.push({
      node: textNode,
      raw,
      lower,
      lowerStart,
      lowerEnd,
      blockIndex: currentBlockIndex,
      rawOffsetInBlock,
      skipLeadingSpace,
      identityMapping,
    });
  }

  if (segments.length === 0) return { matches: [], hasMore: false, nextCursor: null };

  const sectionLower = lowerChunks.join('');
  const validCursor =
    cursor?.query === normalizedQuery &&
    Number.isInteger(cursor.lowerOffset) &&
    cursor.lowerOffset >= 0 &&
    cursor.lowerOffset <= sectionLower.length &&
    Number.isInteger(cursor.segmentIndex) &&
    cursor.segmentIndex >= 0 &&
    cursor.segmentIndex < segments.length;
  const matches: ReaderSectionSearchMatch[] = [];
  let searchFrom = validCursor ? cursor.lowerOffset : 0;
  let minSegmentIndex = validCursor ? cursor.segmentIndex : 0;

  while (searchFrom <= sectionLower.length - queryLower.length) {
    throwIfAborted(signal);
    const matchStart = sectionLower.indexOf(queryLower, searchFrom);
    if (matchStart === -1) break;

    const matchEnd = matchStart + queryLower.length;
    searchFrom = matchEnd;

    const startSegmentIndex = findSegmentIndex(segments, matchStart, minSegmentIndex);
    if (startSegmentIndex === -1) continue;
    minSegmentIndex = startSegmentIndex;

    const startSegment = segments[startSegmentIndex];
    if (!startSegment) continue;

    const endSegmentIndex =
      matchEnd <= startSegment.lowerEnd
        ? startSegmentIndex
        : findSegmentIndex(segments, matchEnd - 1, startSegmentIndex);
    if (endSegmentIndex === -1) continue;

    const endSegment = segments[endSegmentIndex];
    if (!endSegment) continue;

    const rawStartOffset = mapSegmentOffsetToRaw(
      startSegment,
      matchStart - startSegment.lowerStart,
      false,
    );
    const rawEndOffset = mapSegmentOffsetToRaw(endSegment, matchEnd - endSegment.lowerStart, true);

    let cfi: string;
    try {
      const range = document.createRange();
      range.setStart(
        startSegment.node,
        Math.min(startSegment.node.length, Math.max(0, rawStartOffset)),
      );
      range.setEnd(endSegment.node, Math.min(endSegment.node.length, Math.max(0, rawEndOffset)));
      cfi = cfiFromRange(range);
    } catch {
      continue;
    }
    throwIfAborted(signal);
    if (!cfi) continue;

    const blockText = blocks[startSegment.blockIndex] ?? '';
    const built = buildBlockExcerptSegments(
      blockText,
      startSegment.rawOffsetInBlock + rawStartOffset,
      endSegment.rawOffsetInBlock + rawEndOffset,
    );

    if (includeSegments) {
      matches.push({ cfi, excerpt: built.excerpt, segments: built.segments });
    } else {
      matches.push({ cfi, excerpt: built.excerpt });
    }
    if (matches.length >= limit) {
      const hasMore = sectionLower.indexOf(queryLower, searchFrom) !== -1;
      return {
        matches,
        hasMore,
        nextCursor: hasMore
          ? { query: normalizedQuery, lowerOffset: searchFrom, segmentIndex: minSegmentIndex }
          : null,
      };
    }
  }

  return { matches, hasMore: false, nextCursor: null };
}

export function searchSectionDocument(
  document: Document,
  query: string,
  cfiFromRange: (range: Range) => string,
  options: ReaderSectionSearchOptions = {},
): ReaderSectionSearchMatch[] {
  const { onHasMore, ...searchOptions } = options;
  const batch = searchSectionMatches(document, query, cfiFromRange, searchOptions);
  onHasMore?.(batch.hasMore);
  return batch.matches;
}
