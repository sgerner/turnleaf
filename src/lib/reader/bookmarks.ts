import { parseStoredArray } from './preferences';

export interface StoredReaderLocation {
  id: string;
  cfi: string;
  href: string;
  percentage: number;
  label: string;
  savedAt: string;
  updatedAt?: string;
}

export interface StoredReturnLocation {
  cfi: string;
  href: string;
}

export const MAX_BOOKMARKS = 100;
const MAX_HISTORY = 12;
export const MAX_RETURN_STACK = 12;

export function returnStackPreferenceKey(bookId: string): string {
  return `readerReturnStack:${bookId}`;
}

export const READER_PREFERENCE_PREFIXES = [
  'readerBookmarks:',
  'readerAnnotations:',
  'readerHistory:',
  'readerReturnStack:',
] as const;

export type ReaderPreferencePrefix = (typeof READER_PREFERENCE_PREFIXES)[number];

export function hasNonEmptyReaderPreferenceValue(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.trim() !== '' && value.trim() !== '[]';
}

function parseJsonArray(raw: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function mergeReaderPreferenceValue(
  prefix: ReaderPreferencePrefix,
  oldRaw: string | undefined,
  newRaw: string | undefined,
): string | undefined {
  if (prefix === 'readerReturnStack:') return newRaw ?? oldRaw;
  if (oldRaw === undefined) return newRaw;
  if (newRaw === undefined) return oldRaw;
  if (!hasNonEmptyReaderPreferenceValue(oldRaw)) return newRaw;
  if (!hasNonEmptyReaderPreferenceValue(newRaw)) return oldRaw;
  const oldParsed = parseJsonArray(oldRaw);
  const newParsed = parseJsonArray(newRaw);
  if (!oldParsed && !newParsed) return newRaw;
  if (!oldParsed) return newRaw;
  if (!newParsed) return oldRaw;

  if (prefix === 'readerAnnotations:') {
    const merged = new Map<string, Record<string, unknown>>();
    const keyOf = (entry: unknown, index: number): string => {
      if (!entry || typeof entry !== 'object') return `idx:${index}`;
      const record = entry as Record<string, unknown>;
      if (typeof record.cfi === 'string' && record.cfi.trim()) return `cfi:${record.cfi.trim()}`;
      if (typeof record.id === 'string' && record.id) return `id:${record.id}`;
      return `json:${JSON.stringify(record)}`;
    };
    oldParsed.forEach((entry, index) => {
      if (entry && typeof entry === 'object') {
        merged.set(keyOf(entry, index), entry as Record<string, unknown>);
      }
    });
    newParsed.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') return;
      const next = entry as Record<string, unknown>;
      const key = keyOf(entry, oldParsed.length + index);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, next);
        return;
      }
      const existingDate =
        typeof existing.updatedAt === 'string' && existing.updatedAt.trim()
          ? existing.updatedAt.trim()
          : typeof existing.createdAt === 'string'
            ? existing.createdAt
            : '';
      const nextDate =
        typeof next.updatedAt === 'string' && next.updatedAt.trim()
          ? next.updatedAt.trim()
          : typeof next.createdAt === 'string'
            ? next.createdAt
            : '';
      const existingNote = typeof existing.note === 'string' ? existing.note.trim() : '';
      const nextNote = typeof next.note === 'string' ? next.note.trim() : '';
      const nextHasUpdatedAt = typeof next.updatedAt === 'string' && next.updatedAt.trim() !== '';
      if (nextDate > existingDate) {
        merged.set(
          key,
          nextHasUpdatedAt || nextNote ? next : { ...next, note: existingNote || next.note },
        );
      } else if (nextDate === existingDate && nextNote && !existingNote) {
        merged.set(key, next);
      }
    });
    return JSON.stringify([...merged.values()]);
  }

  const merged = new Map<string, Record<string, unknown>>();
  const keyOf = (entry: unknown, index: number): string => {
    if (!entry || typeof entry !== 'object') return `idx:${index}`;
    const record = entry as Record<string, unknown>;
    if (typeof record.id === 'string' && record.id) return record.id;
    return `${String(record.cfi ?? '')}|${String(record.href ?? '')}`;
  };
  for (const [index, entry] of [...newParsed, ...oldParsed].entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const key = keyOf(entry, index);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, record);
      continue;
    }
    const existingSaved =
      typeof existing.updatedAt === 'string' && existing.updatedAt.trim()
        ? existing.updatedAt.trim()
        : typeof existing.savedAt === 'string'
          ? existing.savedAt
          : '';
    const nextSaved =
      typeof record.updatedAt === 'string' && record.updatedAt.trim()
        ? record.updatedAt.trim()
        : typeof record.savedAt === 'string'
          ? record.savedAt
          : '';
    if (nextSaved > existingSaved) merged.set(key, record);
  }
  const values = [...merged.values()];
  if (prefix === 'readerHistory:') {
    values.sort((a, b) => {
      const savedA = typeof a.savedAt === 'string' ? a.savedAt : '';
      const savedB = typeof b.savedAt === 'string' ? b.savedAt : '';
      return savedB.localeCompare(savedA);
    });
    return JSON.stringify(values.slice(0, MAX_HISTORY));
  }
  return JSON.stringify(values);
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

