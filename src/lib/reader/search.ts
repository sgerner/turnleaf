export interface ReaderSearchResult {
  cfi: string;
  excerpt: string;
  href: string;
  spineIndex: number;
}

export interface ReaderSectionSearchMatch {
  cfi: string;
  excerpt: string;
}

export interface ReaderSectionSearchOptions {
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
}

const DEFAULT_EXCERPT_LIMIT = 180;
const SHOW_TEXT_NODES = 4;
const BLOCK_SEPARATOR = '\0';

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

function formatBlockExcerpt(
  blockText: string,
  matchStart: number,
  matchEnd: number,
  limit = DEFAULT_EXCERPT_LIMIT,
): string {
  if (blockText.length <= limit) {
    return clipReaderSearchExcerpt(blockText, limit);
  }
  const sliceStart = Math.max(0, matchStart - limit);
  const sliceEnd = Math.min(blockText.length, matchEnd + limit);
  if (sliceStart === 0 && sliceEnd === blockText.length) {
    const normalized = blockText.replace(/\s+/g, ' ').trim();
    if (normalized.length <= limit) return normalized;
  }

  const before = blockText.slice(sliceStart, matchStart).replace(/\s+/g, ' ');
  const matched = blockText.slice(matchStart, matchEnd).replace(/\s+/g, ' ');
  const after = blockText.slice(matchEnd, sliceEnd).replace(/\s+/g, ' ');
  const trimmedBefore = sliceStart === 0 ? before.trimStart() : before;
  const trimmedAfter = sliceEnd === blockText.length ? after.trimEnd() : after;

  const fullWindow = `${trimmedBefore}${matched}${trimmedAfter}`;
  if (sliceStart === 0 && sliceEnd === blockText.length && fullWindow.length <= limit) {
    return fullWindow;
  }
  if (matched.length >= limit - 2) {
    return clipReaderSearchExcerpt(matched, limit);
  }

  const budget = Math.max(0, limit - 2 - matched.length);
  const halfBudget = Math.floor(budget / 2);

  if (sliceStart === 0 && trimmedBefore.length <= halfBudget) {
    const body = fullWindow.slice(0, Math.max(0, limit - 1)).trimEnd();
    return clipReaderSearchExcerpt(`${body}…`, limit);
  }
  if (sliceEnd === blockText.length && trimmedAfter.length <= halfBudget) {
    const body = fullWindow.slice(-Math.max(0, limit - 1)).trimStart();
    return clipReaderSearchExcerpt(`…${body}`, limit);
  }

  const pad = halfBudget + 16;
  const centered = `${trimmedBefore.slice(-pad)}${matched}${trimmedAfter.slice(0, pad)}`;
  return clipReaderSearchExcerpt(centered, limit);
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

export function searchSectionDocument(
  document: Document,
  query: string,
  cfiFromRange: (range: Range) => string,
  options: ReaderSectionSearchOptions = {},
): ReaderSectionSearchMatch[] {
  const { signal, limit = Number.POSITIVE_INFINITY } = options;
  throwIfAborted(signal);

  const normalizedQuery = normalizeReaderSearchQuery(query);
  if (!normalizedQuery || normalizedQuery.includes(BLOCK_SEPARATOR) || !(limit > 0)) {
    return [];
  }

  const root = document.body ?? document.querySelector?.('body') ?? document.documentElement;
  if (!root || root.localName?.toLowerCase() === 'head') return [];

  const queryLower = normalizedQuery.toLowerCase();
  if (!queryLower) return [];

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

  if (segments.length === 0) return [];

  const sectionLower = lowerChunks.join('');
  const matches: ReaderSectionSearchMatch[] = [];
  let searchFrom = 0;
  let minSegmentIndex = 0;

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
    const excerpt = formatBlockExcerpt(
      blockText,
      startSegment.rawOffsetInBlock + rawStartOffset,
      endSegment.rawOffsetInBlock + rawEndOffset,
    );

    matches.push({ cfi, excerpt });
    if (matches.length >= limit) break;
  }

  return matches;
}
