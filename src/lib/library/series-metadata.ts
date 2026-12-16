import type { BookRecord } from '../database/database';
import { usableSequenceNumber } from '../kavita/normalization';
import { resolveBookSizeBytes } from './book-size';

export type LibrarySortOrder =
  'title' | 'author' | 'recent' | 'added' | 'size' | 'rating' | 'sequence';

const collatorsByLocale = new Map<string, Intl.Collator>();

function naturalCollator(locale?: string): Intl.Collator {
  const key = locale ?? '';
  let collator = collatorsByLocale.get(key);
  if (!collator) {
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
    collatorsByLocale.set(key, collator);
  }
  return collator;
}

function compareNaturalTextWithCollator(a: string, b: string, collator: Intl.Collator): number {
  const primary = collator.compare(a, b);
  if (primary !== 0) return primary;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareNaturalText(a: string, b: string, locale?: string): number {
  return compareNaturalTextWithCollator(a, b, naturalCollator(locale));
}

function compareOptionalSequence(a: number | null, b: number | null): number {
  if (a !== null && b !== null) return a - b;
  if (a !== null) return -1;
  if (b !== null) return 1;
  return 0;
}

export function compareBooksInSeries(a: BookRecord, b: BookRecord, locale?: string): number {
  const collator = naturalCollator(locale);
  const aVolume = usableSequenceNumber(a.volumeNumber);
  const bVolume = usableSequenceNumber(b.volumeNumber);
  const aSort = usableSequenceNumber(a.sortOrder);
  const bSort = usableSequenceNumber(b.sortOrder);
  const aMin = usableSequenceNumber(a.minNumber);
  const bMin = usableSequenceNumber(b.minNumber);

  const aPositiveVolume = aVolume !== null && aVolume > 0 ? aVolume : null;
  const bPositiveVolume = bVolume !== null && bVolume > 0 ? bVolume : null;
  if (aPositiveVolume !== null || bPositiveVolume !== null) {
    const volumeDiff = compareOptionalSequence(aPositiveVolume, bPositiveVolume);
    if (volumeDiff !== 0) return volumeDiff;
  } else if (aVolume !== null || bVolume !== null) {
    const volumeDiff = compareOptionalSequence(aVolume, bVolume);
    if (volumeDiff !== 0) return volumeDiff;
  }

  const sortDiff = compareOptionalSequence(aSort, bSort);
  if (sortDiff !== 0) return sortDiff;

  const minDiff = compareOptionalSequence(aMin, bMin);
  if (minDiff !== 0) return minDiff;

  if (a.chapterId === b.chapterId) {
    const epubIndexDiff = (a.chapterEpubIndex ?? 0) - (b.chapterEpubIndex ?? 0);
    if (epubIndexDiff !== 0) return epubIndexDiff;
    if (a.fileId != null && b.fileId != null && a.fileId !== b.fileId) {
      return a.fileId - b.fileId;
    }
  }

  const titleDiff = compareNaturalTextWithCollator(a.title, b.title, collator);
  if (titleDiff !== 0) return titleDiff;
  return compareNaturalTextWithCollator(a.id, b.id, collator);
}

interface DecoratedSortBook {
  readonly book: BookRecord;
  readonly id: string;
  readonly serverId: string;
  readonly seriesId: number;
  readonly chapterId: number;
  readonly title: string;
  readonly author: string;
  readonly createdAt: string;
  readonly lastReadAt: string;
  readonly hasSeriesName: boolean;
  readonly hasSeriesIdPrefix: boolean;
  readonly seriesGroupLabel: string;
  readonly volume: number | null;
  readonly positiveVolume: number | null;
  readonly sortOrderSeq: number | null;
  readonly minNumber: number | null;
  readonly chapterEpubIndex: number;
  readonly fileId: number | null;
  readonly readingListOrder: number;
  readonly sizeBytes: number;
  readonly rating: number;
}

function sameDecoratedBookSeries(a: DecoratedSortBook, b: DecoratedSortBook): boolean {
  if (a.serverId !== b.serverId || a.seriesId !== b.seriesId) return false;
  if (a.hasSeriesName && b.hasSeriesName) return true;
  return a.hasSeriesIdPrefix && b.hasSeriesIdPrefix;
}

function compareDecoratedBooksInSeries(
  a: DecoratedSortBook,
  b: DecoratedSortBook,
  collator: Intl.Collator,
): number {
  if (a.positiveVolume !== null || b.positiveVolume !== null) {
    const volumeDiff = compareOptionalSequence(a.positiveVolume, b.positiveVolume);
    if (volumeDiff !== 0) return volumeDiff;
  } else if (a.volume !== null || b.volume !== null) {
    const volumeDiff = compareOptionalSequence(a.volume, b.volume);
    if (volumeDiff !== 0) return volumeDiff;
  }

  const sortDiff = compareOptionalSequence(a.sortOrderSeq, b.sortOrderSeq);
  if (sortDiff !== 0) return sortDiff;

  const minDiff = compareOptionalSequence(a.minNumber, b.minNumber);
  if (minDiff !== 0) return minDiff;

  if (a.chapterId === b.chapterId) {
    const epubIndexDiff = a.chapterEpubIndex - b.chapterEpubIndex;
    if (epubIndexDiff !== 0) return epubIndexDiff;
    if (a.fileId !== null && b.fileId !== null && a.fileId !== b.fileId) {
      return a.fileId - b.fileId;
    }
  }

  const titleDiff = compareNaturalTextWithCollator(a.title, b.title, collator);
  if (titleDiff !== 0) return titleDiff;
  return compareNaturalTextWithCollator(a.id, b.id, collator);
}

function compareDecoratedSeriesTieBreak(
  a: DecoratedSortBook,
  b: DecoratedSortBook,
  collator: Intl.Collator,
): number {
  if (sameDecoratedBookSeries(a, b)) return compareDecoratedBooksInSeries(a, b, collator);
  const groupDiff = compareNaturalTextWithCollator(
    a.seriesGroupLabel,
    b.seriesGroupLabel,
    collator,
  );
  if (groupDiff !== 0) return groupDiff;
  return compareDecoratedBooksInSeries(a, b, collator);
}

export function sortLibraryBooks(
  books: readonly BookRecord[],
  sortOrder: LibrarySortOrder,
  locale?: string,
  readingListMembership?: ReadonlyMap<string, number> | null,
  seriesRatings?: ReadonlyMap<number, number> | null,
): BookRecord[] {
  if (books.length <= 1) return [...books];

  const collator = naturalCollator(locale);
  const useReadingListOrder = sortOrder === 'sequence' && Boolean(readingListMembership);
  const useSize = sortOrder === 'size';
  const useRating = sortOrder === 'rating';

  const decorated: DecoratedSortBook[] = books.map((book) => {
    const trimmedSeries = book.series?.trim() ?? '';
    const volume = usableSequenceNumber(book.volumeNumber);
    return {
      book,
      id: book.id,
      serverId: book.serverId,
      seriesId: book.seriesId,
      chapterId: book.chapterId,
      title: book.title,
      author: book.author ?? '',
      createdAt: book.createdAt ?? '',
      lastReadAt: book.lastReadAt ?? '',
      hasSeriesName: trimmedSeries.length > 0,
      hasSeriesIdPrefix: book.id.startsWith(`${book.serverId}:${book.seriesId}:`),
      seriesGroupLabel: trimmedSeries || book.title,
      volume,
      positiveVolume: volume !== null && volume > 0 ? volume : null,
      sortOrderSeq: usableSequenceNumber(book.sortOrder),
      minNumber: usableSequenceNumber(book.minNumber),
      chapterEpubIndex: book.chapterEpubIndex ?? 0,
      fileId: book.fileId ?? null,
      readingListOrder: useReadingListOrder
        ? (readingListMembership!.get(book.id) ?? Number.MAX_SAFE_INTEGER)
        : 0,
      sizeBytes: useSize ? (resolveBookSizeBytes(book) ?? -1) : 0,
      rating: useRating ? (seriesRatings?.get(book.seriesId) ?? -1) : 0,
    };
  });

  decorated.sort((a, b) => {
    if (useReadingListOrder) {
      if (a.readingListOrder !== b.readingListOrder) {
        return a.readingListOrder - b.readingListOrder;
      }
      return compareDecoratedSeriesTieBreak(a, b, collator);
    }

    if (useSize) {
      if (a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
      return compareDecoratedSeriesTieBreak(a, b, collator);
    }

    if (useRating) {
      // Highest rated first; unrated books last, each group in title/series order.
      if (a.rating !== b.rating) return b.rating - a.rating;
      return compareDecoratedSeriesTieBreak(a, b, collator);
    }

    if (sortOrder === 'added') {
      if (a.createdAt !== b.createdAt) return b.createdAt < a.createdAt ? -1 : 1;
      return compareDecoratedSeriesTieBreak(a, b, collator);
    }

    if (sortOrder === 'recent') {
      if (a.lastReadAt !== b.lastReadAt) return b.lastReadAt < a.lastReadAt ? -1 : 1;
      return compareDecoratedSeriesTieBreak(a, b, collator);
    }

    if (sortOrder === 'author') {
      const authorDiff = compareNaturalTextWithCollator(a.author, b.author, collator);
      if (authorDiff !== 0) return authorDiff;
    }

    return compareDecoratedSeriesTieBreak(a, b, collator);
  });

  return decorated.map((entry) => entry.book);
}
