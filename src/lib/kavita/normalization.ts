import { recordDiagnostic } from '../diagnostics/log';
import type {
  KavitaChapter,
  KavitaCollection,
  KavitaFile,
  KavitaLibrary,
  KavitaPerson,
  KavitaReadingList,
  KavitaReadingListItem,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaSeriesMetadata,
  KavitaUserReview,
  KavitaVolume,
} from './types';

import { EMPTY_DATE, isInteger, isRecord, normalizeKavitaUtcTimestamp } from './validation';

export { normalizeKavitaUtcTimestamp };

type Row = Record<string, unknown>;
type CollectionPath =
  '$' | '$.chapters' | '$.specials' | '$.storylineChapters' | '$.volumes' | number;

const SERIES_ENDPOINT = '/api/Series/v2';
const DETAIL_ENDPOINT = '/api/Series/series-detail';
const METADATA_ENDPOINT = '/api/Series/metadata';
const READING_LISTS_ENDPOINT = '/api/ReadingList/lists';
const READING_LIST_ITEMS_ENDPOINT = '/api/ReadingList/items';
const COLLECTIONS_ENDPOINT = '/api/Collection';
const EMPTY_DATE_UTC = `${EMPTY_DATE}Z`;
// Kavita MangaFormat: Image=0, Archive=1, Unknown=2, Epub=3, Pdf=4.
const NON_EPUB_FORMATS = new Set([0, 1, 2, 4]);
const EPUB_EXTENSION = /^\.?epub$/i;

function actualType(value: unknown): string {
  return value === undefined
    ? 'missing'
    : value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : typeof value;
}

export class KavitaPayloadError extends Error {
  readonly actualType: string;
  constructor(
    readonly path: string,
    readonly expected: string,
    value: unknown,
  ) {
    const type = actualType(value);
    super(`${path}: expected ${expected}, received ${type}.`);
    this.actualType = type;
  }
}

function formatPath(
  base: CollectionPath,
  index?: number,
  field?: string,
  nestedIndex?: number,
  nestedField?: string,
): string {
  const prefix = typeof base === 'number' ? `$.volumes[${base}].chapters` : base;
  if (index === undefined) return field ? `${prefix}.${field}` : prefix;
  const itemPath = field ? `${prefix}[${index}].${field}` : `${prefix}[${index}]`;
  if (nestedIndex === undefined) return itemPath;
  return nestedField ? `${itemPath}[${nestedIndex}].${nestedField}` : `${itemPath}[${nestedIndex}]`;
}

function object(
  value: unknown,
  base: CollectionPath,
  index?: number,
  field?: string,
  nestedIndex?: number,
): Row {
  if (!isRecord(value))
    throw new KavitaPayloadError(formatPath(base, index, field, nestedIndex), 'object', value);
  return value;
}

function integer(value: unknown): number | undefined {
  if (isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value);
    return isInteger(n) ? n : undefined;
  }
  return undefined;
}

function id(
  value: unknown,
  base: CollectionPath,
  index: number,
  field: string,
  nestedIndex?: number,
  nestedField?: string,
): number {
  const n = integer(value);
  if (n === undefined)
    throw new KavitaPayloadError(
      formatPath(base, index, field, nestedIndex, nestedField),
      'integer',
      value,
    );
  return n;
}

function fallback(endpoint: string, path: string, value: unknown, expected: string): void {
  recordDiagnostic({
    category: 'validation',
    endpoint,
    path,
    expected,
    actualType: actualType(value),
    detail: value === undefined ? 'missing-field' : 'invalid-field',
  });
}

function text(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  onFallback?: () => void,
): string {
  if (typeof value === 'string') return value;
  onFallback?.();
  fallback(endpoint, formatPath(base, index, field), value, 'string');
  return '';
}

function optionalText(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  onFallback?: () => void,
): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value || undefined;
  onFallback?.();
  fallback(endpoint, formatPath(base, index, field), value, 'string');
  return undefined;
}

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optionalCoverImage(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalDate(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    ISO_DATE_PREFIX.test(value) &&
    isValidDateString(value)
    ? value
    : undefined;
}

function nonNegativeNumber(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
): number | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      if (value < 0) return undefined;
      return value === 0 ? 0 : value;
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        if (parsed < 0) return undefined;
        return parsed === 0 ? 0 : parsed;
      }
    }
  }
  fallback(endpoint, formatPath(base, index, field), value, 'number');
  return undefined;
}

