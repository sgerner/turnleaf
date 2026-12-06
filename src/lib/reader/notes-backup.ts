import { t } from '../i18n/index.svelte';
import {
  extractNormalizedWorkIsbn,
  hasConflictingWorkChapterKeys,
  hasSameWorkIdentity,
  normalizeWorkChapterKey,
  normalizeWorkIdentityText,
} from '../kavita/work-identity';
import {
  MAX_ANNOTATIONS,
  parseStoredAnnotationItems,
  parseStoredAnnotations,
  type StoredAnnotation,
} from './annotation-records';
import {
  hasCustomBookmarkLabel,
  MAX_BOOKMARKS,
  parseBookmarkItems,
  parseBookmarks,
  type StoredReaderLocation,
} from './bookmarks';

export { MAX_ANNOTATIONS, MAX_BOOKMARKS };

export const BOOKMARKS_PREFERENCE_PREFIX = 'readerBookmarks:';
export const ANNOTATIONS_PREFERENCE_PREFIX = 'readerAnnotations:';
export const NOTE_META_PREFERENCE_PREFIX = 'readerNoteMeta:';

export const READING_NOTE_PREFERENCE_PREFIXES = [
  BOOKMARKS_PREFERENCE_PREFIX,
  ANNOTATIONS_PREFERENCE_PREFIX,
  NOTE_META_PREFERENCE_PREFIX,
] as const;

export function readingNotePreferencePrefixesForServer(
  serverId: string,
  prefixes: readonly string[] = READING_NOTE_PREFERENCE_PREFIXES,
): string[] {
  const scopedSuffix = `${serverId}:`;
  return prefixes.map((prefix) => `${prefix}${scopedSuffix}`);
}

export interface PortableBookCoordinates {
  libraryId?: number | null;
  seriesId?: number | null;
  chapterId?: number | null;
  chapterKey?: string | null;
  fileId?: number | null;
}

export interface BookNoteMetadata extends PortableBookCoordinates {
  id: string;
  title: string;
  author: string | null;
  series: string | null;
}

export type StoredBookNoteMetadata = Omit<BookNoteMetadata, 'id'>;

export interface ReadingNotesBookBackup extends PortableBookCoordinates {
  bookId: string;
  title: string;
  author: string | null;
  series: string | null;
  bookmarks: StoredReaderLocation[];
  annotations: StoredAnnotation[];
}

export interface ReadingNotesBackup {
  format: 'turnleaf-reading-notes';
  version: 2;
  serverFingerprint: string;
  exportedAt: string;
  books: ReadingNotesBookBackup[];
}

export interface ReadingNotesServerLibraryInfo {
  id: number;
  name?: string | null | undefined;
  type?: string | number | null | undefined;
}

export interface ReadingNotesServerIdentity {
  accountKey: string | null;
  libraryFingerprint: string;
  libraries?: readonly ReadingNotesServerLibraryInfo[];
}

export interface ParsedBookIdCoordinates {
  serverId: string;
  suffix: string;
  seriesId: number | null;
  chapterId: number | null;
  fileId: number | null;
}

const MAX_BACKUP_CHARACTERS = 5 * 1024 * 1024;
const MAX_BACKUP_BOOKS = 10_000;
const SERVER_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;
const ROTATED_SERVER_ID_PATTERN = /^server_[a-z0-9]+(?:_[a-z0-9]+)*$/;
const BOOK_COORDINATE_SUFFIX_PATTERN = /^(\d+):(\d+)(?::(\d+))?$/;

export const READING_NOTES_BACKUP_PLACEHOLDER = `{"format":"turnleaf-reading-notes","version":2,"serverFingerprint":"${'0'.repeat(64)}","books":[]}`;

export function bookmarksPreferenceKey(bookId: string): string {
  return `${BOOKMARKS_PREFERENCE_PREFIX}${bookId}`;
}

export function annotationsPreferenceKey(bookId: string): string {
  return `${ANNOTATIONS_PREFERENCE_PREFIX}${bookId}`;
}

export function noteMetaPreferenceKey(bookId: string): string {
  return `${NOTE_META_PREFERENCE_PREFIX}${bookId}`;
}

function isValidBookId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 240 &&
    !/[\0\r\n]/.test(value)
  );
}

function parseOptionalCoordinateInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseOptionalChapterKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function buildPortableCoordinateProps(
  source: PortableBookCoordinates | null | undefined,
): PortableBookCoordinates {
  const props: PortableBookCoordinates = {};
  const libraryId = parseOptionalCoordinateInt(source?.libraryId);
  const seriesId = parseOptionalCoordinateInt(source?.seriesId);
  const chapterId = parseOptionalCoordinateInt(source?.chapterId);
  const chapterKey = parseOptionalChapterKey(source?.chapterKey);
  const fileId = parseOptionalCoordinateInt(source?.fileId);
  if (libraryId !== null) props.libraryId = libraryId;
  if (seriesId !== null) props.seriesId = seriesId;
  if (chapterId !== null) props.chapterId = chapterId;
  if (chapterKey !== null) props.chapterKey = chapterKey;
  if (fileId !== null) props.fileId = fileId;
  return props;
}

