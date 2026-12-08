import type { BookRecord } from '../database/database';
import { usableSequenceNumber } from '../kavita/normalization';
import { resolveBookSizeBytes } from './book-size';

export type LibrarySortOrder = 'title' | 'author' | 'recent' | 'added' | 'size' | 'sequence';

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

function compareNaturalText(a: string, b: string, locale?: string): number {
  const primary = naturalCollator(locale).compare(a, b);
  if (primary !== 0) return primary;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareOptionalSequence(a: number | null, b: number | null): number {
  if (a !== null && b !== null) return a - b;
  if (a !== null) return -1;
  if (b !== null) return 1;
  return 0;
}

function sameBookSeries(
  a: Pick<BookRecord, 'id' | 'serverId' | 'seriesId' | 'series'>,
  b: Pick<BookRecord, 'id' | 'serverId' | 'seriesId' | 'series'>,
): boolean {
  if (a.serverId !== b.serverId || a.seriesId !== b.seriesId) return false;
  if (a.series?.trim() && b.series?.trim()) return true;
  const expectedPrefix = `${a.serverId}:${a.seriesId}:`;
  return a.id.startsWith(expectedPrefix) && b.id.startsWith(expectedPrefix);
}

export function compareBooksInSeries(a: BookRecord, b: BookRecord, locale?: string): number {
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

  const titleDiff = compareNaturalText(a.title, b.title, locale);
  if (titleDiff !== 0) return titleDiff;
  return compareNaturalText(a.id, b.id, locale);
}

function seriesGroupLabel(book: Pick<BookRecord, 'series' | 'title'>): string {
  return book.series?.trim() || book.title;
}

export function sortLibraryBooks(
  books: readonly BookRecord[],
  sortOrder: LibrarySortOrder,
  locale?: string,
  readingListMembership?: ReadonlyMap<string, number> | null,
): BookRecord[] {
  return [...books].sort((a, b) => {
    if (sortOrder === 'sequence' && readingListMembership) {
      const orderA = readingListMembership.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const orderB = readingListMembership.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      if (sameBookSeries(a, b)) return compareBooksInSeries(a, b, locale);
      return (
        compareNaturalText(seriesGroupLabel(a), seriesGroupLabel(b), locale) ||
        compareBooksInSeries(a, b, locale)
      );
    }

    if (sortOrder === 'size') {
      const sizeA = resolveBookSizeBytes(a) ?? -1;
      const sizeB = resolveBookSizeBytes(b) ?? -1;
      if (sizeA !== sizeB) return sizeB - sizeA;
      if (sameBookSeries(a, b)) return compareBooksInSeries(a, b, locale);
      return (
        compareNaturalText(seriesGroupLabel(a), seriesGroupLabel(b), locale) ||
        compareBooksInSeries(a, b, locale)
      );
    }

    if (sortOrder === 'added') {
      const addedDiff = (b.createdAt ?? '').localeCompare(a.createdAt ?? '', locale);
      if (addedDiff !== 0) return addedDiff;
      if (sameBookSeries(a, b)) return compareBooksInSeries(a, b, locale);
      return (
        compareNaturalText(seriesGroupLabel(a), seriesGroupLabel(b), locale) ||
        compareBooksInSeries(a, b, locale)
      );
    }

    if (sortOrder === 'recent') {
      const readDiff = (b.lastReadAt ?? '').localeCompare(a.lastReadAt ?? '', locale);
      if (readDiff !== 0) return readDiff;
      if (sameBookSeries(a, b)) return compareBooksInSeries(a, b, locale);
      return (
        compareNaturalText(seriesGroupLabel(a), seriesGroupLabel(b), locale) ||
        compareBooksInSeries(a, b, locale)
      );
    }

    if (sortOrder === 'author') {
      const authorDiff = compareNaturalText(a.author ?? '', b.author ?? '', locale);
      if (authorDiff !== 0) return authorDiff;
    }

    if (sameBookSeries(a, b)) return compareBooksInSeries(a, b, locale);

    const groupDiff = compareNaturalText(seriesGroupLabel(a), seriesGroupLabel(b), locale);
    if (groupDiff !== 0) return groupDiff;
    return compareBooksInSeries(a, b, locale);
  });
}