function isSentinelDateString(value: string): boolean {
  return (
    value === EMPTY_DATE ||
    value === EMPTY_DATE_UTC ||
    /^0001-01-01(?:[T ]00:00:00(?:\.0{1,9})?(?:Z|[+-]00:?00)?)?$/i.test(value)
  );
}

function isValidDateString(value: string): boolean {
  return isSentinelDateString(value) || normalizeKavitaUtcTimestamp(value) !== null;
}

function date(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  optional = false,
  onFallback?: () => void,
): string {
  if (optional && value == null) return '';
  if (typeof value === 'string' && isValidDateString(value)) return value;
  onFallback?.();
  fallback(endpoint, formatPath(base, index, field), value, 'string');
  return '';
}

function count(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  onFallback?: () => void,
  nestedIndex?: number,
  nestedField?: string,
): number {
  const n = integer(value);
  if (n !== undefined) return n;
  onFallback?.();
  fallback(endpoint, formatPath(base, index, field, nestedIndex, nestedField), value, 'integer');
  return 0;
}

function progress(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  onFallback?: () => void,
): number | undefined {
  const n = integer(value);
  if (n === undefined) {
    onFallback?.();
    fallback(endpoint, formatPath(base, index, field), value, 'integer');
  }
  return n;
}

function optionalCount(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  chapterIndex: number,
  fileIndex: number,
  field: string,
  onFallback: () => void,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = integer(value);
  if (n !== undefined) return n;
  onFallback();
  fallback(endpoint, formatPath(base, chapterIndex, 'files', fileIndex, field), value, 'integer');
  return undefined;
}

/**
 * Extract only a terminal file basename and strip server directory paths, drive
 * prefixes, and control characters so host filesystem layout never enters local
 * records or diagnostics.
 */
export function sanitizeEpubFileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hasSeparator = /[\\/]/.test(value);
  const tail = hasSeparator ? (value.split(/[\\/]/).at(-1) ?? '') : value.replace(/^[A-Za-z]:/, '');
  const cleaned = [...tail]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  return cleaned.slice(0, 255);
}

function resolveFileName(
  file: Row,
  endpoint: string,
  base: CollectionPath,
  chapterIndex: number,
  fileIndex: number,
  onFallback: () => void,
): string | undefined {
  const raw = file.filePath !== undefined ? file.filePath : file.fileName;
  const fieldName = file.filePath !== undefined ? 'filePath' : 'fileName';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    onFallback();
    fallback(
      endpoint,
      formatPath(base, chapterIndex, 'files', fileIndex, fieldName),
      raw,
      'string',
    );
    return undefined;
  }
  return sanitizeEpubFileName(raw) ?? undefined;
}

export function normalizeLibraries(payload: unknown): KavitaLibrary[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  return payload.map((value, index) => {
    const row = object(value, '$', index);
    return {
      id: id(row.id, '$', index, 'id'),
      name: typeof row.name === 'string' ? row.name : null,
      type: id(row.type, '$', index, 'type'),
    };
  });
}