function mergePortableCoordinates(
  primary: PortableBookCoordinates | null | undefined,
  fallback: PortableBookCoordinates | null | undefined,
): PortableBookCoordinates {
  return buildPortableCoordinateProps({
    libraryId: primary?.libraryId ?? fallback?.libraryId ?? null,
    seriesId: primary?.seriesId ?? fallback?.seriesId ?? null,
    chapterId: primary?.chapterId ?? fallback?.chapterId ?? null,
    chapterKey: primary?.chapterKey ?? fallback?.chapterKey ?? null,
    fileId: primary?.fileId ?? fallback?.fileId ?? null,
  });
}

function hasPortableCoordinates(coords: PortableBookCoordinates): boolean {
  return (
    coords.libraryId != null ||
    coords.seriesId != null ||
    coords.chapterId != null ||
    coords.chapterKey != null ||
    coords.fileId != null
  );
}

export function isRotatableNotesServerId(serverId: string): boolean {
  return serverId === 'primary' || ROTATED_SERVER_ID_PATTERN.test(serverId);
}

export function parseBookIdCoordinates(bookId: string): ParsedBookIdCoordinates | null {
  const colonIndex = bookId.indexOf(':');
  if (colonIndex <= 0 || colonIndex >= bookId.length - 1) return null;
  const serverId = bookId.slice(0, colonIndex);
  const suffix = bookId.slice(colonIndex + 1);
  const strippedSuffix = suffix.replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  const match = BOOK_COORDINATE_SUFFIX_PATTERN.exec(strippedSuffix);
  if (!match) {
    return {
      serverId,
      suffix,
      seriesId: null,
      chapterId: null,
      fileId: null,
    };
  }
  const seriesId = Number(match[1]);
  const chapterId = Number(match[2]);
  const fileId = match[3] !== undefined ? Number(match[3]) : null;
  return {
    serverId,
    suffix,
    seriesId: Number.isSafeInteger(seriesId) ? seriesId : null,
    chapterId: Number.isSafeInteger(chapterId) ? chapterId : null,
    fileId: fileId !== null && Number.isSafeInteger(fileId) ? fileId : null,
  };
}

function getPrefValue(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  key: string,
): string | undefined {
  if (preferences instanceof Map) return preferences.get(key);
  const record = preferences as Record<string, string>;
  return Object.hasOwn(record, key) && typeof record[key] === 'string' ? record[key] : undefined;
}

function prefEntries(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
): Iterable<[string, string]> {
  return preferences instanceof Map
    ? preferences.entries()
    : Object.entries(preferences).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      );
}

export function parseStoredNoteMetadata(raw: string | undefined): StoredBookNoteMetadata | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.title !== 'string' || !record.title.trim()) return null;
    const coordinates = buildPortableCoordinateProps({
      libraryId: parseOptionalCoordinateInt(record.libraryId),
      seriesId: parseOptionalCoordinateInt(record.seriesId),
      chapterId: parseOptionalCoordinateInt(record.chapterId),
      chapterKey: parseOptionalChapterKey(record.chapterKey),
      fileId: parseOptionalCoordinateInt(record.fileId),
    });
    return {
      title: record.title.trim(),
      author:
        typeof record.author === 'string' && record.author.trim() ? record.author.trim() : null,
      series:
        typeof record.series === 'string' && record.series.trim() ? record.series.trim() : null,
      ...coordinates,
    };
  } catch {
    return null;
  }
}

export function mergeNoteMetaPreferenceValue(
  existingRaw: string | undefined,
  incomingRaw: string | undefined,
): string | undefined {
  if (existingRaw === undefined) return incomingRaw;
  if (incomingRaw === undefined) return existingRaw;
  const existing = parseStoredNoteMetadata(existingRaw);
  const incoming = parseStoredNoteMetadata(incomingRaw);
  if (!existing) return incoming ? JSON.stringify(incoming) : existingRaw;
  if (!incoming) return JSON.stringify(existing);
  const coordinates = mergePortableCoordinates(existing, incoming);
  return JSON.stringify({
    title: existing.title || incoming.title,
    author: existing.author ?? incoming.author ?? null,
    series: existing.series ?? incoming.series ?? null,
    ...coordinates,
  });
}

