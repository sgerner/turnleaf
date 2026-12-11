import type { BookRecord, SeriesFingerprint, SeriesSyncState } from '../database/database';
import {
  normalizeKavitaUtcTimestamp,
  sanitizeEpubFileName,
  usableSequenceNumber,
} from './normalization';
import { EMPTY_DATE } from './validation';
import type {
  KavitaChapter,
  KavitaFile,
  KavitaPerson,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaSeriesMetadata,
  KavitaVolume,
} from './types';

const COVER_KEY_PATTERN = /^s(\d+)-v(\d+)-c(\d+)\.([a-z]+)(?:--([a-z0-9]+))?$/;
const COVER_SLOT_SEPARATOR_PATTERN = /^(.*?)(?:--|:|@)(.+)$/;
const LOOSE_LEAF_SENTINEL_PATTERN = /(?:^|[\s#])-100000(?=$|\s)/;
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

function seriesCoverToken(series: KavitaSeries): string {
  const parts = [
    optionalFlagToken(series.hasCoverImage),
    optionalFlagToken(series.coverImageLocked),
    coverTextToken(series.coverImage),
    coverDateToken(series.lastFolderScanned),
  ];
  if (!parts.some((part) => part.length > 0)) return '';
  return hashCoverRevision(parts.join('\u001f'));
}

export function hasCompleteSeriesSummary(series: KavitaSeries): boolean {
  return series.format === 3 && series.pagesRead !== undefined && series.created !== '';
}

export function toSeriesFingerprint(series: KavitaSeries): SeriesFingerprint {
  const coverToken = seriesCoverToken(series);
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
    ...(coverToken ? { coverToken } : {}),
  };
}

export function matchesSeriesFingerprint(a: SeriesFingerprint, b: SeriesFingerprint): boolean {
  return (
    a.format === 3 &&
    a.pagesRead !== null &&
    a.created !== '' &&
    a.seriesId === b.seriesId &&
    a.libraryId === b.libraryId &&
    a.name === b.name &&
    a.format === b.format &&
    a.pages === b.pages &&
    a.pagesRead === b.pagesRead &&
    a.created === b.created &&
    a.latestReadDate === b.latestReadDate &&
    a.lastChapterAddedUtc === b.lastChapterAddedUtc &&
    (a.coverToken ?? '') === (b.coverToken ?? '')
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
  readonly reconciledSeriesIds: Set<number>;
  readonly keptFingerprintSeriesIds: Set<number>;
  readonly missingSeriesIds: Set<number>;
  readonly failedSeriesIds: Set<number>;
  activeFingerprintSeriesIds(unchangedSeriesIds: ReadonlySet<number>): ReadonlySet<number>;
}

export function createCatalogSweepTracker(): CatalogSweepTracker {
  const fetchedBookIds = new Set<string>();
  const reconciledSeriesIds = new Set<number>();
  const keptFingerprintSeriesIds = new Set<number>();
  const missingSeriesIds = new Set<number>();
  const failedSeriesIds = new Set<number>();
  return {
    fetchedBookIds,
    reconciledSeriesIds,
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

function uniqueWriterNames(writers: readonly KavitaPerson[] | null | undefined): string[] {
  if (!writers || writers.length === 0) return [];
  return [...new Set(writers.map((writer) => writer.name.trim()).filter(Boolean))];
}

function uniqueTaxonomyValues(values: readonly string[] | null | undefined): string[] {
  if (!values || values.length === 0) return [];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function isMappableEpubChapter(chapter: KavitaChapter): boolean {
  const multiFileChapter = Boolean(chapter.hasMultipleFiles) || chapter.files.length > 1;
  if (
    !multiFileChapter &&
    chapter.format !== undefined &&
    chapter.format !== null &&
    chapter.format !== 3
  ) {
    return false;
  }
  return chapter.files.some(isEpubFile);
}

export function seriesDetailNeedsMetadata(detail: KavitaSeriesDetail): boolean {
  const hasMappableEpub = (chapters: readonly KavitaChapter[] | undefined): boolean => {
    if (!chapters) return false;
    for (const chapter of chapters) {
      if (isMappableEpubChapter(chapter)) return true;
    }
    return false;
  };
  if (hasMappableEpub(detail.chapters)) return true;
  if (hasMappableEpub(detail.specials)) return true;
  if (hasMappableEpub(detail.storylineChapters)) return true;
  for (const volume of detail.volumes ?? []) {
    if (hasMappableEpub(volume.chapters)) return true;
  }
  return false;
}

export function mapSeriesToBooks(
  serverId: string,
  series: KavitaSeries,
  detail: KavitaSeriesDetail,
  metadata?: KavitaSeriesMetadata | null,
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
        const multiFile = Boolean(chapter.hasMultipleFiles) || chapter.files.length > 1;
        if (
          !multiFile &&
          chapter.format !== undefined &&
          chapter.format !== null &&
          chapter.format !== 3
        ) {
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
    isSpecialCollection = false,
  ): void => {
    for (const chapter of chapters) {
      if (seen.has(chapter.id)) continue;
      const multiFileChapter = Boolean(chapter.hasMultipleFiles) || chapter.files.length > 1;
      if (
        !multiFileChapter &&
        chapter.format !== undefined &&
        chapter.format !== null &&
        chapter.format !== 3
      ) {
        continue;
      }
      const epubFiles = chapter.files.filter(isEpubFile);
      if (epubFiles.length === 0) continue;
      seen.add(chapter.id);
      const nestedVolumeTitle =
        formatVolumeLabel(chapter.volumeTitle) === undefined
          ? nestedVolumeTitleByChapterId.get(chapter.id)
          : undefined;
      const effectiveChapter =
        nestedVolumeTitle !== undefined || isSpecialCollection
          ? {
              ...chapter,
              ...(nestedVolumeTitle !== undefined ? { volumeTitle: nestedVolumeTitle } : {}),
              ...(isSpecialCollection ? { isSpecial: true } : {}),
            }
          : chapter;
      const volume =
        parentVolume ?? (allowVolumeLookup ? volumeById.get(chapter.volumeId) : undefined);
      const coverVolume = volumeById.get(chapter.volumeId) ?? parentVolume;
      const multiChapterVolume = volume ? (epubChaptersPerVolume.get(volume.id) ?? 0) > 1 : false;
      const hasMultipleEpubs = epubFiles.length > 1;
      const sortedEpubIds = epubFiles.map((file) => file.id).sort((left, right) => left - right);
      const epubRankByFileId = new Map<number, number>(
        sortedEpubIds.map((fileId, rank) => [fileId, rank]),
      );
      for (const file of epubFiles) {
        const epubIndex = epubRankByFileId.get(file.id) ?? 0;
        candidates.push(
          mapFileToBook(
            serverId,
            series,
            effectiveChapter,
            file,
            epubIndex,
            multiFileChapter,
            hasMultipleEpubs,
            volume,
            multiChapterVolume,
            coverVolume,
            metadata,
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

export function formatMappedBookId(
  serverId: string,
  seriesId: number,
  chapterId: number,
  fileId?: number | null,
  hasMultipleEpubs = false,
): string {
  return hasMultipleEpubs && fileId != null
    ? `${serverId}:${seriesId}:${chapterId}:${fileId}`
    : `${serverId}:${seriesId}:${chapterId}`;
}

export function remapCatalogBooksToServer(
  books: readonly BookRecord[],
  nextServerId: string,
): BookRecord[] {
  const chapterCounts = new Map<string, number>();
  for (const item of books) {
    const chapterKey = `${item.seriesId}:${item.chapterId}`;
    chapterCounts.set(chapterKey, (chapterCounts.get(chapterKey) ?? 0) + 1);
  }
  return books.map((item) => {
    const chapterKey = `${item.seriesId}:${item.chapterId}`;
    const hadQualifiedId =
      item.fileId != null &&
      item.id === `${item.serverId}:${item.seriesId}:${item.chapterId}:${item.fileId}`;
    const hasMultipleEpubs = (chapterCounts.get(chapterKey) ?? 0) > 1 || hadQualifiedId;
    return {
      ...item,
      id: formatMappedBookId(
        nextServerId,
        item.seriesId,
        item.chapterId,
        item.fileId,
        hasMultipleEpubs,
      ),
      serverId: nextServerId,
    };
  });
}

function mapFileToBook(
  serverId: string,
  series: KavitaSeries,
  chapter: KavitaChapter,
  file: KavitaFile,
  epubIndex: number,
  multiFileChapter: boolean,
  hasMultipleEpubs: boolean,
  volume?: KavitaVolume,
  multiChapterVolume = false,
  coverVolume: KavitaVolume | undefined = volume,
  metadata?: KavitaSeriesMetadata | null,
): MappedBookCandidate {
  const chapterKey = extractChapterKey(chapter);
  const isSpecial = chapter.isSpecial === true;
  const rawVolumeNumber =
    usableSequenceNumber(volume?.minNumber) ??
    usableSequenceNumber(volume?.number) ??
    usableSequenceNumber(chapter.volumeNumber);
  const chapterWriterNames = uniqueWriterNames(chapter.writers);
  const writerNames =
    chapterWriterNames.length > 0 ? chapterWriterNames : uniqueWriterNames(metadata?.writers);
  const author = writerNames.length === 0 ? null : writerNames.join(', ');
  const descriptionHtml =
    chapter.summary.trim().length > 0
      ? chapter.summary
      : metadata?.summary.trim()
        ? metadata.summary
        : null;
  const pages = resolveFilePages(series, chapter, file, multiFileChapter);
  const syncProgress = !hasMultipleEpubs && !(multiFileChapter && chapter.pages > pages);
  const rawPagesRead = chapter.pagesRead ?? 0;
  const pagesRead = syncProgress ? resolveMappedPagesRead(pages, chapter.pages, rawPagesRead) : 0;
  const fileName = sanitizeEpubFileName(file.fileName);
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
    id: formatMappedBookId(serverId, series.id, chapter.id, file.id, hasMultipleEpubs),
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
    descriptionHtml,
    coverKey: computeCoverKey(series, chapter, coverVolume),
    format: 'epub',
    pages,
    pagesRead,
    createdAt: series.created,
    lastReadAt: syncProgress ? lastReadAt(chapter) : null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: file.bytes,
    remoteFileSize: file.bytes,
    chapterEpubIndex: epubIndex,
    multiFileChapter,
    syncProgress,
    sortOrder: isSpecial ? null : usableSequenceNumber(chapter.sortOrder),
    minNumber: isSpecial ? null : usableSequenceNumber(chapter.minNumber),
    volumeNumber: isSpecial ? null : rawVolumeNumber,
    remoteAvailable: true,
  };
  if (writerNames.length > 0) book.writers = writerNames;
  if (metadata != null) {
    const genres = uniqueTaxonomyValues(metadata.genres);
    const tags = uniqueTaxonomyValues(metadata.tags);
    if (genres.length > 0) book.genres = genres;
    if (tags.length > 0) book.tags = tags;
    book.taxonomySynced = true;
  }
  if (chapterKey) book.chapterKey = chapterKey;
  if (typeof series.hasCoverImage === 'boolean') {
    const hasSubCover =
      chapter.hasCoverImage === true ||
      Boolean(chapter.coverImage?.trim()) ||
      coverVolume?.hasCoverImage === true ||
      Boolean(coverVolume?.coverImage?.trim());
    book.hasCoverImage = series.hasCoverImage || hasSubCover;
  }
  if (!syncProgress) {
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

function resolveMappedPagesRead(
  filePages: number,
  chapterPages: number,
  rawPagesRead: number,
): number {
  if (filePages <= 0) return rawPagesRead;
  if (chapterPages > filePages) {
    if (rawPagesRead >= chapterPages) return filePages;
    return Math.min(Math.max(0, filePages - 1), rawPagesRead);
  }
  return Math.min(filePages, rawPagesRead);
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
    formatVolumeNumber(volume?.minNumber ?? undefined),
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

function extractFallbackCoverSlot(trimmed: string): string {
  const separatorMatch = COVER_SLOT_SEPARATOR_PATTERN.exec(trimmed);
  if (separatorMatch?.[1] && separatorMatch[2]) {
    return separatorMatch[1].trim() || trimmed;
  }
  return trimmed;
}

export function coverSlotKey(coverKey: string): string {
  const trimmed = coverKey.trim();
  if (!trimmed) return '';
  const parsed = parseCoverKey(trimmed);
  if (parsed) {
    return `s${parsed.seriesId}-v${parsed.volumeId}-c${parsed.chapterId}`;
  }
  return extractFallbackCoverSlot(trimmed);
}

export function bookCoverKey(
  book: Pick<BookRecord, 'seriesId' | 'volumeId' | 'chapterId' | 'coverKey' | 'hasCoverImage'>,
): string | null {
  if (book.hasCoverImage === false) return null;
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

export function indexCoverKeysBySlot(
  books: Iterable<
    Pick<BookRecord, 'seriesId' | 'volumeId' | 'chapterId' | 'coverKey' | 'hasCoverImage'>
  >,
): ReadonlyMap<string, string> {
  const bySlot = new Map<string, string>();
  for (const book of books) {
    if (book.hasCoverImage === false) continue;
    const rawCoverKey = book.coverKey;
    if (rawCoverKey) {
      const match = COVER_KEY_PATTERN.exec(rawCoverKey);
      if (match) {
        const seriesId = Number(match[1]);
        const volumeId = Number(match[2]);
        const chapterId = Number(match[3]);
        if (
          Number.isSafeInteger(seriesId) &&
          Number.isSafeInteger(volumeId) &&
          Number.isSafeInteger(chapterId)
        ) {
          const scopes = match[4]!;
          if (scopes === 'none') continue;
          const hasAllowedScope =
            (scopes.includes('c') && chapterId > 0) ||
            (scopes.includes('v') && volumeId > 0) ||
            (scopes.includes('s') && seriesId > 0);
          if (!hasAllowedScope) continue;
          const slot = `s${seriesId}-v${volumeId}-c${chapterId}`;
          if (!bySlot.has(slot)) {
            bySlot.set(slot, rawCoverKey);
          }
          continue;
        }
      }
      const trimmed = rawCoverKey.trim();
      if (!trimmed) continue;
      const slot =
        trimmed === rawCoverKey ? extractFallbackCoverSlot(trimmed) : coverSlotKey(trimmed);
      if (slot && !bySlot.has(slot)) {
        bySlot.set(slot, rawCoverKey);
      }
      continue;
    }
    const chapterAllowed = book.chapterId > 0;
    const volumeAllowed = book.volumeId > 0;
    const seriesAllowed = book.seriesId > 0;
    if (!chapterAllowed && !volumeAllowed && !seriesAllowed) continue;
    const slot =
      Number.isSafeInteger(book.seriesId) &&
      book.seriesId >= 0 &&
      Number.isSafeInteger(book.volumeId) &&
      book.volumeId >= 0 &&
      Number.isSafeInteger(book.chapterId) &&
      book.chapterId >= 0
        ? `s${book.seriesId}-v${book.volumeId}-c${book.chapterId}`
        : null;
    if (slot !== null && bySlot.has(slot)) continue;
    const scopes = `${chapterAllowed ? 'c' : ''}${volumeAllowed ? 'v' : ''}${seriesAllowed ? 's' : ''}`;
    const key = `s${book.seriesId}-v${book.volumeId}-c${book.chapterId}.${scopes}`;
    const resolvedSlot = slot ?? coverSlotKey(key);
    if (resolvedSlot && !bySlot.has(resolvedSlot)) {
      bySlot.set(resolvedSlot, key);
    }
  }
  return bySlot;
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
