import type { BookRecord } from '../database/database';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaVolume,
} from './types';

const EMPTY_DATE = '0001-01-01T00:00:00';
const KAVITA_DEFAULT_NUMBER = -100000;
const DEFAULT_PLACEHOLDER_PATTERN =
  /^(?:(?:book|vol(?:ume)?\.?|chapter|ch\.?)\s*)?-100000(?:\.0+)?$/i;
const BARE_NUMERIC_LABEL_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;

function cleanLabel(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || DEFAULT_PLACEHOLDER_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function validOrderNumber(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= KAVITA_DEFAULT_NUMBER) return null;
  return value;
}

function parseNumericVolumeLabel(value: string | null | undefined): number | null {
  const cleaned = cleanLabel(value);
  if (!cleaned || !BARE_NUMERIC_LABEL_PATTERN.test(cleaned)) return null;
  return validOrderNumber(Number(cleaned));
}

function formatVolumeNumberTitle(volumeLabel: string | number, seriesName: string | null): string {
  const formattedNumber = String(volumeLabel).trim();
  return seriesName ? `${seriesName}, Vol ${formattedNumber}` : `Volume ${formattedNumber}`;
}

function resolveVolumeLabelTitle(
  label: string | null | undefined,
  seriesName: string | null,
): string | null {
  const cleaned = cleanLabel(label);
  if (!cleaned) return null;
  if (BARE_NUMERIC_LABEL_PATTERN.test(cleaned)) {
    return formatVolumeNumberTitle(cleaned, seriesName);
  }
  return cleaned;
}

function resolveBookTitle(
  chapter: KavitaChapter,
  volume: KavitaVolume | undefined,
  seriesName: string | null,
  volumeNumber: number | null,
): string {
  const explicitChapterTitle = cleanLabel(chapter.titleName);
  if (explicitChapterTitle) return explicitChapterTitle;

  const chapterVolumeTitle = resolveVolumeLabelTitle(chapter.volumeTitle, seriesName);
  if (chapterVolumeTitle) return chapterVolumeTitle;

  const chapterTitle = cleanLabel(chapter.title);
  if (chapterTitle) return chapterTitle;

  const volumeNameTitle = resolveVolumeLabelTitle(volume?.name, seriesName);
  if (volumeNameTitle) return volumeNameTitle;

  if (volumeNumber !== null) {
    return formatVolumeNumberTitle(volumeNumber, seriesName);
  }

  return seriesName ?? `Book ${chapter.id}`;
}

function mergeChapterMetadata(primary: KavitaChapter, secondary: KavitaChapter): KavitaChapter {
  const volumeTitle = cleanLabel(primary.volumeTitle) ? primary.volumeTitle : secondary.volumeTitle;
  const sortOrder =
    validOrderNumber(primary.sortOrder) !== null
      ? primary.sortOrder
      : (secondary.sortOrder ?? primary.sortOrder);
  const titleName = cleanLabel(primary.titleName) ? primary.titleName : secondary.titleName;
  const title = cleanLabel(primary.title) ? primary.title : secondary.title;
  return {
    ...primary,
    title,
    titleName,
    ...(volumeTitle !== undefined ? { volumeTitle } : {}),
    ...(sortOrder !== undefined ? { sortOrder } : {}),
  };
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
  const volumesById = new Map<number, KavitaVolume>();
  const volumeChapterById = new Map<number, { chapter: KavitaChapter; volume: KavitaVolume }>();

  if (detail.volumes) {
    for (const volume of detail.volumes) {
      volumesById.set(volume.id, volume);
      for (const chapter of volume.chapters) {
        if (!volumeChapterById.has(chapter.id)) {
          volumeChapterById.set(chapter.id, { chapter, volume });
        }
      }
    }
  }

  const appendChapters = (chapters: KavitaChapter[], explicitVolume?: KavitaVolume): void => {
    for (const rawChapter of chapters) {
      if (seen.has(rawChapter.id)) continue;
      if (
        rawChapter.format !== undefined &&
        rawChapter.format !== null &&
        rawChapter.format !== 3
      ) {
        continue;
      }
      const file = rawChapter.files.find(isEpubFile);
      if (!file) continue;
      const volumeMatch = volumeChapterById.get(rawChapter.id);
      const chapter = volumeMatch
        ? mergeChapterMetadata(rawChapter, volumeMatch.chapter)
        : rawChapter;
      const volume = explicitVolume ?? volumesById.get(chapter.volumeId) ?? volumeMatch?.volume;
      seen.add(chapter.id);
      books.push(mapChapterToBook(serverId, series, chapter, file, volume));
    }
  };
  appendChapters(detail.chapters);
  appendChapters(detail.specials);
  appendChapters(detail.storylineChapters);
  if (detail.volumes) {
    for (const volume of detail.volumes) {
      appendChapters(volume.chapters, volume);
    }
  }
  const seriesName = cleanLabel(series.name);
  if (books.length > 1 && seriesName) {
    for (const book of books) book.series = seriesName;
  }
  return books;
}

function mapChapterToBook(
  serverId: string,
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
  volume?: KavitaVolume,
): BookRecord {
  const writers = chapter.writers;
  const author =
    writers.length === 0
      ? null
      : writers.length === 1
        ? writers[0]!.name || null
        : writers.map((writer) => writer.name).join(', ') || null;
  const id = `${serverId}:${series.id}:${chapter.id}`;
  const seriesName = cleanLabel(series.name);
  const volumeNumber = validOrderNumber(volume?.minNumber) ?? parseNumericVolumeLabel(volume?.name);
  const chapterSortOrder = validOrderNumber(chapter.sortOrder);
  const title = resolveBookTitle(chapter, volume, seriesName, volumeNumber);
  const bookSeries =
    title &&
    seriesName &&
    title !== seriesName &&
    (cleanLabel(chapter.titleName) !== null ||
      volumeNumber !== null ||
      cleanLabel(chapter.volumeTitle) !== null ||
      cleanLabel(volume?.name) !== null)
      ? seriesName
      : null;
  const descriptionHtml = chapter.summary || null;
  const pages = chapter.pages || series.pages;
  const pagesRead = chapter.pagesRead ?? 0;
  const readAt = lastReadAt(chapter);
  if (chapter.pagesRead !== undefined && chapter.lastReadingProgressUtc) {
    return {
      id,
      serverId,
      libraryId: series.libraryId,
      seriesId: series.id,
      volumeId: chapter.volumeId,
      chapterId: chapter.id,
      volumeNumber,
      chapterSortOrder,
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
    };
  }
  return {
    id,
    serverId,
    libraryId: series.libraryId,
    seriesId: series.id,
    volumeId: chapter.volumeId,
    chapterId: chapter.id,
    volumeNumber,
    chapterSortOrder,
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
}

function lastReadAt(chapter: KavitaChapter): string | null {
  const value = chapter.lastReadingProgressUtc;
  return !value || value.startsWith(EMPTY_DATE) ? null : value;
}

function isEpubFile(file: KavitaFile): boolean {
  return file.format === 3 || file.extension?.toLowerCase() === '.epub';
}