function capBookmarks(items: readonly StoredReaderLocation[]): StoredReaderLocation[] {
  const sortedNewestFirst = [...items].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  if (sortedNewestFirst.length <= MAX_BOOKMARKS) return sortedNewestFirst;
  const prioritized = [...sortedNewestFirst].sort((a, b) => {
    const customDiff = Number(hasCustomBookmarkLabel(b)) - Number(hasCustomBookmarkLabel(a));
    if (customDiff !== 0) return customDiff;
    return b.savedAt.localeCompare(a.savedAt);
  });
  return prioritized.slice(0, MAX_BOOKMARKS).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

function hasUserAnnotationNote(item: StoredAnnotation): boolean {
  return item.note.trim().length > 0;
}

function capAnnotations(items: readonly StoredAnnotation[]): StoredAnnotation[] {
  const sortedChronological = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (sortedChronological.length <= MAX_ANNOTATIONS) return sortedChronological;
  const prioritized = [...sortedChronological].sort((a, b) => {
    const noteDiff = Number(hasUserAnnotationNote(b)) - Number(hasUserAnnotationNote(a));
    if (noteDiff !== 0) return noteDiff;
    return b.createdAt.localeCompare(a.createdAt);
  });
  return prioritized
    .slice(0, MAX_ANNOTATIONS)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function hasSavedNotesInPreferences(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  bookId: string,
): boolean {
  const rawBookmarks = getPrefValue(preferences, bookmarksPreferenceKey(bookId));
  if (rawBookmarks && rawBookmarks.trim() !== '[]' && parseBookmarks(rawBookmarks).length > 0) {
    return true;
  }
  const rawAnnotations = getPrefValue(preferences, annotationsPreferenceKey(bookId));
  return Boolean(
    rawAnnotations &&
    rawAnnotations.trim() !== '[]' &&
    parseStoredAnnotations(rawAnnotations).length > 0,
  );
}

export function candidateReadingNoteBookIds(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  serverId?: string,
): Set<string> {
  const bookIdPrefix = serverId === undefined ? null : `${serverId}:`;
  const candidates = new Set<string>();
  for (const [key, raw] of prefEntries(preferences)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[]') continue;
    let bookId: string | null = null;
    if (key.startsWith(BOOKMARKS_PREFERENCE_PREFIX)) {
      bookId = key.slice(BOOKMARKS_PREFERENCE_PREFIX.length);
    } else if (key.startsWith(ANNOTATIONS_PREFERENCE_PREFIX)) {
      bookId = key.slice(ANNOTATIONS_PREFERENCE_PREFIX.length);
    }
    if (bookId && (bookIdPrefix === null || bookId.startsWith(bookIdPrefix))) {
      candidates.add(bookId);
    }
  }
  return candidates;
}

export function bookIdsWithSavedNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  serverId?: string,
): Set<string> {
  const candidates = candidateReadingNoteBookIds(preferences, serverId);
  return new Set(
    [...candidates].filter((bookId) => hasSavedNotesInPreferences(preferences, bookId)),
  );
}

export function collectLibraryReadingNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  knownBooks: readonly BookNoteMetadata[],
  serverId?: string,
): ReadingNotesBookBackup[] {
  const parsedCandidates: Array<{
    bookId: string;
    bookmarks: StoredReaderLocation[];
    annotations: StoredAnnotation[];
  }> = [];
  const matchedIds = new Set<string>();
  for (const bookId of candidateReadingNoteBookIds(preferences, serverId)) {
    const rawBookmarks = getPrefValue(preferences, bookmarksPreferenceKey(bookId));
    const bookmarks =
      rawBookmarks && rawBookmarks.trim() !== '[]' ? parseBookmarks(rawBookmarks) : [];
    const rawAnnotations = getPrefValue(preferences, annotationsPreferenceKey(bookId));
    const annotations =
      rawAnnotations && rawAnnotations.trim() !== '[]'
        ? parseStoredAnnotations(rawAnnotations)
        : [];
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    parsedCandidates.push({ bookId, bookmarks, annotations });
    matchedIds.add(bookId);
  }
  if (parsedCandidates.length === 0) return [];

  const metadataById = new Map<string, BookNoteMetadata>();
  for (const book of knownBooks) {
    if (matchedIds.has(book.id)) {
      metadataById.set(book.id, book);
    }
  }

  const items: ReadingNotesBookBackup[] = [];
  for (const {
    bookId,
    bookmarks: parsedBookmarks,
    annotations: parsedAnnotations,
  } of parsedCandidates) {
    const bookmarks = capBookmarks(parsedBookmarks);
    const annotations = capAnnotations(parsedAnnotations);
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    const known = metadataById.get(bookId);
    const saved =
      !known || !known.title || known.author == null || known.series == null
        ? parseStoredNoteMetadata(getPrefValue(preferences, noteMetaPreferenceKey(bookId)))
        : null;
    const coordinates = mergePortableCoordinates(known, saved);
    items.push({
      bookId,
      title: known?.title || saved?.title || bookId,
      author: known?.author ?? saved?.author ?? null,
      series: known?.series ?? saved?.series ?? null,
      ...coordinates,
      bookmarks,
      annotations,
    });
  }
  return items.sort((a, b) => a.title.localeCompare(b.title) || a.bookId.localeCompare(b.bookId));
}

