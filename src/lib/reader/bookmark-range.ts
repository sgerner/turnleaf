import EpubCFI from 'epubjs/src/epubcfi';
import { toggleBookmark, type StoredReaderLocation } from './bookmarks';

export type CurrentReaderLocation = Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'> & {
  endCfi?: string;
};

export type ReaderPageRange = Pick<CurrentReaderLocation, 'cfi' | 'endCfi' | 'href'>;

const CFI_STEP_PATTERN = /^[1-9]\d*(?:\[[^[\]!,:]*\])?$/;
const CFI_TERMINAL_PATTERN = /^\d+(?:\[[^[\]!,:]*\])?$/;
const MAX_PARSED_CFI_CACHE_SIZE = 256;
let epubCfiInstance: EpubCFI | null = null;
const parsedEpubCfiCache = new Map<string, ParsedEpubCfi>();

function getEpubCfi(): EpubCFI | null {
  if (typeof EpubCFI !== 'function') return null;
  epubCfiInstance ??= new EpubCFI();
  return epubCfiInstance;
}

function getParsedValidEpubCfi(cfi: string): ParsedEpubCfi {
  const cached = parsedEpubCfiCache.get(cfi);
  if (cached !== undefined) {
    parsedEpubCfiCache.delete(cfi);
    parsedEpubCfiCache.set(cfi, cached);
    return cached;
  }
  const parsed = new EpubCFI(cfi) as ParsedEpubCfi;
  while (parsedEpubCfiCache.size >= MAX_PARSED_CFI_CACHE_SIZE) {
    const oldestKey = parsedEpubCfiCache.keys().next().value;
    if (oldestKey === undefined) break;
    parsedEpubCfiCache.delete(oldestKey);
  }
  parsedEpubCfiCache.set(cfi, parsed);
  return parsed;
}

type ParsedCfiStep = {
  type: 'element' | 'text';
  index: number;
  id: string | null;
};

type ParsedCfiSegment = {
  steps: ParsedCfiStep[];
  terminal: {
    offset: number | null;
    assertion: string | null;
  } | null;
};

type ParsedEpubCfi = EpubCFI & {
  spinePos: number;
  range: boolean;
  base: ParsedCfiSegment;
  path: ParsedCfiSegment;
  start: ParsedCfiSegment | null;
  end: ParsedCfiSegment | null;
};

function canonicalHref(href: string): string {
  return href.split('#', 1)[0] ?? '';
}

function isValidCfiComponent(
  component: string,
  options: { allowEmpty?: boolean; allowTerminal?: boolean; minSteps?: number } = {},
): boolean {
  if (component === '') return Boolean(options.allowEmpty);
  const parts = component.split(':');
  if (parts.length > 2) return false;
  if (parts.length === 2 && options.allowTerminal === false) return false;
  const [pathPart, terminalPart] = parts;
  if (!pathPart || !pathPart.startsWith('/')) return false;
  const steps = pathPart.slice(1).split('/');
  const minSteps = options.minSteps ?? 1;
  if (steps.length < minSteps || !steps.every((step) => CFI_STEP_PATTERN.test(step))) {
    return false;
  }
  if (terminalPart !== undefined && !CFI_TERMINAL_PATTERN.test(terminalPart)) {
    return false;
  }
  return true;
}

export function isValidEpubCfi(value: string): boolean {
  if (!value.startsWith('epubcfi(') || !value.endsWith(')')) return false;
  const inner = value.slice(8, -1);
  const indirection = inner.split('!');
  if (indirection.length !== 2) return false;
  const [base, content] = indirection;
  if (!base || !content || base.includes(',')) return false;
  if (!isValidCfiComponent(base, { allowTerminal: false, minSteps: 2 })) return false;

  const ranges = content.split(',');
  if (ranges.length === 1) {
    return isValidCfiComponent(ranges[0]!, { allowTerminal: true, minSteps: 1 });
  }
  if (ranges.length === 3) {
    const [common, startRel, endRel] = ranges;
    return (
      isValidCfiComponent(common!, { allowEmpty: true, allowTerminal: false, minSteps: 1 }) &&
      isValidCfiComponent(startRel!, { allowTerminal: true, minSteps: 1 }) &&
      isValidCfiComponent(endRel!, { allowTerminal: true, minSteps: 1 })
    );
  }
  return false;
}