export function normalizeSeriesPage(
  payload: unknown,
  allowedLibraryIds?: ReadonlySet<number>,
  endpoint = SERIES_ENDPOINT,
): KavitaSeries[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  const result: KavitaSeries[] = [];
  for (let index = 0; index < payload.length; index += 1) {
    const row = object(payload[index], '$', index);
    const format = integer(row.format);
    // Other Kavita media are irrelevant to an EPUB reader; their metadata must not block it.
    if (format !== undefined && NON_EPUB_FORMATS.has(format)) continue;
    const libraryId = id(row.libraryId, '$', index, 'libraryId');
    if (allowedLibraryIds && !allowedLibraryIds.has(libraryId)) continue;
    if (format !== 3) {
      fallback(endpoint, formatPath('$', index, 'format'), row.format, 'known format');
    }
    const idValue = id(row.id, '$', index, 'id');
    const hasCoverImage = optionalBoolean(row.hasCoverImage);
    const coverImageLocked = optionalBoolean(row.coverImageLocked);
    const lastFolderScanned = optionalDate(row.lastFolderScanned);
    const pages = count(row.pages, endpoint, '$', index, 'pages');
    const pagesRead = progress(row.pagesRead, endpoint, '$', index, 'pagesRead');
    const series: KavitaSeries = {
      id: idValue,
      libraryId,
      format: format === 3 ? 3 : -1,
      name: typeof row.name === 'string' ? row.name : null,
      coverImage: typeof row.coverImage === 'string' ? row.coverImage : null,
      pages,
      created: date(row.created, endpoint, '$', index, 'created'),
      latestReadDate: date(row.latestReadDate, endpoint, '$', index, 'latestReadDate', true),
    };
    if (pagesRead !== undefined) series.pagesRead = pagesRead;
    const lastChapterAddedUtc = date(
      row.lastChapterAddedUtc,
      SERIES_ENDPOINT,
      '$',
      index,
      'lastChapterAddedUtc',
      true,
    );
    if (lastChapterAddedUtc) series.lastChapterAddedUtc = lastChapterAddedUtc;
    if (hasCoverImage !== undefined) series.hasCoverImage = hasCoverImage;
    if (coverImageLocked !== undefined) series.coverImageLocked = coverImageLocked;
    if (lastFolderScanned !== undefined) series.lastFolderScanned = lastFolderScanned;
    const userRating = normalizeUserRating(row.userRating, row.hasUserRated);
    if (userRating !== undefined) series.userRating = userRating;
    result.push(series);
  }
  return result;
}

function collection(
  row: Row,
  name: string,
  base: CollectionPath,
  index?: number,
  onMissing?: (path: string, value: unknown) => void,
): unknown[] {
  const value = row[name];
  if (value === undefined || value === null) {
    onMissing?.(formatPath(base, index, name), value);
    return [];
  }
  if (!Array.isArray(value))
    throw new KavitaPayloadError(formatPath(base, index, name), 'array', value);
  return value;
}

function fileExtension(file: Row): string | null {
  return typeof file.extension === 'string' ? file.extension : null;
}

function isEpubExtension(extension: string | null): boolean {
  return extension !== null && EPUB_EXTENSION.test(extension);
}

function isChapterEpubFile(
  fileFormat: number | undefined,
  extension: string | null,
  chapterFormat?: number,
): boolean {
  return (
    fileFormat === 3 ||
    isEpubExtension(extension) ||
    (fileFormat === undefined && chapterFormat === 3 && !extension)
  );
}

function isEpubFile(value: unknown): boolean {
  return isRecord(value) && isChapterEpubFile(integer(value.format), fileExtension(value));
}

function writerName(value: unknown): string | undefined {
  return isRecord(value) && typeof value.name === 'string' ? value.name : undefined;
}

function taxonomyTitle(value: unknown): string | undefined {
  return isRecord(value) && typeof value.title === 'string' ? value.title.trim() : undefined;
}

function normalizeTaxonomyList(raw: unknown, field: 'genres' | 'tags'): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (let index = 0; index < raw.length; index += 1) {
      const entry = raw[index];
      const title = taxonomyTitle(entry);
      if (title !== undefined) {
        const key = title.toLocaleLowerCase();
        if (title && !seen.has(key)) {
          seen.add(key);
          items.push(title);
        }
      } else {
        fallback(METADATA_ENDPOINT, `$.${field}[${index}]`, entry, 'object');
      }
    }
  } else if (raw != null) {
    fallback(METADATA_ENDPOINT, `$.${field}`, raw, 'array');
  }
  return items;
}