export function serializeReadingNotesBackup(
  books: readonly ReadingNotesBookBackup[],
  serverFingerprint: string,
  exportedAt = new Date().toISOString(),
): string {
  if (!SERVER_FINGERPRINT_PATTERN.test(serverFingerprint)) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  const payload: ReadingNotesBackup = {
    format: 'turnleaf-reading-notes',
    version: 2,
    serverFingerprint,
    exportedAt,
    books: [...books],
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (serialized.length > MAX_BACKUP_CHARACTERS) {
    throw new Error(t('notesBackup.error.tooLarge'));
  }
  return serialized;
}

export function parseReadingNotesBackup(raw: string): ReadingNotesBackup {
  if (raw.length > MAX_BACKUP_CHARACTERS) throw new Error(t('notesBackup.error.tooLarge'));
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(t('notesBackup.error.invalidJson'));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('notesBackup.error.notObject'));
  }

  const root = parsed as Record<string, unknown>;
  if (root.format !== 'turnleaf-reading-notes' || root.version !== 2) {
    throw new Error(t('notesBackup.error.unsupportedFormat'));
  }
  if (
    typeof root.serverFingerprint !== 'string' ||
    !SERVER_FINGERPRINT_PATTERN.test(root.serverFingerprint)
  ) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  if (!Array.isArray(root.books)) throw new Error(t('notesBackup.error.missingBooks'));
  if (root.books.length > MAX_BACKUP_BOOKS) throw new Error(t('notesBackup.error.tooManyBooks'));

  const byId = new Map<string, ReadingNotesBookBackup>();
  for (const value of root.books) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(t('notesBackup.error.invalidBookEntry'));
    }
    const entry = value as Record<string, unknown>;
    if (!isValidBookId(entry.bookId)) throw new Error(t('notesBackup.error.invalidBookId'));
    const bookId = entry.bookId.trim();
    if (entry.bookmarks !== undefined && !Array.isArray(entry.bookmarks)) {
      throw new Error(t('notesBackup.error.bookmarksNotArray', { bookId }));
    }
    if (entry.annotations !== undefined && !Array.isArray(entry.annotations)) {
      throw new Error(t('notesBackup.error.annotationsNotArray', { bookId }));
    }
    if ((entry.bookmarks?.length ?? 0) > MAX_BOOKMARKS) {
      throw new Error(t('notesBackup.error.tooManyBookmarks', { bookId }));
    }
    if ((entry.annotations?.length ?? 0) > MAX_ANNOTATIONS) {
      throw new Error(t('notesBackup.error.tooManyAnnotations', { bookId }));
    }

    const bookmarks = entry.bookmarks ? capBookmarks(parseBookmarkItems(entry.bookmarks)) : [];
    const annotations = entry.annotations
      ? capAnnotations(parseStoredAnnotationItems(entry.annotations))
      : [];
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    const title =
      typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : bookId;
    const author =
      typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : null;
    const series =
      typeof entry.series === 'string' && entry.series.trim() ? entry.series.trim() : null;
    const coordinates = buildPortableCoordinateProps({
      libraryId: parseOptionalCoordinateInt(entry.libraryId),
      seriesId: parseOptionalCoordinateInt(entry.seriesId),
      chapterId: parseOptionalCoordinateInt(entry.chapterId),
      chapterKey: parseOptionalChapterKey(entry.chapterKey),
      fileId: parseOptionalCoordinateInt(entry.fileId),
    });
    const existing = byId.get(bookId);
    byId.set(
      bookId,
      existing
        ? {
            bookId,
            title: existing.title !== bookId ? existing.title : title,
            author: existing.author ?? author,
            series: existing.series ?? series,
            ...mergePortableCoordinates(existing, coordinates),
            bookmarks: mergeBookmarks(existing.bookmarks, bookmarks),
            annotations: mergeAnnotations(existing.annotations, annotations),
          }
        : {
            bookId,
            title,
            author,
            series,
            ...coordinates,
            bookmarks,
            annotations,
          },
    );
  }

  return {
    format: 'turnleaf-reading-notes',
    version: 2,
    serverFingerprint: root.serverFingerprint,
    exportedAt:
      typeof root.exportedAt === 'string' && root.exportedAt.trim()
        ? root.exportedAt
        : new Date().toISOString(),
    books: [...byId.values()],
  };
}

interface EnrichedCatalogCandidate {
  id: string;
  title: string;
  author: string | null;
  series: string | null;
  libraryId: number | null;
  seriesId: number | null;
  chapterId: number | null;
  chapterKey: string | null;
  fileId: number | null;
}

interface EligibleBackupBookEntry {
  book: ReadingNotesBookBackup;
  sameNamespace: boolean;
  rewrittenBookId: string;
  hasSemanticTitle: boolean;
  libraryId: number | null;
  seriesId: number | null;
  chapterId: number | null;
  chapterKey: string | null;
  fileId: number | null;
}

function allocateUnoccupiedStagedBookId(baseId: string, occupiedIds: Set<string>): string {
  const rootId = baseId.replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  let candidate = `${rootId}:staged`;
  let suffix = 2;
  while (occupiedIds.has(candidate)) {
    candidate = `${rootId}:staged-${suffix}`;
    suffix += 1;
  }
  occupiedIds.add(candidate);
  return candidate;
}

function enrichCatalogCandidate(book: BookNoteMetadata): EnrichedCatalogCandidate {
  const parsed = parseBookIdCoordinates(book.id);
  return {
    id: book.id,
    title: book.title,
    author: book.author,
    series: book.series,
    libraryId: parseOptionalCoordinateInt(book.libraryId),
    seriesId: parseOptionalCoordinateInt(book.seriesId) ?? parsed?.seriesId ?? null,
    chapterId: parseOptionalCoordinateInt(book.chapterId) ?? parsed?.chapterId ?? null,
    chapterKey: parseOptionalChapterKey(book.chapterKey),
    fileId: parseOptionalCoordinateInt(book.fileId) ?? parsed?.fileId ?? null,
  };
}

function mergeResolvedBackupBook(
  byBookId: Map<string, ReadingNotesBookBackup>,
  targetBookId: string,
  entry: EligibleBackupBookEntry,
  matchedCatalog?: EnrichedCatalogCandidate,
): void {
  const coordinates = matchedCatalog
    ? hasPortableCoordinates(entry.book)
      ? mergePortableCoordinates(matchedCatalog, entry.book)
      : {}
    : mergePortableCoordinates(
        {
          libraryId: entry.libraryId,
          seriesId: entry.seriesId,
          chapterId: entry.chapterId,
          chapterKey: entry.chapterKey,
          fileId: entry.fileId,
        },
        entry.book,
      );
  const resolvedTitle =
    matchedCatalog?.title || (entry.hasSemanticTitle ? entry.book.title : targetBookId);
  const resolvedAuthor = matchedCatalog?.author ?? entry.book.author;
  const resolvedSeries = matchedCatalog?.series ?? entry.book.series;
  const previous = byBookId.get(targetBookId);
  byBookId.set(
    targetBookId,
    previous
      ? {
          bookId: targetBookId,
          title: previous.title !== targetBookId ? previous.title : resolvedTitle,
          author: previous.author ?? resolvedAuthor,
          series: previous.series ?? resolvedSeries,
          ...mergePortableCoordinates(previous, coordinates),
          bookmarks: mergeBookmarks(previous.bookmarks, entry.book.bookmarks),
          annotations: mergeAnnotations(previous.annotations, entry.book.annotations),
        }
      : {
          bookId: targetBookId,
          title: resolvedTitle,
          author: resolvedAuthor,
          series: resolvedSeries,
          ...coordinates,
          bookmarks: [...entry.book.bookmarks],
          annotations: [...entry.book.annotations],
        },
  );
}

