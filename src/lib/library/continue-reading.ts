import type { BookRecord } from '../database/database';
import { usableSequenceNumber } from '../kavita/normalization';
import { compareBooksInSeries, sortLibraryBooks } from './series-metadata';

export type ContinueReadingSource = 'in-progress' | 'next-part' | 'next-volume' | 'reading-list';

export interface ContinueReadingOptions {
  locale?: string | undefined;
  readingListMembership?: ReadonlyMap<string, number> | null | undefined;
}

export interface ResolvedContinueReading {
  readonly book: BookRecord;
  readonly source: ContinueReadingSource;
  readonly available: boolean;
}

export interface ContinueReadingSelection {
  readonly book: BookRecord;
  readonly nextInList: boolean;
}

function isAvailable(book: BookRecord, offline: boolean): boolean {
  return Boolean(book.downloadPath) || (!offline && book.remoteAvailable !== false);
}

function hasReadingProgress(book: BookRecord): boolean {
  return (
    book.pagesRead > 0 ||
    Boolean(book.hasActiveLocator) ||
    (typeof book.localPercentage === 'number' && book.localPercentage > 0)
  );
}

function isBookCompleted(book: BookRecord): boolean {
  return (
    book.pages > 0 &&
    book.pagesRead >= book.pages &&
    !(book.pages === 1 && Boolean(book.hasActiveLocator))
  );
}

function isMembershipMap(
  value: ContinueReadingOptions | ReadonlyMap<string, number>,
): value is ReadonlyMap<string, number> {
  return typeof (value as ReadonlyMap<string, number>).has === 'function';
}

function normalizeOptions(
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
  locale?: string,
): ContinueReadingOptions {
  if (!options) return locale !== undefined ? { locale } : {};
  if (isMembershipMap(options)) {
    return locale !== undefined
      ? { readingListMembership: options, locale }
      : { readingListMembership: options };
  }
  return locale !== undefined && options.locale === undefined ? { ...options, locale } : options;
}

function chapterSlotKey(book: Pick<BookRecord, 'serverId' | 'seriesId' | 'chapterId'>): string {
  return `${book.serverId}:${book.seriesId}:${book.chapterId}`;
}

function chapterSequenceOf(book: BookRecord): number | null {
  return usableSequenceNumber(book.sortOrder) ?? usableSequenceNumber(book.minNumber);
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

function isSameSeriesDuplicateVolumeEdition(completed: BookRecord, candidate: BookRecord): boolean {
  if (candidate.serverId !== completed.serverId || candidate.seriesId !== completed.seriesId) {
    return false;
  }
  if (
    candidate.volumeNumber == null ||
    completed.volumeNumber == null ||
    candidate.volumeNumber <= 0 ||
    candidate.volumeNumber !== completed.volumeNumber
  ) {
    return false;
  }
  const completedSeq = chapterSequenceOf(completed);
  const candidateSeq = chapterSequenceOf(candidate);
  if (completedSeq !== null && candidateSeq !== null && candidateSeq > completedSeq) {
    return false;
  }
  return true;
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
  if (isSameSeriesDuplicateVolumeEdition(completed, candidate)) {
    return false;
  }
  return true;
}

function sortReadingListPeers(
  books: readonly BookRecord[],
  readingListMembership: ReadonlyMap<string, number>,
  locale?: string,
): BookRecord[] {
  const baseline = sortLibraryBooks(
    books.filter((book) => readingListMembership.has(book.id)),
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

export function resolveContinueReading(
  books: readonly BookRecord[],
  offline: boolean,
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
  localeArg?: string,
): ResolvedContinueReading | null {
  const { locale, readingListMembership } = normalizeOptions(options, localeArg);
  const orderedInputs = readingListMembership
    ? sortReadingListPeers(books, readingListMembership, locale)
    : books;

  let latest: BookRecord | null = null;
  let inProgress: BookRecord | null = null;
  let fallbackCompleted: BookRecord | null = null;

  for (const book of orderedInputs) {
    if (book.pages <= 0 || !hasReadingProgress(book)) continue;
    if (!isBookCompleted(book)) {
      if (isAvailable(book, offline)) {
        const tieBreak = readingListMembership
          ? (book.lastReadAt ?? '') >= (inProgress?.lastReadAt ?? '')
          : (book.lastReadAt ?? '') > (inProgress?.lastReadAt ?? '');
        if (!inProgress || tieBreak) {
          inProgress = book;
        }
      }
    } else if (!book.lastReadAt) {
      fallbackCompleted = book;
    }
    if (book.lastReadAt) {
      const latestTieBreak = readingListMembership
        ? book.lastReadAt >= (latest?.lastReadAt ?? '')
        : book.lastReadAt > (latest?.lastReadAt ?? '');
      if (!latest || latestTieBreak) {
        latest = book;
      }
    }
  }

  const effectiveLatest = latest ?? (inProgress ? null : fallbackCompleted);
  if (!effectiveLatest || !isBookCompleted(effectiveLatest)) {
    return inProgress ? { book: inProgress, source: 'in-progress', available: true } : null;
  }

  const peers = readingListMembership
    ? orderedInputs.filter((book) => book.serverId === effectiveLatest.serverId)
    : orderedInputs
        .filter(
          (book) =>
            book.serverId === effectiveLatest.serverId &&
            book.seriesId === effectiveLatest.seriesId,
        )
        .sort((a, b) => compareBooksInSeries(a, b, locale));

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

  const source: ContinueReadingSource = isSameMultiFileNextPart(completed, immediateSuccessor)
    ? 'next-part'
    : readingListMembership
      ? 'reading-list'
      : 'next-volume';

  return {
    book: immediateSuccessor,
    source,
    available: isAvailable(immediateSuccessor, offline),
  };
}

export function selectContinueReading(
  books: readonly BookRecord[],
  offline: boolean,
  readingListMembership?: ReadonlyMap<string, number> | null,
  locale?: string,
): ContinueReadingSelection | null {
  const resolved = resolveContinueReading(books, offline, readingListMembership, locale);
  if (!resolved) return null;
  return {
    book: resolved.book,
    nextInList: resolved.source === 'reading-list',
  };
}

export function selectContinueBook(
  books: readonly BookRecord[],
  offline: boolean,
  options?: ContinueReadingOptions | ReadonlyMap<string, number> | null,
  locale?: string,
): BookRecord | null {
  return resolveContinueReading(books, offline, options, locale)?.book ?? null;
}
