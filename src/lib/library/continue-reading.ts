import type { BookRecord } from '../database/database';
import { sortLibraryBooks } from './series-metadata';

function isAvailable(book: BookRecord, offline: boolean): boolean {
  return Boolean(book.downloadPath) || (!offline && book.remoteAvailable !== false);
}

function isSameSeriesEdition(candidate: BookRecord, completed: BookRecord): boolean {
  if (candidate.seriesId !== completed.seriesId) return false;
  if (candidate.chapterId === completed.chapterId) return true;
  return (
    candidate.volumeNumber != null &&
    completed.volumeNumber != null &&
    candidate.volumeNumber > 0 &&
    candidate.volumeNumber === completed.volumeNumber
  );
}

export interface ContinueReadingSelection {
  readonly book: BookRecord;
  readonly nextInList: boolean;
}

function selectGlobalContinueBook(
  books: readonly BookRecord[],
  offline: boolean,
  locale?: string,
): BookRecord | null {
  let latest: BookRecord | null = null;
  let inProgress: BookRecord | null = null;
  for (const book of books) {
    if (book.pages <= 0 || book.pagesRead <= 0) continue;
    if (book.pagesRead < book.pages) {
      if (!isAvailable(book, offline)) continue;
      if (!inProgress || (book.lastReadAt ?? '') > (inProgress.lastReadAt ?? '')) {
        inProgress = book;
      }
    }
    if (book.lastReadAt && (!latest || book.lastReadAt > (latest.lastReadAt ?? ''))) latest = book;
  }
  if (!latest || latest.pagesRead < latest.pages) return inProgress;

  const completed = latest;
  const peers = sortLibraryBooks(
    books.filter(
      (book) => book.serverId === completed.serverId && book.seriesId === completed.seriesId,
    ),
    'title',
    locale,
  );
  const after = peers.findIndex((book) => book.id === completed.id);
  return (
    peers
      .slice(after + 1)
      .find(
        (book) =>
          book.chapterId !== completed.chapterId &&
          book.pagesRead === 0 &&
          isAvailable(book, offline),
      ) ?? inProgress
  );
}

export function selectContinueReading(
  books: readonly BookRecord[],
  offline: boolean,
  readingListMembership?: ReadonlyMap<string, number> | null,
  locale?: string,
): ContinueReadingSelection | null {
  if (readingListMembership) {
    const listBooks = sortLibraryBooks(
      books.filter((book) => readingListMembership.has(book.id)),
      'sequence',
      locale,
      readingListMembership,
    );
    let latest: BookRecord | null = null;
    let latestCompletedFallback: BookRecord | null = null;
    let inProgress: BookRecord | null = null;
    for (const book of listBooks) {
      if (book.pages <= 0 || book.pagesRead <= 0) continue;
      if (book.pagesRead < book.pages) {
        if (!isAvailable(book, offline)) continue;
        if (!inProgress || (book.lastReadAt ?? '') >= (inProgress.lastReadAt ?? '')) {
          inProgress = book;
        }
      } else {
        latestCompletedFallback = book;
      }
      if (book.lastReadAt && (!latest || book.lastReadAt >= (latest.lastReadAt ?? ''))) {
        latest = book;
      }
    }

    const effectiveLatest = latest ?? (inProgress ? null : latestCompletedFallback);
    if (effectiveLatest) {
      if (effectiveLatest.pagesRead < effectiveLatest.pages) {
        if (inProgress) return { book: inProgress, nextInList: false };
      } else {
        const after = listBooks.findIndex((book) => book.id === effectiveLatest.id);
        const nextBook = listBooks
          .slice(after + 1)
          .find(
            (book) =>
              !isSameSeriesEdition(book, effectiveLatest) &&
              book.pagesRead === 0 &&
              isAvailable(book, offline),
          );
        if (nextBook) return { book: nextBook, nextInList: true };
        if (inProgress) return { book: inProgress, nextInList: false };
      }
    } else if (inProgress) {
      return { book: inProgress, nextInList: false };
    }
  }

  const fallback = selectGlobalContinueBook(books, offline, locale);
  return fallback ? { book: fallback, nextInList: false } : null;
}

export function selectContinueBook(
  books: readonly BookRecord[],
  offline: boolean,
  readingListMembership?: ReadonlyMap<string, number> | null,
  locale?: string,
): BookRecord | null {
  return selectContinueReading(books, offline, readingListMembership, locale)?.book ?? null;
}
