import type { BookRecord, SeriesFingerprint, SeriesSyncState } from '../database/database';
import type { KavitaChapter, KavitaFile, KavitaSeries, KavitaSeriesDetail } from './types';
import { EMPTY_DATE } from './validation';

export function toSeriesFingerprint(series: KavitaSeries): SeriesFingerprint {
  return {
    seriesId: series.id,
    libraryId: series.libraryId,
    name: series.name ?? null,
    format: series.format,
    pages: series.pages,
    pagesRead: series.pagesRead ?? null,
    created: series.created,
    latestReadDate: series.latestReadDate,
    lastChapterAddedUtc: series.lastChapterAddedUtc ?? '',
  };
}

export function matchesSeriesFingerprint(a: SeriesFingerprint, b: SeriesFingerprint): boolean {
  return (
    a.seriesId === b.seriesId &&
    a.libraryId === b.libraryId &&
    a.name === b.name &&
    a.format === b.format &&
    a.pages === b.pages &&
    a.pagesRead === b.pagesRead &&
    a.created === b.created &&
    a.latestReadDate === b.latestReadDate &&
    a.lastChapterAddedUtc === b.lastChapterAddedUtc
  );
}

export interface CatalogDeltaPartition {
  unchangedSeriesIds: ReadonlySet<number>;
  seriesToFetch: KavitaSeries[];
  allLocalSeriesUnchanged: boolean;
}

export function partitionSeriesDelta(
  remoteSeries: readonly KavitaSeries[],
  syncState: SeriesSyncState,
): CatalogDeltaPartition {
  const unchangedSeriesIds = new Set<number>();
  const seriesToFetch: KavitaSeries[] = [];
  for (const item of remoteSeries) {
    const incomingFingerprint = toSeriesFingerprint(item);
    const savedFingerprint = syncState.fingerprints.get(item.id);
    if (
      savedFingerprint &&
      syncState.seriesIdsWithBooks.has(item.id) &&
      matchesSeriesFingerprint(savedFingerprint, incomingFingerprint)
    ) {
      unchangedSeriesIds.add(item.id);
    } else {
      seriesToFetch.push(item);
    }
  }
  const allLocalSeriesUnchanged =
    seriesToFetch.length === 0 &&
    unchangedSeriesIds.size === syncState.seriesIdsWithBooks.size &&
    [...syncState.seriesIdsWithBooks].every((id) => unchangedSeriesIds.has(id)) &&
    unchangedSeriesIds.size === syncState.fingerprints.size &&
    [...syncState.fingerprints.keys()].every((id) => unchangedSeriesIds.has(id));
  return {
    unchangedSeriesIds,
    seriesToFetch,
    allLocalSeriesUnchanged,
  };
}

export interface CatalogSweepTracker {
  readonly fetchedBookIds: Set<string>;
  readonly keptFingerprintSeriesIds: Set<number>;
  readonly missingSeriesIds: Set<number>;
  readonly failedSeriesIds: Set<number>;
  activeFingerprintSeriesIds(unchangedSeriesIds: ReadonlySet<number>): ReadonlySet<number>;
}

export function createCatalogSweepTracker(): CatalogSweepTracker {
  const fetchedBookIds = new Set<string>();
  const keptFingerprintSeriesIds = new Set<number>();
  const missingSeriesIds = new Set<number>();
  const failedSeriesIds = new Set<number>();
  return {
    fetchedBookIds,
    keptFingerprintSeriesIds,
    missingSeriesIds,
    failedSeriesIds,
    activeFingerprintSeriesIds(unchangedSeriesIds: ReadonlySet<number>): ReadonlySet<number> {
      return new Set<number>([...unchangedSeriesIds, ...keptFingerprintSeriesIds]);
    },
  };
}

export function mergeBooksBatch(
  current: readonly BookRecord[],
  incoming: readonly BookRecord[],
): BookRecord[] {
  if (incoming.length === 0) return [...current];
  const merged = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
}

export function mapSeriesToBooks(
  serverId: string,
  series: KavitaSeries,
  detail: KavitaSeriesDetail,
): BookRecord[] {
  // Keep flat arrays first so their representation wins if Kavita exposes the
  // same chapter both flat and nested. IDs include the chapter ID, so existing
  // local records remain matched regardless of this ordering.
  const seen = new Set<number>();
  const books: BookRecord[] = [];
  const appendChapters = (chapters: KavitaChapter[]): void => {
    for (const chapter of chapters) {
      if (seen.has(chapter.id)) continue;
      if (chapter.format !== undefined && chapter.format !== null && chapter.format !== 3) continue;
      const file = chapter.files.find(isEpubFile);
      if (!file) continue;
      seen.add(chapter.id);
      books.push(mapChapterToBook(serverId, series, chapter, file));
    }
  };
  appendChapters(detail.chapters);
  appendChapters(detail.specials);
  appendChapters(detail.storylineChapters);
  if (detail.volumes) {
    for (const volume of detail.volumes) {
      appendChapters(volume.chapters);
    }
  }
  if (books.length > 1 && series.name) {
    for (const book of books) book.series = series.name;
  }
  return books;
}

function mapChapterToBook(
  serverId: string,
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
): BookRecord {
  const chapterKey = extractChapterKey(chapter);
  const writers = chapter.writers;
  const author =
    writers.length === 0
      ? null
      : writers.length === 1
        ? writers[0]!.name || null
        : writers.map((writer) => writer.name).join(', ') || null;
  const book: BookRecord = {
    id: `${serverId}:${series.id}:${chapter.id}`,
    serverId,
    libraryId: series.libraryId,
    seriesId: series.id,
    volumeId: chapter.volumeId,
    chapterId: chapter.id,
    title: chapter.titleName || chapter.title || series.name || `Book ${chapter.id}`,
    author,
    series:
      chapter.titleName && series.name && chapter.titleName !== series.name ? series.name : null,
    descriptionHtml: chapter.summary || null,
    format: 'epub',
    pages: chapter.pages || series.pages,
    pagesRead: chapter.pagesRead ?? 0,
    createdAt: series.created,
    lastReadAt: lastReadAt(chapter),
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: file.bytes,
    remoteFileSize: file.bytes,
    remoteAvailable: true,
  };
  if (chapterKey) book.chapterKey = chapterKey;
  if (chapter.pagesRead === undefined) book.remoteProgressKnown = false;
  if (!chapter.lastReadingProgressUtc) book.remoteReadDateKnown = false;
  return book;
}

function extractChapterKey(chapter: KavitaChapter): string | null {
  const isbn = chapter.isbn?.replace(/[\s-]+/g, '').toLowerCase();
  if (isbn) return `isbn:${isbn}`;
  const number = chapter.number?.trim();
  if (number && number !== '-100000') return `number:${number.toLowerCase()}`;
  const range = chapter.range?.trim();
  if (range && range !== '-100000' && !/\.epub$/i.test(range)) {
    return `range:${range.toLowerCase()}`;
  }
  if (
    typeof chapter.sortOrder === 'number' &&
    Number.isFinite(chapter.sortOrder) &&
    chapter.sortOrder >= 0
  ) {
    return `sort:${chapter.sortOrder}`;
  }
  return null;
}

function lastReadAt(chapter: KavitaChapter): string | null {
  const value = chapter.lastReadingProgressUtc;
  return !value || value.startsWith(EMPTY_DATE) ? null : value;
}

function isEpubFile(file: KavitaFile): boolean {
  return file.format === 3 || file.extension?.toLowerCase() === '.epub';
}
