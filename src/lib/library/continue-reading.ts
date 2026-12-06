import type { BookRecord } from '../database/database';
import { compareBooksInSeries, sortLibraryBooks } from './series-metadata';

export type ContinueReadingSource = 'in-progress' | 'next-part' | 'next-volume' | 'reading-list';

export interface ContinueReadingOptions {
  locale?: string | undefined;
  readingListMembership?: ReadonlyMap<string, number> | null | undefined;
}

export interface ContinueReadingSelection {
  book: BookRecord;
  source: ContinueReadingSource;
  available: boolean;
}

function isAvailable(book: BookRecord, offline: boolean): boolean {
  return Boolean(book.downloadPath) || (!offline && book.remoteAvailable !== false);
}

function isBookCompleted(book: BookRecord): boolean {
  return book.pages > 0 && book.pagesRead >= book.pages;
}

function isMembershipMap(
  value: ContinueReadingOptions | ReadonlyMap<string, number>,
): value is ReadonlyMap<string, number> {
  return typeof (value as ReadonlyMap<string, number>).has === 'function';
}

function normalizeOptions(
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
): ContinueReadingOptions {
  if (!options) return {};
  if (isMembershipMap(options)) return { readingListMembership: options };
  return options;
}

function chapterSlotKey(book: Pick<BookRecord, 'serverId' | 'seriesId' | 'chapterId'>): string {
  return `${book.serverId}:${book.seriesId}:${book.chapterId}`;
}

function isSameMultiFileNextPart(completed: BookRecord, candidate: BookRecord): boolean {
  return (
    candidate.serverId === completed.serverId &&
    candidate.seriesId === completed.seriesId &&
    candidate.chapterId === completed.chapterId &&
    Boolean(completed.multiFileChapter) &&
    Boolean(candidate.multiFileChapter) &&
    (candidate.chapterEpubIndex ?? 0) > (completed.chapterEpubIndex ?? 0)
  );
}

function isValidSuccessor(
  completed: BookRecord,
  candidate: BookRecord,
  completedSingleFileChapters: ReadonlySet<string>,
): boolean {
  if (
    candidate.serverId === completed.serverId &&
    candidate.seriesId === completed.seriesId &&
    candidate.chapterId === completed.chapterId
  ) {
    return isSameMultiFileNextPart(completed, candidate);
  }
  if (!candidate.multiFileChapter && completedSingleFileChapters.has(chapterSlotKey(candidate))) {
    return false;
  }
  return true;
}

function sortContinuationPeers(
  books: readonly BookRecord[],
  completed: BookRecord,
  locale?: string,
  readingListMembership?: ReadonlyMap<string, number> | null,
): BookRecord[] {
  if (readingListMembership) {
    const baseline = sortLibraryBooks(
      books.filter((book) => book.serverId === completed.serverId),
      'sequence',
      locale,
      readingListMembership,
    );
    const baselineIndex = new Map(baseline.map((book, index) => [book.id, index]));
    return [...baseline].sort((a, b) => {
      const orderA = readingListMembership.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const orderB = readingListMembership.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      if (a.serverId === b.serverId && a.seriesId === b.seriesId) {
        return compareBooksInSeries(a, b, locale);
      }
      return (baselineIndex.get(a.id) ?? 0) - (baselineIndex.get(b.id) ?? 0);
    });
  }

  return books
    .filter((book) => book.serverId === completed.serverId && book.seriesId === completed.seriesId)
    .sort((a, b) => compareBooksInSeries(a, b, locale));
}

export function resolveContinueReading(
  books: readonly BookRecord[],
  offline: boolean,
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
): ContinueReadingSelection | null {
  const { locale, readingListMembership } = normalizeOptions(options);
  const scopedBooks = readingListMembership
    ? books.filter((book) => readingListMembership.has(book.id))
    : books;

  let latest: BookRecord | null = null;
  let inProgress: BookRecord | null = null;
  let fallbackCompleted: BookRecord | null = null;

  for (const book of scopedBooks) {
    if (book.pages <= 0 || book.pagesRead <= 0) continue;
    if (book.pagesRead < book.pages) {
      if (isAvailable(book, offline)) {
        if (!inProgress || (book.lastReadAt ?? '') > (inProgress.lastReadAt ?? '')) {
          inProgress = book;
        }
      }
    } else if (!book.lastReadAt) {
      fallbackCompleted = book;
    }
    if (book.lastReadAt && (!latest || book.lastReadAt > (latest.lastReadAt ?? ''))) {
      latest = book;
    }
  }

  const effectiveLatest = latest ?? (inProgress ? null : fallbackCompleted);
  if (!effectiveLatest || !isBookCompleted(effectiveLatest)) {
    return inProgress ? { book: inProgress, source: 'in-progress', available: true } : null;
  }

  const peers = sortContinuationPeers(scopedBooks, effectiveLatest, locale, readingListMembership);
  let completed = effectiveLatest;
  if (!latest && fallbackCompleted) {
    for (const peer of peers) {
      if (isBookCompleted(peer)) completed = peer;
    }
  }

  const completedSingleFileChapters = new Set<string>();
  for (const peer of peers) {
    if (!peer.multiFileChapter && isBookCompleted(peer)) {
      completedSingleFileChapters.add(chapterSlotKey(peer));
    }
  }

  const after = peers.findIndex((book) => book.id === completed.id);
  if (after < 0) {
    return inProgress ? { book: inProgress, source: 'in-progress', available: true } : null;
  }

  const immediateSuccessor = peers
    .slice(after + 1)
    .find(
      (book) =>
        !isBookCompleted(book) && isValidSuccessor(completed, book, completedSingleFileChapters),
    );

  if (
    !immediateSuccessor ||
    (!immediateSuccessor.downloadPath && immediateSuccessor.remoteAvailable === false)
  ) {
    return inProgress ? { book: inProgress, source: 'in-progress', available: true } : null;
  }

  const source: ContinueReadingSource = readingListMembership
    ? 'reading-list'
    : isSameMultiFileNextPart(completed, immediateSuccessor)
      ? 'next-part'
      : 'next-volume';

  return {
    book: immediateSuccessor,
    source,
    available: isAvailable(immediateSuccessor, offline),
  };
}

export function selectContinueBook(
  books: readonly BookRecord[],
  offline: boolean,
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
): BookRecord | null {
  return resolveContinueReading(books, offline, options)?.book ?? null;
}
