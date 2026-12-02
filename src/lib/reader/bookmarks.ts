import { EpubCFI } from 'epubjs';
import {
  MAX_LOCATION_HISTORY,
  READER_PREFERENCE_PREFIXES,
  hasNonEmptyReaderPreferenceValue,
  mergeReaderPreferenceValue,
  parseStoredArray,
  type ReaderPreferencePrefix,
} from './preferences';

export {
  READER_PREFERENCE_PREFIXES,
  hasNonEmptyReaderPreferenceValue,
  mergeReaderPreferenceValue,
  type ReaderPreferencePrefix,
};

export interface StoredReaderLocation {
  id: string;
  cfi: string;
  href: string;
  percentage: number;
  label: string;
  savedAt: string;
}

export type CurrentReaderLocation = Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'> & {
  endCfi?: string;
};

export type ReaderPageRange = Pick<CurrentReaderLocation, 'cfi' | 'endCfi' | 'href'>;

export const MAX_BOOKMARKS = 100;
const MAX_HISTORY = MAX_LOCATION_HISTORY;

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
  const exactId = locationId(current);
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

function validLocation(value: unknown): value is StoredReaderLocation {
  if (!value || typeof value !== 'object') return false;
  const location = value as Partial<StoredReaderLocation>;
  return (
    typeof location.id === 'string' &&
    typeof location.cfi === 'string' &&
    typeof location.href === 'string' &&
    typeof location.percentage === 'number' &&
    Number.isFinite(location.percentage) &&
    typeof location.label === 'string' &&
    typeof location.savedAt === 'string'
  );
}

export function serializeLocations(locations: readonly StoredReaderLocation[]): string {
  return JSON.stringify(locations);
}

export function parseBookmarks(value: string | null): StoredReaderLocation[] {
  return parseStoredArray(value, validLocation);
}

export function parseLocationHistory(value: string | null): StoredReaderLocation[] {
  return parseStoredArray(value, validLocation, MAX_HISTORY);
}

function locationId(location: Pick<StoredReaderLocation, 'cfi' | 'href'>): string {
  return `${location.cfi}|${location.href}`;
}

function locationLabel(
  percentage: number,
  href: string,
  currentPageLabel = 'current page',
): string {
  const percent = Math.round(Math.max(0, Math.min(1, percentage)) * 100);
  const chapter = href.split('#', 1)[0]?.split('/').pop() || currentPageLabel;
  return `${percent}% · ${chapter}`;
}

function bookmarkLocation(
  current: CurrentReaderLocation,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation {
  return {
    cfi: current.cfi,
    href: current.href,
    percentage: current.percentage,
    id: locationId(current),
    label: locationLabel(current.percentage, current.href, currentPageLabel),
    savedAt,
  };
}

export function findBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: ReaderPageRange,
): StoredReaderLocation | null {
  return bookmarks.find((bookmark) => isBookmarkInRange(bookmark, current)) ?? null;
}

export function toggleBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: CurrentReaderLocation,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const hasVisibleMatch = bookmarks.some((bookmark) => isBookmarkInRange(bookmark, current));
  if (hasVisibleMatch) {
    return bookmarks.filter((bookmark) => !isBookmarkInRange(bookmark, current));
  }
  if (bookmarks.length >= MAX_BOOKMARKS) return [...bookmarks];
  return [bookmarkLocation(current, savedAt, currentPageLabel), ...bookmarks];
}

export function hasCustomBookmarkLabel(
  bookmark: StoredReaderLocation,
  currentPageLabel = 'current page',
): boolean {
  return (
    bookmark.label !== locationLabel(bookmark.percentage, bookmark.href, currentPageLabel) &&
    bookmark.label !== locationLabel(bookmark.percentage, bookmark.href)
  );
}

export function renameBookmark(
  bookmarks: readonly StoredReaderLocation[],
  id: string,
  label: string,
): StoredReaderLocation[] {
  const trimmed = label.trim();
  if (!trimmed) return [...bookmarks];
  return bookmarks.map((bookmark) =>
    bookmark.id === id ? { ...bookmark, label: trimmed } : bookmark,
  );
}

export function removeBookmark(
  bookmarks: readonly StoredReaderLocation[],
  id: string,
): StoredReaderLocation[] {
  return bookmarks.filter((bookmark) => bookmark.id !== id);
}

export function recordLocation(
  history: readonly StoredReaderLocation[],
  current: CurrentReaderLocation,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const entry = bookmarkLocation(current, savedAt, currentPageLabel);
  return [entry, ...history.filter((item) => item.id !== entry.id)].slice(0, MAX_HISTORY);
}

export function recordJump(
  history: readonly StoredReaderLocation[],
  departure: CurrentReaderLocation | null,
  destination: CurrentReaderLocation,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const departureEntry = departure ? bookmarkLocation(departure, savedAt, currentPageLabel) : null;
  const destinationEntry = bookmarkLocation(destination, savedAt, currentPageLabel);
  const withDeparture =
    departureEntry && departureEntry.id !== destinationEntry.id
      ? [departureEntry, ...history.filter((item) => item.id !== departureEntry.id)]
      : [...history];
  return [
    destinationEntry,
    ...withDeparture.filter((item) => item.id !== destinationEntry.id),
  ].slice(0, MAX_HISTORY);
}