function normalizeLocation(location: StoredReaderLocation): StoredReaderLocation {
  const rawUpdatedAt = (location as { updatedAt?: unknown }).updatedAt;
  const updatedAt =
    typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim() ? rawUpdatedAt.trim() : undefined;
  return {
    id: location.id,
    cfi: location.cfi,
    href: location.href,
    percentage: location.percentage,
    label: location.label,
    savedAt: location.savedAt,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function parseBookmarkItems(values: readonly unknown[]): StoredReaderLocation[] {
  return values.filter(validLocation).map(normalizeLocation);
}

export function parseBookmarks(value: string | null): StoredReaderLocation[] {
  return parseStoredArray(value, validLocation).map(normalizeLocation);
}

export function parseLocationHistory(value: string | null): StoredReaderLocation[] {
  return parseStoredArray(value, validLocation, MAX_HISTORY).map(normalizeLocation);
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
  current: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'>,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation {
  return {
    ...current,
    id: locationId(current),
    label: locationLabel(current.percentage, current.href, currentPageLabel),
    savedAt,
  };
}

export function findBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: Pick<StoredReaderLocation, 'cfi' | 'href'>,
): StoredReaderLocation | null {
  const id = locationId(current);
  return bookmarks.find((bookmark) => bookmark.id === id) ?? null;
}

export function toggleBookmark(
  bookmarks: readonly StoredReaderLocation[],
  current: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'>,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const id = locationId(current);
  const existing = bookmarks.findIndex((bookmark) => bookmark.id === id);
  if (existing >= 0) return bookmarks.filter((_, index) => index !== existing);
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
  updatedAt = new Date().toISOString(),
): StoredReaderLocation[] {
  const trimmed = label.trim();
  if (!trimmed) return [...bookmarks];
  const normalizedUpdatedAt = updatedAt.trim();
  return bookmarks.map((bookmark) =>
    bookmark.id === id
      ? {
          ...bookmark,
          label: trimmed,
          ...(normalizedUpdatedAt ? { updatedAt: normalizedUpdatedAt } : {}),
        }
      : bookmark,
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
  current: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'>,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const entry = bookmarkLocation(current, savedAt, currentPageLabel);
  return [entry, ...history.filter((item) => item.id !== entry.id)].slice(0, MAX_HISTORY);
}

function validReturnLocation(value: unknown): value is StoredReturnLocation {
  if (!value || typeof value !== 'object') return false;
  const location = value as Partial<StoredReturnLocation>;
  return (
    typeof location.cfi === 'string' &&
    location.cfi.trim().length > 0 &&
    typeof location.href === 'string'
  );
}

export function parseReturnStack(value: string | null): StoredReturnLocation[] {
  return parseStoredArray(value, validReturnLocation, MAX_RETURN_STACK).map((entry) => ({
    cfi: entry.cfi,
    href: entry.href,
  }));
}

export function pushReturnLocation(
  stack: readonly StoredReturnLocation[],
  origin: StoredReturnLocation,
): StoredReturnLocation[] {
  if (!origin.cfi.trim()) return [...stack].slice(0, MAX_RETURN_STACK);
  const entry: StoredReturnLocation = { cfi: origin.cfi, href: origin.href };
  if (stack[0]?.cfi === entry.cfi) {
    return [...stack].slice(0, MAX_RETURN_STACK);
  }
  return [entry, ...stack].slice(0, MAX_RETURN_STACK);
}

export function popReturnLocation(stack: readonly StoredReturnLocation[]): {
  target: StoredReturnLocation | null;
  remaining: StoredReturnLocation[];
} {
  if (stack.length === 0) return { target: null, remaining: [] };
  const [target, ...remaining] = stack;
  return { target: target ?? null, remaining };
}

export function reconcileRestoredReturnStack(
  stack: readonly StoredReturnLocation[],
  restoredCfi: string | null,
): StoredReturnLocation[] {
  if (!restoredCfi) return [...stack].slice(0, MAX_RETURN_STACK);
  const matchIndex = stack.findIndex((entry) => entry.cfi === restoredCfi);
  if (matchIndex < 0) return [...stack].slice(0, MAX_RETURN_STACK);
  return stack.slice(matchIndex + 1, matchIndex + 1 + MAX_RETURN_STACK);
}