export function filterReadingNotesBackupForServer(
  backup: ReadingNotesBackup,
  serverId: string,
  knownBooks?: readonly BookNoteMetadata[],
): ReadingNotesBackup {
  const bookIdPrefix = `${serverId}:`;
  const eligible: EligibleBackupBookEntry[] = [];

  for (const book of backup.books) {
    const parsed = parseBookIdCoordinates(book.bookId);
    if (!parsed) {
      if (!book.bookId.startsWith(bookIdPrefix)) continue;
      eligible.push({
        book,
        sameNamespace: true,
        rewrittenBookId: book.bookId,
        hasSemanticTitle: Boolean(book.title.trim() && book.title.trim() !== book.bookId),
        libraryId: parseOptionalCoordinateInt(book.libraryId),
        seriesId: parseOptionalCoordinateInt(book.seriesId),
        chapterId: parseOptionalCoordinateInt(book.chapterId),
        chapterKey: parseOptionalChapterKey(book.chapterKey),
        fileId: parseOptionalCoordinateInt(book.fileId),
      });
      continue;
    }

    const sameNamespace = parsed.serverId === serverId;
    const canRotateNamespace =
      !sameNamespace &&
      isRotatableNotesServerId(parsed.serverId) &&
      isRotatableNotesServerId(serverId);
    if (!sameNamespace && !canRotateNamespace) continue;

    const rewrittenBookId = sameNamespace ? book.bookId : `${serverId}:${parsed.suffix}`;
    const trimmedTitle = book.title.trim();
    const hasSemanticTitle = Boolean(
      trimmedTitle &&
      trimmedTitle !== book.bookId &&
      trimmedTitle !== rewrittenBookId &&
      trimmedTitle !== `Book ${parsed.chapterId ?? ''}`,
    );
    eligible.push({
      book,
      sameNamespace,
      rewrittenBookId,
      hasSemanticTitle,
      libraryId: parseOptionalCoordinateInt(book.libraryId),
      seriesId: parseOptionalCoordinateInt(book.seriesId) ?? parsed.seriesId,
      chapterId: parseOptionalCoordinateInt(book.chapterId) ?? parsed.chapterId,
      chapterKey: parseOptionalChapterKey(book.chapterKey),
      fileId: parseOptionalCoordinateInt(book.fileId) ?? parsed.fileId,
    });
  }

  if (eligible.length === 0) {
    return { ...backup, books: [] };
  }

  const catalogBooks = (knownBooks ?? [])
    .filter((candidate) => !candidate.id.includes(':') || candidate.id.startsWith(bookIdPrefix))
    .map(enrichCatalogCandidate);

  if (catalogBooks.length === 0) {
    const stagedByBookId = new Map<string, ReadingNotesBookBackup>();
    for (const entry of eligible) {
      if (entry.sameNamespace) {
        const existing = stagedByBookId.get(entry.rewrittenBookId);
        stagedByBookId.set(
          entry.rewrittenBookId,
          existing
            ? {
                ...existing,
                ...mergePortableCoordinates(existing, entry.book),
                bookmarks: mergeBookmarks(existing.bookmarks, entry.book.bookmarks),
                annotations: mergeAnnotations(existing.annotations, entry.book.annotations),
              }
            : entry.book,
        );
      } else {
        mergeResolvedBackupBook(stagedByBookId, entry.rewrittenBookId, entry);
      }
    }
    return { ...backup, books: [...stagedByBookId.values()] };
  }

  const catalogById = new Map(catalogBooks.map((candidate) => [candidate.id, candidate]));
  const claimedCatalogIds = new Set<string>();
  const resolvedTargets = new Map<EligibleBackupBookEntry, EnrichedCatalogCandidate>();

  const matchesWorkWhenSemantic = (
    entry: EligibleBackupBookEntry,
    candidate: EnrichedCatalogCandidate,
  ): boolean => {
    if (!entry.hasSemanticTitle) return true;
    return (
      hasSameWorkIdentity(
        {
          title: entry.book.title,
          author: entry.book.author,
          series: entry.book.series,
          chapterKey: entry.chapterKey,
        },
        candidate,
      ) && !hasConflictingWorkChapterKeys(entry.chapterKey, candidate.chapterKey)
    );
  };

  // Pass 1: Exact target ID or exact file/chapter coordinates.
  for (const entry of eligible) {
    const exact = catalogById.get(entry.rewrittenBookId);
    if (exact && !claimedCatalogIds.has(exact.id) && matchesWorkWhenSemantic(entry, exact)) {
      claimedCatalogIds.add(exact.id);
      resolvedTargets.set(entry, exact);
      continue;
    }

    if (entry.fileId !== null) {
      const fileMatches = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) &&
          candidate.fileId === entry.fileId &&
          matchesWorkWhenSemantic(entry, candidate),
      );
      if (fileMatches.length === 1) {
        const matched = fileMatches[0]!;
        claimedCatalogIds.add(matched.id);
        resolvedTargets.set(entry, matched);
        continue;
      }
    }

    if (entry.seriesId !== null && entry.chapterId !== null) {
      const coordMatches = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) &&
          candidate.seriesId === entry.seriesId &&
          candidate.chapterId === entry.chapterId &&
          (entry.libraryId === null ||
            candidate.libraryId === null ||
            candidate.libraryId === entry.libraryId) &&
          matchesWorkWhenSemantic(entry, candidate),
      );
      if (coordMatches.length === 1) {
        const matched = coordMatches[0]!;
        claimedCatalogIds.add(matched.id);
        resolvedTargets.set(entry, matched);
      }
    }
  }

  // Pass 2: Unambiguous ISBN, chapterKey, or same-series work identity.
  for (const entry of eligible) {
    if (resolvedTargets.has(entry)) continue;
    const entryIsbn = extractNormalizedWorkIsbn(entry.chapterKey);
    if (entryIsbn) {
      const isbnMatches = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) &&
          extractNormalizedWorkIsbn(candidate.chapterKey) === entryIsbn,
      );
      if (isbnMatches.length === 1) {
        const matched = isbnMatches[0]!;
        claimedCatalogIds.add(matched.id);
        resolvedTargets.set(entry, matched);
        continue;
      }
    }

    const normalizedKey = normalizeWorkChapterKey(entry.chapterKey);
    if (normalizedKey && !normalizedKey.startsWith('isbn:')) {
      const keyMatches = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) &&
          normalizeWorkChapterKey(candidate.chapterKey) === normalizedKey &&
          matchesWorkWhenSemantic(entry, candidate),
      );
      if (keyMatches.length === 1) {
        const matched = keyMatches[0]!;
        claimedCatalogIds.add(matched.id);
        resolvedTargets.set(entry, matched);
        continue;
      }
    }

    if (entry.seriesId !== null && entry.hasSemanticTitle) {
      const sameSeriesMatches = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) &&
          candidate.seriesId === entry.seriesId &&
          matchesWorkWhenSemantic(entry, candidate),
      );
      if (sameSeriesMatches.length === 1) {
        const matched = sameSeriesMatches[0]!;
        claimedCatalogIds.add(matched.id);
        resolvedTargets.set(entry, matched);
      }
    }
  }

  // Pass 3: Cross-series work identity with guardrail skipping ambiguous title matches
  // when seriesId, chapterId, and chapterKey all differ.
  const remaining = eligible.filter((entry) => !resolvedTargets.has(entry));
  const remainingTitleCounts = new Map<string, number>();
  for (const entry of remaining) {
    if (!entry.hasSemanticTitle) continue;
    const normalizedTitle = normalizeWorkIdentityText(entry.book.title);
    if (normalizedTitle) {
      remainingTitleCounts.set(
        normalizedTitle,
        (remainingTitleCounts.get(normalizedTitle) ?? 0) + 1,
      );
    }
  }

  const occupiedIds = new Set<string>(catalogBooks.map((candidate) => candidate.id));
  const resolvedByBookId = new Map<string, ReadingNotesBookBackup>();

  for (const entry of eligible) {
    const matched = resolvedTargets.get(entry);
    if (matched) {
      mergeResolvedBackupBook(resolvedByBookId, matched.id, entry, matched);
      continue;
    }

    if (entry.hasSemanticTitle) {
      const normalizedTitle = normalizeWorkIdentityText(entry.book.title);
      const allSameTitleCatalog = normalizedTitle
        ? catalogBooks.filter(
            (candidate) => normalizeWorkIdentityText(candidate.title) === normalizedTitle,
          )
        : [];
      const compatibleCatalog = catalogBooks.filter(
        (candidate) =>
          !claimedCatalogIds.has(candidate.id) && matchesWorkWhenSemantic(entry, candidate),
      );
      const duplicateBackupTitleCount = normalizedTitle
        ? (remainingTitleCounts.get(normalizedTitle) ?? 0)
        : 0;

      if (
        compatibleCatalog.length === 1 &&
        allSameTitleCatalog.length === 1 &&
        duplicateBackupTitleCount === 1
      ) {
        const uniqueMatch = compatibleCatalog[0]!;
        claimedCatalogIds.add(uniqueMatch.id);
        mergeResolvedBackupBook(resolvedByBookId, uniqueMatch.id, entry, uniqueMatch);
        continue;
      }

      // Guardrail: skip ambiguous or conflicting title matches when seriesId, chapterId,
      // and chapterKey all differ.
      if (
        compatibleCatalog.length > 1 ||
        allSameTitleCatalog.length > 1 ||
        duplicateBackupTitleCount > 1 ||
        (allSameTitleCatalog.length === 1 && compatibleCatalog.length === 0)
      ) {
        continue;
      }
    }

    const stageBookId = catalogById.has(entry.rewrittenBookId)
      ? allocateUnoccupiedStagedBookId(entry.rewrittenBookId, occupiedIds)
      : entry.rewrittenBookId;
    occupiedIds.add(stageBookId);
    mergeResolvedBackupBook(resolvedByBookId, stageBookId, entry);
  }

  return {
    ...backup,
    books: [...resolvedByBookId.values()],
  };
}