function trimmedMarker(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Kavita stores a 0..5 float; 0 or hasUserRated=false means the user has not rated the series. */
export function normalizeUserRating(value: unknown, hasUserRated?: unknown): number | undefined {
  if (hasUserRated === false) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(5, Math.round(value * 10) / 10);
}

const MAX_REVIEW_LENGTH = 4000;

/** The user's own series reviews (chapter reviews are skipped); malformed rows are dropped. */
export function normalizeUserReviews(payload: unknown): KavitaUserReview[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  const result: KavitaUserReview[] = [];
  for (const value of payload) {
    if (!isRecord(value)) continue;
    if (isInteger(value.chapterId) && value.chapterId > 0) continue;
    if (!isInteger(value.seriesId) || value.seriesId <= 0) continue;
    if (typeof value.body !== 'string') continue;
    const body = value.body.trim().slice(0, MAX_REVIEW_LENGTH);
    if (body) result.push({ seriesId: value.seriesId, body });
  }
  return result;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalFiniteNumber(
  value: unknown,
  endpoint: string,
  base: CollectionPath,
  index: number,
  field: string,
  onFallback?: () => void,
): number | undefined {
  if (value == null) return undefined;
  const parsed = finiteNumber(value);
  if (parsed !== undefined) return parsed;
  onFallback?.();
  fallback(endpoint, formatPath(base, index, field), value, 'number');
  return undefined;
}

/** Kavita uses -100000 for loose leaves and 100000 for special sequence values. */
export function usableSequenceNumber(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 100_000) {
    return null;
  }
  return value;
}

function usableVolumeNumber(value: unknown): number | undefined {
  return usableSequenceNumber(finiteNumber(value)) ?? undefined;
}

function booleanMarker(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function matchesCachedChapter(
  row: Row,
  cached: KavitaChapter,
  parentVolumeId?: number,
  parentVolumeNumber?: number,
): boolean {
  const volumeId = row.volumeId == null ? parentVolumeId : integer(row.volumeId);
  if (row.volumeTitle != null && typeof row.volumeTitle !== 'string') return false;
  const volumeTitle =
    typeof row.volumeTitle === 'string' && row.volumeTitle ? row.volumeTitle : undefined;
  if (
    volumeId !== cached.volumeId ||
    parentVolumeNumber !== cached.volumeNumber ||
    volumeTitle !== cached.volumeTitle ||
    row.title !== cached.title ||
    row.titleName !== cached.titleName ||
    row.summary !== cached.summary ||
    integer(row.pages) !== cached.pages ||
    integer(row.pagesRead) !== cached.pagesRead ||
    trimmedMarker(row.range) !== cached.range ||
    trimmedMarker(row.number) !== cached.number ||
    finiteNumber(row.sortOrder) !== cached.sortOrder ||
    finiteNumber(row.minNumber) !== cached.minNumber ||
    finiteNumber(row.maxNumber) !== cached.maxNumber ||
    booleanMarker(row.isSpecial) !== cached.isSpecial ||
    trimmedMarker(row.isbn) !== cached.isbn
  )
    return false;
  if (
    cached.lastReadingProgressUtc === null
      ? row.lastReadingProgressUtc != null
      : row.lastReadingProgressUtc !== cached.lastReadingProgressUtc
  )
    return false;
  if (
    optionalCoverImage(row.coverImage) !== cached.coverImage ||
    optionalBoolean(row.hasCoverImage) !== cached.hasCoverImage ||
    optionalBoolean(row.coverImageLocked) !== cached.coverImageLocked ||
    optionalDate(row.lastModifiedUtc) !== cached.lastModifiedUtc ||
    optionalDate(row.lastFolderScanned) !== cached.lastFolderScanned
  )
    return false;

  const files = row.files;
  if (
    !Array.isArray(files) ||
    files.length !== cached.files.length ||
    files.length > 1 !== Boolean(cached.hasMultipleFiles)
  )
    return false;
  const format = integer(row.format);
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!isRecord(file)) return false;
    const cachedFile = cached.files[i]!;
    const extension = fileExtension(file);
    if (
      extension !== cachedFile.extension ||
      integer(file.id) !== cachedFile.id ||
      integer(file.bytes) !== cachedFile.bytes ||
      !isChapterEpubFile(integer(file.format), extension, format)
    )
      return false;
    if (file.pages == null) {
      if (cachedFile.pages !== undefined) return false;
    } else {
      const filePages = integer(file.pages);
      if (filePages === undefined || filePages !== cachedFile.pages) return false;
    }
    const rawName = file.filePath !== undefined ? file.filePath : file.fileName;
    if (rawName == null) {
      if (cachedFile.fileName !== undefined) return false;
    } else {
      if (typeof rawName !== 'string') return false;
      if ((sanitizeEpubFileName(rawName) ?? undefined) !== cachedFile.fileName) return false;
    }
  }

  const writers = row.writers;
  if (!Array.isArray(writers)) return cached.writers.length === 0;
  if (writers.length !== cached.writers.length) return false;
  for (let i = 0; i < writers.length; i += 1) {
    if (writerName(writers[i]) !== cached.writers[i]!.name) return false;
  }
  return true;
}

