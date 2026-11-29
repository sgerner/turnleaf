import { parseStoredArray } from './preferences';

export interface StoredReaderLocation {
  id: string;
  cfi: string;
  href: string;
  percentage: number;
  label: string;
  savedAt: string;
}

export const MAX_BOOKMARKS = 100;
const MAX_HISTORY = 12;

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
  current: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'>,
  savedAt = new Date().toISOString(),
  currentPageLabel = 'current page',
): StoredReaderLocation[] {
  const entry = bookmarkLocation(current, savedAt, currentPageLabel);
  return [entry, ...history.filter((item) => item.id !== entry.id)].slice(0, MAX_HISTORY);
}