function resolvedStepsAndTerminal(parsed: ParsedEpubCfi): {
  steps: ParsedCfiStep[];
  offset: number | null;
} {
  if (parsed.range && parsed.start) {
    return {
      steps: parsed.path.steps.concat(parsed.start.steps),
      offset: parsed.start.terminal?.offset ?? null,
    };
  }
  return {
    steps: parsed.path.steps,
    offset: parsed.path.terminal?.offset ?? null,
  };
}

function isZeroStartExtension(shorter: ParsedEpubCfi, longer: ParsedEpubCfi): boolean {
  const shortPoint = resolvedStepsAndTerminal(shorter);
  const longPoint = resolvedStepsAndTerminal(longer);
  if (shortPoint.offset !== null || (longPoint.offset ?? 0) !== 0) return false;
  if (shortPoint.steps.length >= longPoint.steps.length) return false;
  for (let i = 0; i < shortPoint.steps.length; i += 1) {
    const a = shortPoint.steps[i];
    const b = longPoint.steps[i];
    if (!a || !b || a.index !== b.index || a.type !== b.type) return false;
  }
  return longPoint.steps.slice(shortPoint.steps.length).every((step) => step.index === 0);
}

function compareValidEpubCfis(cfiA: string | ParsedEpubCfi, cfiB: string | ParsedEpubCfi): number {
  const epubCfi = getEpubCfi();
  if (!epubCfi) {
    throw new Error('EpubCFI unavailable');
  }
  const parsedA = typeof cfiA === 'string' ? getParsedValidEpubCfi(cfiA) : cfiA;
  const parsedB = typeof cfiB === 'string' ? getParsedValidEpubCfi(cfiB) : cfiB;
  if (parsedA === parsedB) return 0;
  if (parsedA.spinePos === parsedB.spinePos) {
    const pointA = resolvedStepsAndTerminal(parsedA);
    const pointB = resolvedStepsAndTerminal(parsedB);
    const minLen = Math.min(pointA.steps.length, pointB.steps.length);
    for (let i = 0; i < minLen; i += 1) {
      const stepA = pointA.steps[i]!;
      const stepB = pointB.steps[i]!;
      if (stepA.index !== stepB.index) break;
      if (stepA.type !== stepB.type) {
        return stepA.type === 'text' ? -1 : 1;
      }
    }
    if (isZeroStartExtension(parsedA, parsedB) || isZeroStartExtension(parsedB, parsedA)) {
      return 0;
    }
  }
  return epubCfi.compare(parsedA, parsedB);
}

type OrderedPageBounds = {
  lower: ParsedEpubCfi;
  upper: ParsedEpubCfi;
};

function resolveOrderedPageBounds(current: ReaderPageRange): OrderedPageBounds | null {
  const startCfi = current.cfi;
  const endCfi = current.endCfi ?? current.cfi;
  if (!isValidEpubCfi(startCfi) || !isValidEpubCfi(endCfi)) {
    return null;
  }
  try {
    const parsedStart = getParsedValidEpubCfi(startCfi);
    if (endCfi === startCfi) {
      return { lower: parsedStart, upper: parsedStart };
    }
    const parsedEnd = getParsedValidEpubCfi(endCfi);
    const boundsOrder = compareValidEpubCfis(parsedStart, parsedEnd);
    return boundsOrder <= 0
      ? { lower: parsedStart, upper: parsedEnd }
      : { lower: parsedEnd, upper: parsedStart };
  } catch {
    return null;
  }
}

function cfiSpineBase(cfi: string): string | null {
  if (!cfi.startsWith('epubcfi(')) return null;
  const bang = cfi.indexOf('!');
  if (bang <= 8) return null;
  return cfi.slice(8, bang);
}

function isCrossChapterRange(current: ReaderPageRange): boolean {
  if (!current.endCfi || current.endCfi === current.cfi) return false;
  const startBase = cfiSpineBase(current.cfi);
  const endBase = cfiSpineBase(current.endCfi);
  return startBase !== null && endBase !== null && startBase !== endBase;
}

