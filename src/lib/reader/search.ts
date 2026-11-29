export interface ReaderSearchResult {
  cfi: string;
  excerpt: string;
  href: string;
  spineIndex: number;
}

export interface SectionSearchMatch {
  cfi: string;
  excerpt: string;
}

const IGNORED_SEARCH_ANCESTOR_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  '.turnleaf-inline-note',
  '.turnleaf-note-trigger',
].join(', ');

const SEARCH_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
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
  'hr',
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

interface FoldedCharOrigin {
  startNode: Text | null;
  startOffset: number;
  endNode: Text | null;
  endOffset: number;
  blockIndex: number;
  blockCharOffset: number;
}

function findSearchRoot(document: Document): Element | null {
  if (document.body) return document.body;
  const root = document.documentElement;
  if (!root) return null;
  return [...root.children].find((element) => element.localName.toLowerCase() === 'body') ?? root;
}

function findNearestBlock(node: Node, root: Element): Element {
  for (
    let current = node.parentElement;
    current && current !== root;
    current = current.parentElement
  ) {
    if (SEARCH_BLOCK_TAGS.has(current.localName.toLowerCase())) {
      return current;
    }
  }
  return root;
}

function buildMatchExcerpt(blockText: string, start: number, end: number, limit = 180): string {
  const trimmedBlock = blockText.trim();
  if (trimmedBlock.length <= limit) {
    return clipReaderSearchExcerpt(trimmedBlock, limit);
  }
  const center = Math.floor((start + end) / 2);
  const windowRadius = Math.max(limit, end - start + 40);
  const sliceStart = Math.max(0, center - Math.floor(windowRadius / 2));
  const sliceEnd = Math.min(blockText.length, sliceStart + windowRadius);
  const adjustedStart = Math.max(0, sliceEnd - windowRadius);
  const windowText = blockText.slice(adjustedStart, sliceEnd).trim();
  const clipped = clipReaderSearchExcerpt(windowText, limit);
  if (clipped.startsWith('…') && clipped.endsWith('…')) return clipped;
  const prefix = adjustedStart > 0 && !clipped.startsWith('…') ? '…' : '';
  const suffix = sliceEnd < blockText.length && !clipped.endsWith('…') ? '…' : '';
  return `${prefix}${clipped}${suffix}`;
}