function chapters(
  values: unknown[],
  base: CollectionPath,
  markIncomplete: (path: string, value: unknown) => void,
  cache: Map<number, KavitaChapter>,
  parentVolumeId?: number,
  parentVolumeNumber?: number,
): KavitaChapter[] {
  const result: KavitaChapter[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (isRecord(value)) {
      const candidateId = integer(value.id);
      const cached = candidateId === undefined ? undefined : cache.get(candidateId);
      if (cached && matchesCachedChapter(value, cached, parentVolumeId, parentVolumeNumber)) {
        result.push(cached);
        continue;
      }
    }

    const row = object(value, base, index);
    const format = integer(row.format);
    const files = row.files;
    const epubSignal = Array.isArray(files) && files.some(isEpubFile);
    if (format !== undefined && NON_EPUB_FORMATS.has(format) && !epubSignal) {
      if (!Array.isArray(files)) markIncomplete(formatPath(base, index, 'files'), files);
      continue;
    }
    if (!Array.isArray(files))
      throw new KavitaPayloadError(formatPath(base, index, 'files'), 'array', files);
    if (!files.length)
      throw new KavitaPayloadError(formatPath(base, index, 'files'), 'nonempty array', files);

    const hasMultipleFiles = files.length > 1;
    let hadFallback = false;
    const onFallback = (): void => {
      hadFallback = true;
    };

    const epubFiles: KavitaFile[] = [];
    for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
      const file = object(files[fileIndex], base, index, 'files', fileIndex);
      const fileFormat = integer(file.format);
      const extension = fileExtension(file);
      if (!isChapterEpubFile(fileFormat, extension, format)) {
        if (fileFormat !== undefined && NON_EPUB_FORMATS.has(fileFormat)) continue;
        if (extension && !isEpubExtension(extension)) continue;
        throw new KavitaPayloadError(
          formatPath(base, index, 'files', fileIndex, 'format'),
          'known format',
          file.format,
        );
      }
      const fileId = id(file.id, base, index, 'files', fileIndex, 'id');
      const bytes = count(
        file.bytes,
        DETAIL_ENDPOINT,
        base,
        index,
        'files',
        onFallback,
        fileIndex,
        'bytes',
      );
      const filePages = optionalCount(
        file.pages,
        DETAIL_ENDPOINT,
        base,
        index,
        fileIndex,
        'pages',
        onFallback,
      );
      const fileName = resolveFileName(file, DETAIL_ENDPOINT, base, index, fileIndex, onFallback);
      const normalizedFile: KavitaFile = {
        id: fileId,
        format: 3,
        extension,
        bytes,
      };
      if (filePages !== undefined) normalizedFile.pages = filePages;
      if (fileName !== undefined) normalizedFile.fileName = fileName;
      epubFiles.push(normalizedFile);
    }
    if (!epubFiles.length) continue;

    const volumeId =
      row.volumeId == null && parentVolumeId !== undefined
        ? parentVolumeId
        : id(row.volumeId, base, index, 'volumeId');
    const writers: KavitaPerson[] = [];
    if (Array.isArray(row.writers)) {
      for (let writerIndex = 0; writerIndex < row.writers.length; writerIndex += 1) {
        const writer = row.writers[writerIndex];
        const name = writerName(writer);
        if (name !== undefined) {
          writers.push({ name });
        } else {
          hadFallback = true;
          fallback(DETAIL_ENDPOINT, formatPath(base, index, 'writers'), writer, 'object');
        }
      }
    }

    const chapterId = id(row.id, base, index, 'id');
    const title = text(row.title, DETAIL_ENDPOINT, base, index, 'title', onFallback);
    const titleName = text(row.titleName, DETAIL_ENDPOINT, base, index, 'titleName', onFallback);
    const volumeTitle = optionalText(
      row.volumeTitle,
      DETAIL_ENDPOINT,
      base,
      index,
      'volumeTitle',
      onFallback,
    );
    const summary = text(row.summary, DETAIL_ENDPOINT, base, index, 'summary', onFallback);
    const pages = count(row.pages, DETAIL_ENDPOINT, base, index, 'pages', onFallback);
    const pagesRead = progress(
      row.pagesRead,
      DETAIL_ENDPOINT,
      base,
      index,
      'pagesRead',
      onFallback,
    );
    const lastReadingProgressUtc =
      date(
        row.lastReadingProgressUtc,
        DETAIL_ENDPOINT,
        base,
        index,
        'lastReadingProgressUtc',
        true,
        onFallback,
      ) || null;
    const coverImage = optionalCoverImage(row.coverImage);
    const hasCoverImage = optionalBoolean(row.hasCoverImage);
    const coverImageLocked = optionalBoolean(row.coverImageLocked);
    const lastModifiedUtc = optionalDate(row.lastModifiedUtc);
    const lastFolderScanned = optionalDate(row.lastFolderScanned);
    const range = trimmedMarker(row.range);
    const number = trimmedMarker(row.number);
    const sortOrder = optionalFiniteNumber(
      row.sortOrder,
      DETAIL_ENDPOINT,
      base,
      index,
      'sortOrder',
      onFallback,
    );
    const minNumber = optionalFiniteNumber(
      row.minNumber,
      DETAIL_ENDPOINT,
      base,
      index,
      'minNumber',
      onFallback,
    );
    const maxNumber = optionalFiniteNumber(
      row.maxNumber,
      DETAIL_ENDPOINT,
      base,
      index,
      'maxNumber',
      onFallback,
    );
    const isSpecial = booleanMarker(row.isSpecial);
    const isbn = trimmedMarker(row.isbn);

    const normalized: KavitaChapter = {
      id: chapterId,
      volumeId,
      format: 3,
      files: epubFiles,
      writers,
      title,
      titleName,
      summary,
      pages,
      lastReadingProgressUtc,
    };
    if (hasMultipleFiles) normalized.hasMultipleFiles = true;
    if (volumeTitle !== undefined) normalized.volumeTitle = volumeTitle;
    if (pagesRead !== undefined) normalized.pagesRead = pagesRead;
    if (coverImage !== undefined) normalized.coverImage = coverImage;
    if (hasCoverImage !== undefined) normalized.hasCoverImage = hasCoverImage;
    if (coverImageLocked !== undefined) normalized.coverImageLocked = coverImageLocked;
    if (lastModifiedUtc !== undefined) normalized.lastModifiedUtc = lastModifiedUtc;
    if (lastFolderScanned !== undefined) normalized.lastFolderScanned = lastFolderScanned;
    if (range !== undefined) normalized.range = range;
    if (number !== undefined) normalized.number = number;
    if (sortOrder !== undefined) normalized.sortOrder = sortOrder;
    if (minNumber !== undefined) normalized.minNumber = minNumber;
    if (maxNumber !== undefined) normalized.maxNumber = maxNumber;
    if (parentVolumeNumber !== undefined) normalized.volumeNumber = parentVolumeNumber;
    if (isSpecial !== undefined) normalized.isSpecial = isSpecial;
    if (isbn !== undefined) normalized.isbn = isbn;
    if (!hadFallback && !cache.has(chapterId)) {
      cache.set(chapterId, normalized);
    }
    result.push(normalized);
  }
  return result;
}