export function isBookmarkInRange(
  bookmark: Pick<StoredReaderLocation, 'id' | 'cfi' | 'href'>,
  current: ReaderPageRange,
): boolean {
  const exactId = `${current.cfi}|${current.href}`;
  if (bookmark.id === exactId) return true;
  const crossChapter = isCrossChapterRange(current);
  if (
    (bookmark.href === current.href && bookmark.cfi === current.cfi) ||
    (current.endCfi !== undefined &&
      bookmark.cfi === current.endCfi &&
      (crossChapter || bookmark.href === current.href))
  ) {
    return true;
  }

  if (
    !crossChapter &&
    bookmark.href &&
    current.href &&
    canonicalHref(bookmark.href) !== canonicalHref(current.href)
  ) {
    return false;
  }

  if (!isValidEpubCfi(bookmark.cfi)) {
    return false;
  }
  const orderedBounds = resolveOrderedPageBounds(current);
  if (!orderedBounds) {
    return false;
  }

  try {
    const parsedBookmark = getParsedValidEpubCfi(bookmark.cfi);
    return (
      compareValidEpubCfis(parsedBookmark, orderedBounds.lower) >= 0 &&
      compareValidEpubCfis(parsedBookmark, orderedBounds.upper) <= 0
    );
  } catch {
    return false;
  }
}

export function findBookmarksInRange(
  bookmarks: readonly StoredReaderLocation[],
  current: ReaderPageRange,
): StoredReaderLocation[] {
  if (bookmarks.length === 0) return [];
  const exactId = `${current.cfi}|${current.href}`;
  const crossChapter = isCrossChapterRange(current);
  const currentHasHref = Boolean(current.href);
  const currentCanonicalHref = currentHasHref ? canonicalHref(current.href) : '';
  let orderedBounds: OrderedPageBounds | null | undefined;
  const matched: StoredReaderLocation[] = [];

  for (let i = 0; i < bookmarks.length; i += 1) {
    const bookmark = bookmarks[i]!;
    if (bookmark.id === exactId) {
      matched.push(bookmark);
      continue;
    }
    if (
      (bookmark.href === current.href && bookmark.cfi === current.cfi) ||
      (current.endCfi !== undefined &&
        bookmark.cfi === current.endCfi &&
        (crossChapter || bookmark.href === current.href))
    ) {
      matched.push(bookmark);
      continue;
    }
    if (
      !crossChapter &&
      bookmark.href &&
      currentHasHref &&
      canonicalHref(bookmark.href) !== currentCanonicalHref
    ) {
      continue;
    }
    if (!isValidEpubCfi(bookmark.cfi)) {
      continue;
    }
    if (orderedBounds === undefined) {
      orderedBounds = resolveOrderedPageBounds(current);
    }
    if (!orderedBounds) {
      continue;
    }
    try {
      const parsedBookmark = getParsedValidEpubCfi(bookmark.cfi);
      if (
        compareValidEpubCfis(parsedBookmark, orderedBounds.lower) >= 0 &&
        compareValidEpubCfis(parsedBookmark, orderedBounds.upper) <= 0
      ) {
        matched.push(bookmark);
      }
    } catch {
      // Ignore malformed bookmark CFIs that fail runtime parsing.
    }
  }

  return matched;
}

export function togglePageBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: CurrentReaderLocation,
  savedAt?: string,
  currentPageLabel?: string,
): StoredReaderLocation[] {
  const visible = new Set(findBookmarksInRange(bookmarks, current).map((bookmark) => bookmark.id));
  if (visible.size) return bookmarks.filter((bookmark) => !visible.has(bookmark.id));
  const { cfi, href, percentage, chapter, excerpt } = current;
  return toggleBookmark(
    bookmarks,
    {
      cfi,
      href,
      percentage,
      ...(chapter !== undefined ? { chapter } : {}),
      ...(excerpt !== undefined ? { excerpt } : {}),
    },
    savedAt,
    currentPageLabel,
  );
}
