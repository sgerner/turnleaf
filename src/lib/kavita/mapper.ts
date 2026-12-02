import type { BookRecord } from '../database/database';
import { normalizeKavitaUtcTimestamp } from './normalization';
import { EMPTY_DATE } from './validation';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaVolume,
} from './types';

const COVER_KEY_PATTERN = /^s(\d+)-v(\d+)-c(\d+)\.([a-z]+)(?:--([a-z0-9]+))?$/;
const KAVITA_DEFAULT_NUMBER = -100000;
const LOOSE_LEAF_SENTINEL_PATTERN = /(?:^|[\s#])-100000(?:\.0+)?(?=$|\s)/;
const NUMERIC_VOLUME_PATTERN = /^\d+(?:\.\d+)?$/;

export interface ParsedCoverKey {
  seriesId: number;
  volumeId: number;
  chapterId: number;
  chapterAllowed: boolean;
  volumeAllowed: boolean;
  seriesAllowed: boolean;
  rev: string | null;
}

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
  const nestedSortOrderByChapterId = new Map<number, number>();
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
        const nestedSortOrder = validOrderNumber(chapter.sortOrder);
        if (nestedSortOrder !== null && !nestedSortOrderByChapterId.has(chapter.id)) {
          nestedSortOrderByChapterId.set(chapter.id, nestedSortOrder);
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
      const nestedSortOrder =
        validOrderNumber(chapter.sortOrder) === null
          ? nestedSortOrderByChapterId.get(chapter.id)
          : undefined;
      const effectiveChapter: KavitaChapter =
        nestedVolumeTitle !== undefined || nestedSortOrder !== undefined
          ? {
              ...chapter,
              ...(nestedVolumeTitle !== undefined ? { volumeTitle: nestedVolumeTitle } : {}),
              ...(nestedSortOrder !== undefined ? { sortOrder: nestedSortOrder } : {}),
            }
          : chapter;
      const volume =
        parentVolume ?? (allowVolumeLookup ? volumeById.get(chapter.volumeId) : undefined);
      const coverVolume = volumeById.get(chapter.volumeId) ?? parentVolume;
      const multiChapterVolume = volume ? (epubChaptersPerVolume.get(volume.id) ?? 0) > 1 : false;
      candidates.push(
        mapChapterToBook(
          serverId,
          series,
          effectiveChapter,
          file,
          volume,
          multiChapterVolume,
          coverVolume,
        ),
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
  coverVolume: KavitaVolume | undefined = volume,
): MappedBookCandidate {
  const chapterKey = extractChapterKey(chapter);
  const writers = chapter.writers;
  const author =
    writers.length === 0
      ? null
      : writers.length === 1
        ? writers[0]!.name || null
        : writers.map((writer) => writer.name).join(', ') || null;
  const seriesName = series.name?.trim() ? series.name : null;
  const volumeNumber =
    validOrderNumber(volume?.minNumber) ??
    parseNumericVolumeLabel(volume?.name) ??
    parseNumericVolumeLabel(chapter.volumeTitle);
  const chapterSortOrder = validOrderNumber(chapter.sortOrder);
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
    id: `${serverId}:${series.id}:${chapter.id}`,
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
    descriptionHtml: chapter.summary || null,
    coverKey: computeCoverKey(series, chapter, coverVolume),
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
  return {
    book,
    titleName,
    distinctVolumeLabel: multiChapterVolume ? undefined : distinctVolumeLabel,
  };
}

function validOrderNumber(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= KAVITA_DEFAULT_NUMBER) {
    return null;
  }
  return value;
}

function parseNumericVolumeLabel(value: string | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!NUMERIC_VOLUME_PATTERN.test(trimmed)) return null;
  return validOrderNumber(Number(trimmed));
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

export function computeCoverKey(
  series: KavitaSeries,
  chapter: KavitaChapter,
  volume?: KavitaVolume,
): string {
  const chapterAllowed = chapter.id > 0 && chapter.hasCoverImage !== false;
  const volumeAllowed = chapter.volumeId > 0 && volume?.hasCoverImage !== false;
  const seriesAllowed = series.id > 0 && series.hasCoverImage !== false;
  const scopes =
    `${chapterAllowed ? 'c' : ''}${volumeAllowed ? 'v' : ''}${seriesAllowed ? 's' : ''}` || 'none';

  const metadataParts = [
    optionalFlagToken(chapter.hasCoverImage),
    optionalFlagToken(chapter.coverImageLocked),
    coverTextToken(chapter.coverImage),
    coverDateToken(chapter.lastModifiedUtc),
    coverDateToken(chapter.lastFolderScanned),
    optionalFlagToken(volume?.hasCoverImage),
    optionalFlagToken(volume?.coverImageLocked),
    coverTextToken(volume?.coverImage),
    coverDateToken(volume?.lastModifiedUtc),
    coverDateToken(volume?.lastFolderScanned),
    optionalFlagToken(series.hasCoverImage),
    optionalFlagToken(series.coverImageLocked),
    coverTextToken(series.coverImage),
    coverDateToken(series.lastModifiedUtc),
    coverDateToken(series.lastFolderScanned),
  ];
  const base = `s${series.id}-v${chapter.volumeId}-c${chapter.id}.${scopes}`;
  if (!metadataParts.some((part) => part.length > 0)) return base;
  return `${base}--${hashCoverRevision(metadataParts.join('\u001f'))}`;
}

export function parseCoverKey(coverKey: string): ParsedCoverKey | null {
  const match = COVER_KEY_PATTERN.exec(coverKey);
  if (!match) return null;
  const seriesId = Number(match[1]);
  const volumeId = Number(match[2]);
  const chapterId = Number(match[3]);
  if (
    !Number.isSafeInteger(seriesId) ||
    !Number.isSafeInteger(volumeId) ||
    !Number.isSafeInteger(chapterId)
  ) {
    return null;
  }
  const scopes = match[4]!;
  const none = scopes === 'none';
  return {
    seriesId,
    volumeId,
    chapterId,
    chapterAllowed: !none && scopes.includes('c') && chapterId > 0,
    volumeAllowed: !none && scopes.includes('v') && volumeId > 0,
    seriesAllowed: !none && scopes.includes('s') && seriesId > 0,
    rev: match[5] ?? null,
  };
}

export function coverSlotKey(coverKey: string): string {
  const trimmed = coverKey.trim();
  if (!trimmed) return '';
  const parsed = parseCoverKey(trimmed);
  if (parsed) {
    return `s${parsed.seriesId}-v${parsed.volumeId}-c${parsed.chapterId}`;
  }
  const separatorMatch = /^(.*?)(?:--|:|@)(.+)$/.exec(trimmed);
  if (separatorMatch?.[1] && separatorMatch[2]) {
    return separatorMatch[1].trim() || trimmed;
  }
  return trimmed;
}

export function bookCoverKey(
  book: Pick<BookRecord, 'seriesId' | 'volumeId' | 'chapterId' | 'coverKey'>,
): string | null {
  if (book.coverKey) {
    const parsed = parseCoverKey(book.coverKey);
    if (parsed && !parsed.chapterAllowed && !parsed.volumeAllowed && !parsed.seriesAllowed) {
      return null;
    }
    return book.coverKey;
  }
  const chapterAllowed = book.chapterId > 0;
  const volumeAllowed = book.volumeId > 0;
  const seriesAllowed = book.seriesId > 0;
  if (!chapterAllowed && !volumeAllowed && !seriesAllowed) return null;
  const scopes = `${chapterAllowed ? 'c' : ''}${volumeAllowed ? 'v' : ''}${seriesAllowed ? 's' : ''}`;
  return `s${book.seriesId}-v${book.volumeId}-c${book.chapterId}.${scopes}`;
}

function optionalFlagToken(value: boolean | null | undefined): string {
  return typeof value === 'boolean' ? (value ? '1' : '0') : '';
}

function coverTextToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function coverDateToken(value: string | null | undefined): string {
  return !value || value.startsWith(EMPTY_DATE) ? '' : value;
}

function hashCoverRevision(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(36);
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
  return normalizeKavitaUtcTimestamp(chapter.lastReadingProgressUtc);
}

function isEpubFile(file: KavitaFile): boolean {
  return file.format === 3 || file.extension?.toLowerCase() === '.epub';
}
