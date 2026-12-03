import EpubCFI from 'epubjs/src/epubcfi';
import { toggleBookmark, type StoredReaderLocation } from './bookmarks';

export type CurrentReaderLocation = Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'> & {
  endCfi?: string;
};

export type ReaderPageRange = Pick<CurrentReaderLocation, 'cfi' | 'endCfi' | 'href'>;

const CFI_STEP_PATTERN = /^[1-9]\d*(?:\[[^[\]!,:]*\])?$/;
const CFI_TERMINAL_PATTERN = /^\d+(?:\[[^[\]!,:]*\])?$/;
let epubCfiInstance: EpubCFI | null = null;

function getEpubCfi(): EpubCFI | null {
  if (typeof EpubCFI !== 'function') return null;
  epubCfiInstance ??= new EpubCFI();
  return epubCfiInstance;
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

function compareValidEpubCfis(cfiA: string, cfiB: string): number {
  const epubCfi = getEpubCfi();
  if (!epubCfi) {
    throw new Error('EpubCFI unavailable');
  }
  const parsedA = new EpubCFI(cfiA) as ParsedEpubCfi;
  const parsedB = new EpubCFI(cfiB) as ParsedEpubCfi;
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

export function isBookmarkInRange(
  bookmark: Pick<StoredReaderLocation, 'id' | 'cfi' | 'href'>,
  current: ReaderPageRange,
): boolean {
  const exactId = `${current.cfi}|${current.href}`;
  if (bookmark.id === exactId) return true;
  if (
    bookmark.href === current.href &&
    (bookmark.cfi === current.cfi ||
      (current.endCfi !== undefined && bookmark.cfi === current.endCfi))
  ) {
    return true;
  }

  if (
    bookmark.href &&
    current.href &&
    canonicalHref(bookmark.href) !== canonicalHref(current.href)
  ) {
    return false;
  }

  const startCfi = current.cfi;
  const endCfi = current.endCfi ?? current.cfi;
  if (!isValidEpubCfi(bookmark.cfi) || !isValidEpubCfi(startCfi) || !isValidEpubCfi(endCfi)) {
    return false;
  }

  try {
    const boundsOrder = compareValidEpubCfis(startCfi, endCfi);
    const lowerCfi = boundsOrder <= 0 ? startCfi : endCfi;
    const upperCfi = boundsOrder <= 0 ? endCfi : startCfi;
    return (
      compareValidEpubCfis(bookmark.cfi, lowerCfi) >= 0 &&
      compareValidEpubCfis(bookmark.cfi, upperCfi) <= 0
    );
  } catch {
    return false;
  }
}

export function findBookmarksInRange(
  bookmarks: readonly StoredReaderLocation[],
  current: ReaderPageRange,
): StoredReaderLocation[] {
  return bookmarks.filter((bookmark) => isBookmarkInRange(bookmark, current));
}

export function togglePageBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: CurrentReaderLocation,
  savedAt?: string,
  currentPageLabel?: string,
): StoredReaderLocation[] {
  const visible = new Set(findBookmarksInRange(bookmarks, current).map((bookmark) => bookmark.id));
  if (visible.size) return bookmarks.filter((bookmark) => !visible.has(bookmark.id));
  const { cfi, href, percentage } = current;
  return toggleBookmark(bookmarks, { cfi, href, percentage }, savedAt, currentPageLabel);
}
