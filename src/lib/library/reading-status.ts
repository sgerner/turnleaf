import type { BookRecord } from '../database/database';

export type ReadingStatus = 'unread' | 'in-progress' | 'completed';

export type ReadingStatusFilter = 'not-completed' | 'all' | 'unread' | 'in-progress' | 'completed';

export const DEFAULT_READING_STATUS_FILTER: ReadingStatusFilter = 'not-completed';

export const READING_STATUS_FILTER_OPTIONS: readonly ReadingStatusFilter[] = [
  'not-completed',
  'all',
  'unread',
  'in-progress',
  'completed',
] as const;

export const READING_STATUS_PREFERENCE_KEY = 'libraryReadingStatus';
export const LEGACY_HIDE_COMPLETED_PREFERENCE_KEY = 'libraryHideCompleted';

export function hasReadingProgress(
  book: Pick<BookRecord, 'pagesRead' | 'hasActiveLocator' | 'localPercentage'>,
): boolean {
  return (
    book.pagesRead > 0 ||
    Boolean(book.hasActiveLocator) ||
    (typeof book.localPercentage === 'number' && book.localPercentage > 0)
  );
}

export function isBookCompleted(
  book: Pick<BookRecord, 'pages' | 'pagesRead' | 'hasActiveLocator'>,
): boolean {
  return (
    book.pages > 0 &&
    book.pagesRead >= book.pages &&
    !(book.pages === 1 && Boolean(book.hasActiveLocator))
  );
}

export function classifyReadingStatus(
  book: Pick<BookRecord, 'pages' | 'pagesRead' | 'hasActiveLocator' | 'localPercentage'>,
): ReadingStatus {
  if (isBookCompleted(book)) return 'completed';
  if (hasReadingProgress(book)) return 'in-progress';
  return 'unread';
}

export function matchesReadingStatusFilter(
  book: Pick<BookRecord, 'pages' | 'pagesRead' | 'hasActiveLocator' | 'localPercentage'>,
  filter: ReadingStatusFilter,
): boolean {
  if (filter === 'all') return true;
  const status = classifyReadingStatus(book);
  if (filter === 'not-completed') return status !== 'completed';
  return status === filter;
}

export function hidesCompletedBooks(filter: ReadingStatusFilter): boolean {
  return filter !== 'all' && filter !== 'completed';
}

export function isReadingStatusFilter(value: unknown): value is ReadingStatusFilter {
  return (
    value === 'not-completed' ||
    value === 'all' ||
    value === 'unread' ||
    value === 'in-progress' ||
    value === 'completed'
  );
}

export function resolveReadingStatusPreference(
  readingStatusValue: string | null | undefined,
  legacyHideCompletedValue?: string | null | undefined,
): { filter: ReadingStatusFilter; migrated: boolean } {
  if (isReadingStatusFilter(readingStatusValue)) {
    return { filter: readingStatusValue, migrated: false };
  }
  if (readingStatusValue === undefined || readingStatusValue === null) {
    if (legacyHideCompletedValue === 'true') {
      return { filter: 'not-completed', migrated: true };
    }
    if (legacyHideCompletedValue === 'false') {
      return { filter: 'all', migrated: true };
    }
  }
  return { filter: DEFAULT_READING_STATUS_FILTER, migrated: false };
}