function normalizeNotesBackupServerUrls(baseUrl: string): {
  normalizedUrl: string;
  normalizedOrigin: string;
} {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return {
      normalizedUrl: url.href.replace(/\/+$/, ''),
      normalizedOrigin: url.origin,
    };
  } catch {
    throw new Error(t('notesBackup.error.serverIdentityUnavailable'));
  }
}

async function sha256Hex(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error(t('notesBackup.error.serverIdentityUnavailable'));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function formatLegacyLibrarySignature(library: ReadingNotesServerLibraryInfo): string {
  const normalizedName = (library.name ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return `${library.id}:${library.type ?? 'unknown'}:${normalizedName}`;
}

function collectLegacySubsetLibraryFingerprints(
  libraries: readonly ReadingNotesServerLibraryInfo[],
): string[] {
  if (libraries.length <= 1) return [];
  const signatures = libraries.map(formatLegacyLibrarySignature);
  const fingerprints = new Set<string>();
  if (signatures.length <= 8) {
    const totalMasks = 1 << signatures.length;
    for (let mask = 1; mask < totalMasks - 1; mask += 1) {
      const subset: string[] = [];
      for (let index = 0; index < signatures.length; index += 1) {
        if ((mask & (1 << index)) !== 0) subset.push(signatures[index]!);
      }
      fingerprints.add(subset.sort().join('|'));
    }
    return [...fingerprints];
  }
  for (let index = 0; index < signatures.length; index += 1) {
    fingerprints.add(signatures[index]!);
    const withoutOne = signatures.filter((_, candidateIndex) => candidateIndex !== index).sort();
    fingerprints.add(withoutOne.join('|'));
  }
  return [...fingerprints];
}

export async function createReadingNotesServerFingerprint(
  baseUrl: string,
  identity?: { accountKey: string | null; libraryFingerprint: string },
): Promise<string> {
  const { normalizedUrl } = normalizeNotesBackupServerUrls(baseUrl);
  const trimmedAccountKey = identity?.accountKey?.trim() ?? '';
  const trimmedLibraryFingerprint = identity?.libraryFingerprint.trim() ?? '';
  const identityValue = trimmedAccountKey
    ? `account\0${trimmedAccountKey}`
    : trimmedLibraryFingerprint
      ? `account-libraries\0\0${trimmedLibraryFingerprint}`
      : `url\0${normalizedUrl}`;
  return sha256Hex(identityValue);
}

export async function matchesReadingNotesServerFingerprint(
  backupFingerprint: string,
  baseUrl: string,
  identity?: ReadingNotesServerIdentity,
): Promise<boolean> {
  if (!SERVER_FINGERPRINT_PATTERN.test(backupFingerprint)) return false;
  const { normalizedUrl, normalizedOrigin } = normalizeNotesBackupServerUrls(baseUrl);
  const trimmedAccountKey = identity?.accountKey?.trim() ?? '';
  const trimmedLibraryFingerprint = identity?.libraryFingerprint.trim() ?? '';
  const candidatePreimages = new Set<string>();

  if (trimmedAccountKey) {
    candidatePreimages.add(`account\0${trimmedAccountKey}`);
    if (trimmedLibraryFingerprint) {
      candidatePreimages.add(
        `account-libraries\0${trimmedAccountKey}\0${trimmedLibraryFingerprint}`,
      );
      candidatePreimages.add(`account-libraries\0\0${trimmedLibraryFingerprint}`);
    }
    if (identity?.libraries && identity.libraries.length > 0) {
      const fullFromLibraries = [...identity.libraries]
        .map(formatLegacyLibrarySignature)
        .sort()
        .join('|');
      if (fullFromLibraries) {
        candidatePreimages.add(`account-libraries\0${trimmedAccountKey}\0${fullFromLibraries}`);
        candidatePreimages.add(`account-libraries\0\0${fullFromLibraries}`);
      }
      for (const subsetFingerprint of collectLegacySubsetLibraryFingerprints(identity.libraries)) {
        candidatePreimages.add(`account-libraries\0${trimmedAccountKey}\0${subsetFingerprint}`);
        candidatePreimages.add(`account-libraries\0\0${subsetFingerprint}`);
      }
    }
  } else if (trimmedLibraryFingerprint) {
    candidatePreimages.add(`account-libraries\0\0${trimmedLibraryFingerprint}`);
  }

  candidatePreimages.add(`url\0${normalizedUrl}`);
  candidatePreimages.add(`url\0${normalizedOrigin}`);

  for (const preimage of candidatePreimages) {
    if ((await sha256Hex(preimage)) === backupFingerprint) {
      return true;
    }
  }
  return false;
}

export function mergeBookmarks(
  existing: readonly StoredReaderLocation[],
  incoming: readonly StoredReaderLocation[],
): StoredReaderLocation[] {
  const merged = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    const previous = merged.get(item.id);
    if (!previous) {
      merged.set(item.id, item);
      continue;
    }
    if (!hasCustomBookmarkLabel(previous) && hasCustomBookmarkLabel(item)) {
      merged.set(item.id, { ...previous, label: item.label });
    }
  }
  return capBookmarks([...merged.values()]);
}

export function mergeAnnotations(
  existing: readonly StoredAnnotation[],
  incoming: readonly StoredAnnotation[],
): StoredAnnotation[] {
  const byCfi = new Map(existing.map((item) => [item.cfi, item]));
  for (const item of incoming) {
    const previous = byCfi.get(item.cfi);
    if (!previous) {
      byCfi.set(item.cfi, item);
      continue;
    }
    const href = previous.href ?? item.href;
    const chapter = previous.chapter ?? item.chapter;
    const percentage = previous.percentage ?? item.percentage;
    byCfi.set(item.cfi, {
      ...item,
      ...previous,
      id: previous.id,
      cfi: previous.cfi,
      excerpt: previous.excerpt || item.excerpt,
      note: previous.note.trim() ? previous.note : item.note,
      createdAt: previous.createdAt,
      ...(href === undefined ? {} : { href }),
      ...(chapter === undefined ? {} : { chapter }),
      ...(percentage === undefined ? {} : { percentage }),
    });
  }
  return capAnnotations([...byCfi.values()]);
}

function isSameBookmarkRecord(left: StoredReaderLocation, right: StoredReaderLocation): boolean {
  return (
    left.id === right.id &&
    left.cfi === right.cfi &&
    left.href === right.href &&
    left.percentage === right.percentage &&
    left.label === right.label &&
    left.savedAt === right.savedAt
  );
}

function isSameAnnotationRecord(left: StoredAnnotation, right: StoredAnnotation): boolean {
  return (
    left.id === right.id &&
    left.cfi === right.cfi &&
    left.excerpt === right.excerpt &&
    left.note === right.note &&
    left.createdAt === right.createdAt &&
    left.href === right.href &&
    left.chapter === right.chapter &&
    left.percentage === right.percentage
  );
}

function hasUnchangedRecords<T extends { id: string }>(
  serializedNext: string,
  existingRaw: string | undefined,
  currentItems: readonly T[],
  nextItems: readonly T[],
  isSameRecord: (left: T, right: T) => boolean,
): boolean {
  if (existingRaw === undefined) return false;
  if (serializedNext === existingRaw) return true;
  if (currentItems.length !== nextItems.length) return false;
  if (JSON.stringify(currentItems) !== existingRaw) return false;
  const currentById = new Map(currentItems.map((item) => [item.id, item]));
  if (currentById.size !== nextItems.length) return false;
  return nextItems.every((item) => {
    const current = currentById.get(item.id);
    return current !== undefined && isSameRecord(current, item);
  });
}

export function buildRestorePreferencesUpdate(
  backup: ReadingNotesBackup,
  existingPreferences: ReadonlyMap<string, string> | Record<string, string>,
): { updates: Map<string, string>; restoredBookCount: number } {
  const updates = new Map<string, string>();
  let restoredBookCount = 0;
  for (const book of backup.books) {
    const bookmarksKey = bookmarksPreferenceKey(book.bookId);
    const annotationsKey = annotationsPreferenceKey(book.bookId);
    const existingBookmarksRaw = getPrefValue(existingPreferences, bookmarksKey);
    const existingAnnotationsRaw = getPrefValue(existingPreferences, annotationsKey);
    const currentBookmarks = parseBookmarks(existingBookmarksRaw ?? null);
    const currentAnnotations = parseStoredAnnotations(existingAnnotationsRaw ?? null);
    const bookmarks = mergeBookmarks(currentBookmarks, book.bookmarks);
    const annotations = mergeAnnotations(currentAnnotations, book.annotations);
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    restoredBookCount += 1;
    if (bookmarks.length > 0) {
      const serializedBookmarks = JSON.stringify(bookmarks);
      if (
        !hasUnchangedRecords(
          serializedBookmarks,
          existingBookmarksRaw,
          currentBookmarks,
          bookmarks,
          isSameBookmarkRecord,
        )
      ) {
        updates.set(bookmarksKey, serializedBookmarks);
      }
    }
    if (annotations.length > 0) {
      const serializedAnnotations = JSON.stringify(annotations);
      if (
        !hasUnchangedRecords(
          serializedAnnotations,
          existingAnnotationsRaw,
          currentAnnotations,
          annotations,
          isSameAnnotationRecord,
        )
      ) {
        updates.set(annotationsKey, serializedAnnotations);
      }
    }

    const noteMetaKey = noteMetaPreferenceKey(book.bookId);
    const existingMetaRaw = getPrefValue(existingPreferences, noteMetaKey);
    const currentMeta = parseStoredNoteMetadata(existingMetaRaw);
    const coordinates = mergePortableCoordinates(currentMeta, book);
    const meta: StoredBookNoteMetadata = {
      title: currentMeta?.title ?? book.title,
      author: currentMeta?.author ?? book.author,
      series: currentMeta?.series ?? book.series,
      ...coordinates,
    };
    if (
      (meta.title && meta.title !== book.bookId) ||
      meta.author ||
      meta.series ||
      hasPortableCoordinates(coordinates)
    ) {
      const serializedMeta = JSON.stringify(meta);
      const metaUnchanged =
        serializedMeta === existingMetaRaw ||
        (currentMeta !== null &&
          currentMeta.title === meta.title &&
          currentMeta.author === meta.author &&
          currentMeta.series === meta.series &&
          (currentMeta.libraryId ?? null) === (meta.libraryId ?? null) &&
          (currentMeta.seriesId ?? null) === (meta.seriesId ?? null) &&
          (currentMeta.chapterId ?? null) === (meta.chapterId ?? null) &&
          (currentMeta.chapterKey ?? null) === (meta.chapterKey ?? null) &&
          (currentMeta.fileId ?? null) === (meta.fileId ?? null));
      if (!metaUnchanged) {
        updates.set(noteMetaKey, serializedMeta);
      }
    }
  }
  return { updates, restoredBookCount };
}

export async function copyTextWithExecFallback(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the readonly field fallback.
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
  }
}
