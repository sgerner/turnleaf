import { SUPPORTED_LOCALES, t, translate } from '../i18n/index.svelte';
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

function locationLabel(percentage: number, href: string): string {
  const percent = Math.round(Math.max(0, Math.min(1, percentage)) * 100);
  const chapter = href.split('#', 1)[0]?.split('/').pop() || t('reader.bookmarks.currentPage');
  return `${percent}% · ${chapter}`;
}

export function formatStoredLocationLabel(location: StoredReaderLocation): string {
  const chapter = location.href.split('#', 1)[0]?.split('/').pop();
  if (chapter) return location.label;
  const percent = Math.round(Math.max(0, Math.min(1, location.percentage)) * 100);
  const currentFallback = `${percent}% · ${t('reader.bookmarks.currentPage')}`;
  if (location.label === currentFallback) return currentFallback;
  const matchesKnownDefault = SUPPORTED_LOCALES.some(
    (option) =>
      location.label === `${percent}% · ${translate(option.code, 'reader.bookmarks.currentPage')}`,
  );
  return matchesKnownDefault ? currentFallback : location.label;
}

function bookmarkLocation(
  current: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'>,
  savedAt = new Date().toISOString(),
): StoredReaderLocation {
  return {
    ...current,
    id: locationId(current),
    label: locationLabel(current.percentage, current.href),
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
): StoredReaderLocation[] {
  const id = locationId(current);
  const existing = bookmarks.findIndex((bookmark) => bookmark.id === id);
  if (existing >= 0) return bookmarks.filter((_, index) => index !== existing);
  if (bookmarks.length >= MAX_BOOKMARKS) return [...bookmarks];
  return [bookmarkLocation(current, savedAt), ...bookmarks];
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
): StoredReaderLocation[] {
  const entry = bookmarkLocation(current, savedAt);
  return [entry, ...history.filter((item) => item.id !== entry.id)].slice(0, MAX_HISTORY);
}
