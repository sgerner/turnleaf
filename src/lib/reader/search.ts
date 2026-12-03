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
const SHOW_TEXT_NODES = 4;
const BLOCK_SEPARATOR = '\0';
const epubCfiComparator = new EpubCFI();

const IGNORED_TAGS = new Set(['head', 'script', 'style']);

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

function resolveTextBlock(node: Text, root: Element): Element | null {
  let block: Element | null = null;
  for (let current = node.parentElement; current; current = current.parentElement) {
    const tag = elementTagName(current);
    if (IGNORED_TAGS.has(tag)) return null;
    if (!block && BLOCK_TAGS.has(tag)) {
      block = current;
    }
    if (current === root) break;
  }
  return block ?? root;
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

function mapLowerOffsetToRaw(
  raw: string,
  lower: string,
  lowerOffset: number,
  isEnd: boolean,
): number {
  if (lowerOffset <= 0) return 0;
  if (lowerOffset >= lower.length) return raw.length;
  if (raw.length === lower.length) return lowerOffset;

  let rawIndex = 0;
  let lowerIndex = 0;
  for (const symbol of raw) {
    const nextRawIndex = rawIndex + symbol.length;
    const nextLowerIndex = lowerIndex + symbol.toLowerCase().length;
    if (lowerOffset <= nextLowerIndex) {
      if (lowerOffset === nextLowerIndex) return nextRawIndex;
      return isEnd ? nextRawIndex : rawIndex;
    }
    rawIndex = nextRawIndex;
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
  const sliceStart = Math.max(0, safeStart - limit);
  const sliceEnd = Math.min(blockText.length, safeEnd + limit);

  const before = blockText.slice(sliceStart, safeStart).replace(/\s+/g, ' ');
  const matchedRaw = blockText.slice(safeStart, safeEnd).replace(/\s+/g, ' ');
  const after = blockText.slice(safeEnd, sliceEnd).replace(/\s+/g, ' ');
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
  return value.trim().replace(/\s+/g, ' ');
}

export function clipReaderSearchExcerpt(value: string, limit = DEFAULT_EXCERPT_LIMIT): string {
  const excerpt = value.replace(/\s+/g, ' ').trim();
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
  if (!root || root.localName?.toLowerCase() === 'head') {
    return { matches: [], hasMore: false, nextCursor: null };
  }

  const queryLower = normalizedQuery.toLowerCase();
  if (!queryLower) return { matches: [], hasMore: false, nextCursor: null };

  const segments: TextSegment[] = [];
  const blocks: string[] = [];
  const lowerChunks: string[] = [];
  let lowerCursor = 0;
  let currentBlock: Element | null = null;
  let currentBlockIndex = -1;
  let lastParent: Element | null = null;
  let lastResolvedBlock: Element | null = null;

  const walker = document.createTreeWalker(root, SHOW_TEXT_NODES);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    throwIfAborted(signal);
    const textNode = current as Text;
    const raw = textNode.data;
    if (!raw) continue;

    const parent = textNode.parentElement;
    let block: Element | null;
    if (parent && parent === lastParent) {
      block = lastResolvedBlock;
    } else {
      block = resolveTextBlock(textNode, root);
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
    }

    const lower = raw.toLowerCase();
    if (!lower) continue;

    const existingBlockText = blocks[currentBlockIndex] ?? '';
    const rawOffsetInBlock = existingBlockText.length;
    blocks[currentBlockIndex] = existingBlockText + raw;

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

    const rawStartOffset = mapLowerOffsetToRaw(
      startSegment.raw,
      startSegment.lower,
      matchStart - startSegment.lowerStart,
      false,
    );
    const rawEndOffset = mapLowerOffsetToRaw(
      endSegment.raw,
      endSegment.lower,
      matchEnd - endSegment.lowerStart,
      true,
    );

    const range = document.createRange();
    range.setStart(
      startSegment.node,
      Math.min(startSegment.node.length, Math.max(0, rawStartOffset)),
    );
    range.setEnd(endSegment.node, Math.min(endSegment.node.length, Math.max(0, rawEndOffset)));

    const cfi = cfiFromRange(range);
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