export function normalizeSeriesDetail(payload: unknown): KavitaSeriesDetail {
  const row = object(payload, '$');
  const rawChapters = collection(row, 'chapters', '$');
  const rawSpecials = collection(row, 'specials', '$');
  const rawStorylineChapters = collection(row, 'storylineChapters', '$');
  const rawVolumes = collection(row, 'volumes', '$');
  if (
    !Array.isArray(row.chapters) &&
    !Array.isArray(row.specials) &&
    !Array.isArray(row.storylineChapters) &&
    !Array.isArray(row.volumes)
  )
    throw new KavitaPayloadError('$', 'series detail', payload);
  let incomplete = false;
  const markIncomplete = (path: string, value: unknown): void => {
    incomplete = true;
    fallback(DETAIL_ENDPOINT, path, value, 'array');
  };
  if (row.chapters === null) markIncomplete('$.chapters', null);
  if (row.specials === null) markIncomplete('$.specials', null);
  if (row.storylineChapters === null) markIncomplete('$.storylineChapters', null);
  if (row.volumes === null) markIncomplete('$.volumes', null);

  const cache = new Map<number, KavitaChapter>();
  const normalizedChapters = chapters(rawChapters, '$.chapters', markIncomplete, cache);
  const normalizedSpecials = chapters(rawSpecials, '$.specials', markIncomplete, cache);
  const normalizedStorylineChapters = chapters(
    rawStorylineChapters,
    '$.storylineChapters',
    markIncomplete,
    cache,
  );
  const volumes: KavitaVolume[] = [];
  for (let index = 0; index < rawVolumes.length; index += 1) {
    const volume = object(rawVolumes[index], '$.volumes', index);
    const volumeId = integer(volume.id);
    const volumeChapters = collection(volume, 'chapters', '$.volumes', index, markIncomplete);
    const parentVolumeNumber =
      usableVolumeNumber(volume.minNumber) ?? usableVolumeNumber(volume.number);
    const items = chapters(
      volumeChapters,
      index,
      markIncomplete,
      cache,
      volumeId,
      parentVolumeNumber,
    );
    if (!items.length) continue;
    const volumeIdValue = id(volume.id, '$.volumes', index, 'id');
    const name = optionalText(volume.name, DETAIL_ENDPOINT, '$.volumes', index, 'name');
    const minNumber = nonNegativeNumber(
      volume.minNumber,
      DETAIL_ENDPOINT,
      '$.volumes',
      index,
      'minNumber',
    );
    const maxNumber = optionalFiniteNumber(
      volume.maxNumber,
      DETAIL_ENDPOINT,
      '$.volumes',
      index,
      'maxNumber',
    );
    const number = optionalFiniteNumber(
      volume.number,
      DETAIL_ENDPOINT,
      '$.volumes',
      index,
      'number',
    );
    const coverImage = optionalCoverImage(volume.coverImage);
    const hasCoverImage = optionalBoolean(volume.hasCoverImage);
    const coverImageLocked = optionalBoolean(volume.coverImageLocked);
    const lastModifiedUtc = optionalDate(volume.lastModifiedUtc);
    const lastFolderScanned = optionalDate(volume.lastFolderScanned);
    const normalizedVolume: KavitaVolume = { id: volumeIdValue, chapters: items };
    if (name !== undefined) normalizedVolume.name = name;
    if (minNumber !== undefined) normalizedVolume.minNumber = minNumber;
    if (maxNumber !== undefined) normalizedVolume.maxNumber = maxNumber;
    if (number !== undefined) normalizedVolume.number = number;
    if (coverImage !== undefined) normalizedVolume.coverImage = coverImage;
    if (hasCoverImage !== undefined) normalizedVolume.hasCoverImage = hasCoverImage;
    if (coverImageLocked !== undefined) normalizedVolume.coverImageLocked = coverImageLocked;
    if (lastModifiedUtc !== undefined) normalizedVolume.lastModifiedUtc = lastModifiedUtc;
    if (lastFolderScanned !== undefined) normalizedVolume.lastFolderScanned = lastFolderScanned;
    volumes.push(normalizedVolume);
  }

  const detail: KavitaSeriesDetail = {
    chapters: normalizedChapters,
    specials: normalizedSpecials,
    storylineChapters: normalizedStorylineChapters,
    volumes,
  };
  if (incomplete) detail.incomplete = true;
  return detail;
}

