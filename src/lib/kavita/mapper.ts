import type { BookRecord } from '../database/database';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaVolume,
} from './types';

const EMPTY_DATE = '0001-01-01T00:00:00';
const COVER_KEY_PATTERN = /^s(\d+)-v(\d+)-c(\d+)\.([a-z]+)(?:--([a-z0-9]+))?$/;

export interface ParsedCoverKey {
  seriesId: number;
  volumeId: number;
  chapterId: number;
  chapterAllowed: boolean;
  volumeAllowed: boolean;
  seriesAllowed: boolean;
  rev: string | null;
}

export function mapSeriesToBooks(
  serverId: string,
  series: KavitaSeries,
  detail: KavitaSeriesDetail,
): BookRecord[] {
  // Keep flat arrays first so their representation wins if Kavita exposes the
  // same chapter both flat and nested. IDs include the chapter ID, so existing
  // local records remain matched regardless of this ordering.
  const volumesById = new Map<number, KavitaVolume>();
  if (detail.volumes) {
    for (const volume of detail.volumes) {
      volumesById.set(volume.id, volume);
    }
  }
  const seen = new Set<number>();
  const books: BookRecord[] = [];
  const appendChapters = (chapters: KavitaChapter[]): void => {
    for (const chapter of chapters) {
      if (seen.has(chapter.id)) continue;
      if (chapter.format !== undefined && chapter.format !== null && chapter.format !== 3) continue;
      const file = chapter.files.find(isEpubFile);
      if (!file) continue;
      seen.add(chapter.id);
      books.push(
        mapChapterToBook(serverId, series, chapter, file, volumesById.get(chapter.volumeId)),
      );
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
  const title = chapter.titleName || chapter.title || series.name || `Book ${chapter.id}`;
  const bookSeries =
    chapter.titleName && series.name && chapter.titleName !== series.name ? series.name : null;
  const descriptionHtml = chapter.summary || null;
  const coverKey = computeCoverKey(series, chapter, volume);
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
      title,
      author,
      series: bookSeries,
      descriptionHtml,
      coverKey,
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
    title,
    author,
    series: bookSeries,
    descriptionHtml,
    coverKey,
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

function lastReadAt(chapter: KavitaChapter): string | null {
  const value = chapter.lastReadingProgressUtc;
  return !value || value.startsWith(EMPTY_DATE) ? null : value;
}

function isEpubFile(file: KavitaFile): boolean {
  return file.format === 3 || file.extension?.toLowerCase() === '.epub';
}
