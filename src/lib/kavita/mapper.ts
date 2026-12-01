import type { BookRecord } from '../database/database';
import { usableSequenceNumber } from '../library/series-metadata';
import { sanitizeEpubFileName } from './normalization';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaVolume,
} from './types';
import { EMPTY_DATE } from './validation';

const LOOSE_LEAF_SENTINEL_PATTERN = /(?:^|[\s#])-100000(?=$|\s)/;
const NUMERIC_VOLUME_PATTERN = /^\d+(?:\.\d+)?$/;

interface MappedBookCandidate {
  book: BookRecord;
  titleName: string | undefined;
  distinctVolumeLabel: string | undefined;
}

export function mapSeriesToBooks(
  serverId: string,
  series: KavitaSeries,
  detail: KavitaSeriesDetail,
): BookRecord[] {
  // Keep flat arrays first so their representation wins if Kavita exposes the
  // same chapter both flat and nested. IDs include the chapter ID, so existing
  // local records remain matched regardless of this ordering.
  const volumeById = new Map<number, KavitaVolume>();
  const epubChaptersPerVolume = new Map<number, number>();
  const nestedVolumeTitleByChapterId = new Map<number, string>();
  if (detail.volumes) {
    for (const volume of detail.volumes) {
      volumeById.set(volume.id, volume);
      let epubCount = 0;
      for (const chapter of volume.chapters) {
        if (chapter.format !== undefined && chapter.format !== null && chapter.format !== 3) {
          continue;
        }
        if (!chapter.files.some(isEpubFile)) continue;
        epubCount += 1;
        const nestedTitle = chapter.volumeTitle;
        if (
          nestedTitle !== undefined &&
          nestedTitle !== null &&
          formatVolumeLabel(nestedTitle) !== undefined &&
          !nestedVolumeTitleByChapterId.has(chapter.id)
        ) {
          nestedVolumeTitleByChapterId.set(chapter.id, nestedTitle);
        }
      }
      epubChaptersPerVolume.set(volume.id, epubCount);
    }
  }

  const seen = new Set<number>();
  const candidates: MappedBookCandidate[] = [];
  const appendChapters = (
    chapters: KavitaChapter[],
    parentVolume?: KavitaVolume,
    allowVolumeLookup = true,
    inSpecials = false,
  ): void => {
    for (const chapter of chapters) {
      if (seen.has(chapter.id)) continue;
      if (chapter.format !== undefined && chapter.format !== null && chapter.format !== 3) continue;
      const epubFiles = chapter.files.filter(isEpubFile);
      if (epubFiles.length === 0) continue;
      seen.add(chapter.id);
      const nestedVolumeTitle =
        formatVolumeLabel(chapter.volumeTitle) === undefined
          ? nestedVolumeTitleByChapterId.get(chapter.id)
          : undefined;
      const effectiveChapter =
        nestedVolumeTitle !== undefined ? { ...chapter, volumeTitle: nestedVolumeTitle } : chapter;
      const volume =
        parentVolume ?? (allowVolumeLookup ? volumeById.get(chapter.volumeId) : undefined);
      const multiChapterVolume = volume ? (epubChaptersPerVolume.get(volume.id) ?? 0) > 1 : false;
      const isSpecial = inSpecials || effectiveChapter.isSpecial === true;
      const hasMultipleEpubs = epubFiles.length > 1;
      const multiFileChapter = Boolean(chapter.hasMultipleFiles) || chapter.files.length > 1;
      const sortedEpubIds = epubFiles.map((file) => file.id).sort((left, right) => left - right);
      const primaryFileId = sortedEpubIds[0]!;
      const epubRankByFileId = new Map<number, number>(
        sortedEpubIds.map((fileId, rank) => [fileId, rank]),
      );
      for (const file of epubFiles) {
        const epubIndex = epubRankByFileId.get(file.id) ?? 0;
        const isPrimary = !hasMultipleEpubs || file.id === primaryFileId;
        candidates.push(
          mapFileToBook(
            serverId,
            series,
            effectiveChapter,
            file,
            epubIndex,
            multiFileChapter,
            hasMultipleEpubs,
            isPrimary,
            volume,
            multiChapterVolume,
            isSpecial,
          ),
        );
      }
    }
  };
  appendChapters(detail.chapters);
  appendChapters(detail.specials, undefined, false, true);
  appendChapters(detail.storylineChapters);
  if (detail.volumes) {
    for (const volume of detail.volumes) {
      appendChapters(volume.chapters, volume, false);
    }
  }

  const seriesName = series.name?.trim() ? series.name : null;
  if (candidates.length > 1 && seriesName) {
    for (const candidate of candidates) {
      candidate.book.series = seriesName;
      if (
        seen.size > 1 &&
        candidate.titleName &&
        sameTitle(candidate.titleName, seriesName) &&
        candidate.distinctVolumeLabel
      ) {
        candidate.book.title = candidate.distinctVolumeLabel;
      }
    }
  }
  const books = candidates.map((candidate) => candidate.book);
  disambiguateDuplicateTitles(books);
  return books;
}

function mapFileToBook(
  serverId: string,
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
  epubIndex: number,
  multiFileChapter: boolean,
  hasMultipleEpubs: boolean,
  isPrimary: boolean,
  volume?: KavitaVolume,
  multiChapterVolume = false,
  isSpecial = false,
): MappedBookCandidate {
  const chapterKey = extractChapterKey(chapter);
  const writers = chapter.writers;
  const author =
    writers.length === 0
      ? null
      : writers.length === 1
        ? writers[0]!.name || null
        : writers.map((writer) => writer.name).join(', ') || null;
  const pages = resolveFilePages(series, chapter, file, multiFileChapter);
  const rawPagesRead = chapter.pagesRead ?? 0;
  const pagesRead = isPrimary ? (pages > 0 ? Math.min(pages, rawPagesRead) : rawPagesRead) : 0;
  const fileName = sanitizeEpubFileName(file.fileName);
  const rawVolumeNumber =
    usableSequenceNumber(volume?.minNumber) ??
    usableSequenceNumber(volume?.number) ??
    usableSequenceNumber(chapter.volumeNumber);
  const volumeNumber = isSpecial ? null : rawVolumeNumber;
  const sortOrder = isSpecial ? null : usableSequenceNumber(chapter.sortOrder);
  const minNumber = isSpecial ? null : usableSequenceNumber(chapter.minNumber);
  const seriesName = series.name?.trim() ? series.name : null;
  const titleName = cleanTitleName(chapter.titleName);
  const distinctVolumeLabel = resolveVolumeLabel(chapter, volume, seriesName);
  const anyVolumeLabel = resolveVolumeLabel(chapter, volume);
  const chapterTitle = cleanChapterTitle(chapter.title);
  const untitledFallback = multiChapterVolume
    ? chapterTitle || distinctVolumeLabel || anyVolumeLabel
    : distinctVolumeLabel || chapterTitle || anyVolumeLabel;
  const title = titleName || untitledFallback || seriesName || `Book ${chapter.id}`;
  const bookSeries = seriesName && !sameTitle(title, seriesName) ? seriesName : null;
  const book: BookRecord = {
    id: hasMultipleEpubs
      ? `${serverId}:${series.id}:${chapter.id}:${file.id}`
      : `${serverId}:${series.id}:${chapter.id}`,
    serverId,
    libraryId: series.libraryId,
    seriesId: series.id,
    volumeId: chapter.volumeId,
    chapterId: chapter.id,
    fileId: file.id,
    fileName,
    title,
    author,
    series: bookSeries,
    descriptionHtml: chapter.summary || null,
    format: 'epub',
    pages,
    pagesRead,
    createdAt: series.created,
    lastReadAt: isPrimary ? lastReadAt(chapter) : null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: file.bytes,
    remoteFileSize: file.bytes,
    chapterEpubIndex: epubIndex,
    multiFileChapter,
    syncProgress: isPrimary,
    sortOrder,
    minNumber,
    volumeNumber,
    remoteAvailable: true,
  };
  if (chapterKey) book.chapterKey = chapterKey;
  if (!isPrimary) {
    book.remoteProgressKnown = false;
    book.remoteReadDateKnown = false;
  } else {
    if (chapter.pagesRead === undefined) book.remoteProgressKnown = false;
    if (!chapter.lastReadingProgressUtc) book.remoteReadDateKnown = false;
  }
  return {
    book,
    titleName,
    distinctVolumeLabel: multiChapterVolume ? undefined : distinctVolumeLabel,
  };
}

function resolveFilePages(
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
  multiFileChapter: boolean,
): number {
  if (file.pages !== undefined && file.pages > 0) return file.pages;
  if (multiFileChapter) return file.pages ?? 0;
  return chapter.pages || series.pages;
}

function fileDisplayStem(fileName: string | null | undefined): string {
  const sanitized = sanitizeEpubFileName(fileName);
  if (!sanitized) return '';
  return sanitized.replace(/\.epub$/i, '').trim();
}

function disambiguateDuplicateTitles(books: BookRecord[]): void {
  if (books.length < 2) return;
  const groups = new Map<string, BookRecord[]>();
  for (const book of books) {
    const group = groups.get(book.title);
    if (group) group.push(book);
    else groups.set(book.title, [book]);
  }
  for (const [baseTitle, group] of groups) {
    if (group.length < 2) continue;
    const fallbackOrder = [...group].sort((left, right) => {
      if (left.fileId != null && right.fileId != null && left.fileId !== right.fileId) {
        return left.fileId - right.fileId;
      }
      return (left.chapterEpubIndex ?? 0) - (right.chapterEpubIndex ?? 0);
    });
    const fallbackRank = new Map<BookRecord, number>(
      fallbackOrder.map((book, rank) => [book, rank + 1]),
    );
    const labels = group.map(
      (book) => fileDisplayStem(book.fileName) || `File ${fallbackRank.get(book) ?? 1}`,
    );
    const labelCounts = new Map<string, number>();
    for (const label of labels) {
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    group.forEach((book, index) => {
      const label = labels[index]!;
      const uniqueLabel =
        (labelCounts.get(label) ?? 0) > 1 ? `${label} #${book.fileId ?? index + 1}` : label;
      book.title = `${baseTitle} (${uniqueLabel})`;
    });
  }
}

function sameTitle(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isKavitaPlaceholder(trimmed: string): boolean {
  return /^book$/i.test(trimmed) || LOOSE_LEAF_SENTINEL_PATTERN.test(trimmed);
}

function cleanTitleName(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || LOOSE_LEAF_SENTINEL_PATTERN.test(trimmed)) return undefined;
  return value;
}

function cleanChapterTitle(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || isKavitaPlaceholder(trimmed)) return undefined;
  return trimmed;
}

function formatVolumeLabel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || isKavitaPlaceholder(trimmed)) return undefined;
  if (NUMERIC_VOLUME_PATTERN.test(trimmed)) return `Volume ${trimmed}`;
  return trimmed;
}

function formatVolumeNumber(value: number | null | undefined): string | undefined {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return `Volume ${value}`;
}

function resolveVolumeLabel(
  chapter: KavitaChapter,
  volume?: KavitaVolume,
  excludeTitle?: string | null,
): string | undefined {
  const candidates = [
    formatVolumeLabel(chapter.volumeTitle),
    formatVolumeLabel(volume?.name),
    formatVolumeNumber(volume?.minNumber),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (excludeTitle && sameTitle(candidate, excludeTitle)) continue;
    return candidate;
  }
  return undefined;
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