export function normalizeSeriesMetadata(payload: unknown): KavitaSeriesMetadata {
  const row = object(payload, '$');
  let summary = '';
  if (typeof row.summary === 'string') {
    summary = row.summary;
  } else if (row.summary != null) {
    fallback(METADATA_ENDPOINT, '$.summary', row.summary, 'string');
  }
  const writers: KavitaPerson[] = [];
  if (Array.isArray(row.writers)) {
    for (let index = 0; index < row.writers.length; index += 1) {
      const writer = row.writers[index];
      const name = writerName(writer);
      if (name !== undefined) {
        writers.push({ name });
      } else {
        fallback(METADATA_ENDPOINT, `$.writers[${index}]`, writer, 'object');
      }
    }
  } else if (row.writers != null) {
    fallback(METADATA_ENDPOINT, '$.writers', row.writers, 'array');
  }
  const genres = normalizeTaxonomyList(row.genres, 'genres');
  const tags = normalizeTaxonomyList(row.tags, 'tags');
  return {
    summary,
    writers,
    genres,
    tags,
  };
}

const omittedItemCountShelves = new WeakSet<object>();

export function hasKnownShelfItemCount(shelf: { itemCount: number }): boolean {
  return !omittedItemCountShelves.has(shelf);
}

export function normalizeReadingLists(payload: unknown): KavitaReadingList[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  return payload.map((value, index) => {
    const row = object(value, '$', index);
    const idValue = id(row.id, '$', index, 'id');
    const rawTitle = text(row.title, READING_LISTS_ENDPOINT, '$', index, 'title').trim();
    let itemCountFallback = false;
    const itemCountOmitted = row.itemCount === undefined || row.itemCount === null;
    const normalized: KavitaReadingList = {
      id: idValue,
      title: rawTitle || `Reading List ${idValue}`,
      promoted: row.promoted === true,
      itemCount: itemCountOmitted
        ? 0
        : count(row.itemCount, READING_LISTS_ENDPOINT, '$', index, 'itemCount', () => {
            itemCountFallback = true;
          }),
    };
    if (itemCountOmitted || itemCountFallback) omittedItemCountShelves.add(normalized);
    return normalized;
  });
}

