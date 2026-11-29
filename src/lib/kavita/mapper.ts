import type { BookRecord } from '../database/database';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaVolume,
} from './types';

const EMPTY_DATE = '0001-01-01T00:00:00';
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
  ): void => {
    for (const chapter of chapters) {
      if (seen.has(chapter.id)) continue;
      if (chapter.format !== undefined && chapter.format !== null && chapter.format !== 3) continue;
      const file = chapter.files.find(isEpubFile);
      if (!file) continue;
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
      candidates.push(
        mapChapterToBook(serverId, series, effectiveChapter, file, volume, multiChapterVolume),
      );
    }
  };
  appendChapters(detail.chapters);
  appendChapters(detail.specials, undefined, false);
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
        candidate.titleName &&
        sameTitle(candidate.titleName, seriesName) &&
        candidate.distinctVolumeLabel
      ) {
        candidate.book.title = candidate.distinctVolumeLabel;
      }
    }
  }
  return candidates.map((candidate) => candidate.book);
}

function mapChapterToBook(
  serverId: string,
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
  volume?: KavitaVolume,
  multiChapterVolume = false,
): MappedBookCandidate {
  const writers = chapter.writers;
  const author =
    writers.length === 0
      ? null
      : writers.length === 1
        ? writers[0]!.name || null
        : writers.map((writer) => writer.name).join(', ') || null;
  const id = `${serverId}:${series.id}:${chapter.id}`;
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
  const descriptionHtml = chapter.summary || null;
  const pages = chapter.pages || series.pages;
  const pagesRead = chapter.pagesRead ?? 0;
  const readAt = lastReadAt(chapter);
  const book: BookRecord =
    chapter.pagesRead !== undefined && chapter.lastReadingProgressUtc
      ? {
          id,
          serverId,
          libraryId: series.libraryId,
          seriesId: series.id,
          volumeId: chapter.volumeId,
          chapterId: chapter.id,
          title,
          author,
          series: bookSeries,
          descriptionHtml,
          format: 'epub',
          pages,
          pagesRead,
          createdAt: series.created,
          lastReadAt: readAt,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: file.bytes,
          remoteAvailable: true,
        }
      : {
          id,
          serverId,
          libraryId: series.libraryId,
          seriesId: series.id,
          volumeId: chapter.volumeId,
          chapterId: chapter.id,
          title,
          author,
          series: bookSeries,
          descriptionHtml,
          format: 'epub',
          pages,
          pagesRead,
          ...(chapter.pagesRead === undefined ? { remoteProgressKnown: false } : {}),
          ...(!chapter.lastReadingProgressUtc ? { remoteReadDateKnown: false } : {}),
          createdAt: series.created,
          lastReadAt: readAt,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: file.bytes,
          remoteAvailable: true,
        };
  return {
    book,
    titleName,
    distinctVolumeLabel: multiChapterVolume ? undefined : distinctVolumeLabel,
  };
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

function formatVolumeLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || isKavitaPlaceholder(trimmed)) return undefined;
  if (NUMERIC_VOLUME_PATTERN.test(trimmed)) return `Volume ${trimmed}`;
  return trimmed;
}

function formatVolumeNumber(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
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

function lastReadAt(chapter: KavitaChapter): string | null {
  const value = chapter.lastReadingProgressUtc;
  return !value || value.startsWith(EMPTY_DATE) ? null : value;
}

function isEpubFile(file: KavitaFile): boolean {
  return file.format === 3 || file.extension?.toLowerCase() === '.epub';
}