export function normalizeReaderSearchQuery(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function clipReaderSearchExcerpt(value: string, limit = 180): string {
  const excerpt = value.replace(/\s+/g, ' ').trim();
  if (excerpt.length <= limit) return excerpt;
  const start = Math.max(0, Math.floor((excerpt.length - limit) / 2));
  return `…${excerpt.slice(start, start + Math.max(0, limit - 2))}…`;
}

export function searchSectionDocument(
  document: Document,
  query: string,
  cfiFromRange: (range: Range) => string,
  limit = Infinity,
): SectionSearchMatch[] {
  const normalizedQuery = normalizeReaderSearchQuery(query);
  if (!normalizedQuery || limit <= 0) return [];
  const foldedQuery = normalizedQuery.toLowerCase();
  if (!foldedQuery) return [];

  const root = findSearchRoot(document);
  if (!root || typeof document.createTreeWalker !== 'function') return [];

  const foldedUnits: string[] = [];
  const origins: FoldedCharOrigin[] = [];
  const blockTexts: string[] = [''];
  let currentBlock: Element | null = null;
  let currentBlockIndex = 0;

  const appendBlockBreak = (): void => {
    if (foldedUnits.length === 0 || foldedUnits[foldedUnits.length - 1] === '\n') return;
    foldedUnits.push('\n');
    origins.push({
      startNode: null,
      startOffset: 0,
      endNode: null,
      endOffset: 0,
      blockIndex: currentBlockIndex,
      blockCharOffset: blockTexts[currentBlockIndex]?.length ?? 0,
    });
    currentBlockIndex = blockTexts.length;
    blockTexts.push('');
  };

  const appendVirtualSpace = (): void => {
    const last = foldedUnits[foldedUnits.length - 1];
    if (!last || last === ' ' || last === '\n') return;
    const blockText = blockTexts[currentBlockIndex] ?? '';
    const blockCharOffset = blockText.length;
    blockTexts[currentBlockIndex] = `${blockText} `;
    foldedUnits.push(' ');
    origins.push({
      startNode: null,
      startOffset: 0,
      endNode: null,
      endOffset: 0,
      blockIndex: currentBlockIndex,
      blockCharOffset,
    });
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      const element = current as Element;
      if (
        element.localName.toLowerCase() === 'br' &&
        !element.closest(IGNORED_SEARCH_ANCESTOR_SELECTOR)
      ) {
        appendVirtualSpace();
      }
      continue;
    }

    const textNode = current as Text;
    const raw = textNode.data;
    if (!raw) continue;
    if (textNode.parentElement?.closest(IGNORED_SEARCH_ANCESTOR_SELECTOR)) continue;

    const block = findNearestBlock(textNode, root);
    if (!raw.trim() && block === root) continue;

    if (currentBlock !== null && block !== currentBlock) {
      appendBlockBreak();
    }
    currentBlock = block;

    let rawOffset = 0;
    for (const ch of raw) {
      const nextRawOffset = rawOffset + ch.length;
      if (/\s/.test(ch)) {
        const lastUnit = foldedUnits[foldedUnits.length - 1];
        if (lastUnit && lastUnit !== ' ' && lastUnit !== '\n') {
          const blockText = blockTexts[currentBlockIndex] ?? '';
          const blockCharOffset = blockText.length;
          blockTexts[currentBlockIndex] = `${blockText} `;
          foldedUnits.push(' ');
          origins.push({
            startNode: textNode,
            startOffset: rawOffset,
            endNode: textNode,
            endOffset: nextRawOffset,
            blockIndex: currentBlockIndex,
            blockCharOffset,
          });
        } else if (lastUnit === ' ') {
          const prevOrigin = origins[origins.length - 1];
          if (prevOrigin && prevOrigin.endNode === textNode) {
            prevOrigin.endOffset = nextRawOffset;
          }
        }
      } else {
        const blockText = blockTexts[currentBlockIndex] ?? '';
        const blockCharOffset = blockText.length;
        blockTexts[currentBlockIndex] = `${blockText}${ch}`;
        const folded = ch.toLowerCase();
        const oneToOneUnits = ch.length === folded.length;
        for (let unit = 0; unit < folded.length; unit += 1) {
          foldedUnits.push(folded[unit]!);
          origins.push({
            startNode: textNode,
            startOffset: oneToOneUnits ? rawOffset + unit : rawOffset,
            endNode: textNode,
            endOffset: oneToOneUnits ? rawOffset + unit + 1 : nextRawOffset,
            blockIndex: currentBlockIndex,
            blockCharOffset,
          });
        }
      }
      rawOffset = nextRawOffset;
    }
  }

  if (foldedUnits.length < foldedQuery.length) return [];

  const haystack = foldedUnits.join('');
  const matches: SectionSearchMatch[] = [];
  let searchFrom = 0;

  while (searchFrom <= haystack.length - foldedQuery.length && matches.length < limit) {
    const matchStart = haystack.indexOf(foldedQuery, searchFrom);
    if (matchStart === -1) break;
    const matchEnd = matchStart + foldedQuery.length - 1;
    searchFrom = matchStart + Math.max(1, foldedQuery.length);

    const startOrigin = origins[matchStart];
    const endOrigin = origins[matchEnd];
    if (!startOrigin?.startNode || !endOrigin?.endNode) continue;

    try {
      const range = document.createRange();
      range.setStart(startOrigin.startNode, startOrigin.startOffset);
      range.setEnd(endOrigin.endNode, endOrigin.endOffset);
      const cfi = cfiFromRange(range);
      if (!cfi) continue;
      const blockText = blockTexts[startOrigin.blockIndex] ?? '';
      const excerptEnd =
        endOrigin.blockIndex === startOrigin.blockIndex
          ? endOrigin.blockCharOffset + 1
          : blockText.length;
      matches.push({
        cfi,
        excerpt: buildMatchExcerpt(blockText, startOrigin.blockCharOffset, excerptEnd),
      });
    } catch {
      // Ignore matches whose DOM range cannot be converted into a CFI.
    }
  }

  return matches;
}