export function normalizeReadingListItems(payload: unknown): KavitaReadingListItem[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  const items: KavitaReadingListItem[] = [];
  for (let index = 0; index < payload.length; index += 1) {
    const row = object(payload[index], '$', index);
    const seriesFormat = integer(row.seriesFormat);
    if (seriesFormat !== undefined && NON_EPUB_FORMATS.has(seriesFormat)) continue;
    const seriesId = id(row.seriesId, '$', index, 'seriesId');
    const chapterId =
      row.chapterId === undefined
        ? 0
        : count(row.chapterId, READING_LIST_ITEMS_ENDPOINT, '$', index, 'chapterId');
    const order =
      row.order === undefined
        ? index
        : count(row.order, READING_LIST_ITEMS_ENDPOINT, '$', index, 'order');
    const itemId = integer(row.id) ?? index + 1;
    const item: KavitaReadingListItem = {
      id: itemId,
      order,
      seriesId,
      chapterId,
    };
    if (seriesFormat !== undefined) item.seriesFormat = seriesFormat;
    items.push(item);
  }
  return items.sort((a, b) => a.order - b.order || a.id - b.id);
}

export function normalizeCollections(payload: unknown): KavitaCollection[] {
  if (!Array.isArray(payload)) throw new KavitaPayloadError('$', 'array', payload);
  return payload.map((value, index) => {
    const row = object(value, '$', index);
    const idValue = id(row.id, '$', index, 'id');
    const rawTitle = text(row.title, COLLECTIONS_ENDPOINT, '$', index, 'title').trim();
    let itemCountFallback = false;
    const itemCountOmitted = row.itemCount === undefined || row.itemCount === null;
    const normalized: KavitaCollection = {
      id: idValue,
      title: rawTitle || `Collection ${idValue}`,
      promoted: row.promoted === true,
      itemCount: itemCountOmitted
        ? 0
        : count(row.itemCount, COLLECTIONS_ENDPOINT, '$', index, 'itemCount', () => {
            itemCountFallback = true;
          }),
    };
    if (itemCountOmitted || itemCountFallback) omittedItemCountShelves.add(normalized);
    return normalized;
  });
}
