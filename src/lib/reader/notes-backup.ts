import { t } from '../i18n/index.svelte';
import {
  MAX_ANNOTATIONS,
  parseStoredAnnotations,
  type StoredAnnotation,
} from './annotation-records';
import { MAX_BOOKMARKS, parseBookmarks, type StoredReaderLocation } from './bookmarks';

export const BOOKMARKS_PREFERENCE_PREFIX = 'readerBookmarks:';
export const ANNOTATIONS_PREFERENCE_PREFIX = 'readerAnnotations:';
export const NOTE_META_PREFERENCE_PREFIX = 'readerNoteMeta:';

export const READING_NOTE_PREFERENCE_PREFIXES = [
  BOOKMARKS_PREFERENCE_PREFIX,
  ANNOTATIONS_PREFERENCE_PREFIX,
  NOTE_META_PREFERENCE_PREFIX,
] as const;

export interface BookNoteMetadata {
  id: string;
  title: string;
  author: string | null;
  series: string | null;
}

export interface ReadingNotesBookBackup {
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

const MAX_BACKUP_CHARACTERS = 5 * 1024 * 1024;
const MAX_BACKUP_BOOKS = 10_000;
const SERVER_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;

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

function getPrefValue(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  key: string,
): string | undefined {
  if (preferences instanceof Map) return preferences.get(key);
  const record = preferences as Record<string, string>;
  return typeof record[key] === 'string' ? record[key] : undefined;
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

function parseNoteMeta(raw: string | undefined): Omit<BookNoteMetadata, 'id'> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.title !== 'string' || !record.title.trim()) return null;
    return {
      title: record.title.trim(),
      author:
        typeof record.author === 'string' && record.author.trim() ? record.author.trim() : null,
      series:
        typeof record.series === 'string' && record.series.trim() ? record.series.trim() : null,
    };
  } catch {
    return null;
  }
}

export function hasSavedNotesInPreferences(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  bookId: string,
): boolean {
  return (
    parseBookmarks(getPrefValue(preferences, bookmarksPreferenceKey(bookId)) ?? null).length > 0 ||
    parseStoredAnnotations(getPrefValue(preferences, annotationsPreferenceKey(bookId)) ?? null)
      .length > 0
  );
}

export function bookIdsWithSavedNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
): Set<string> {
  const candidates = new Set<string>();
  for (const [key] of prefEntries(preferences)) {
    if (key.startsWith(BOOKMARKS_PREFERENCE_PREFIX)) {
      candidates.add(key.slice(BOOKMARKS_PREFERENCE_PREFIX.length));
    } else if (key.startsWith(ANNOTATIONS_PREFERENCE_PREFIX)) {
      candidates.add(key.slice(ANNOTATIONS_PREFERENCE_PREFIX.length));
    }
  }
  return new Set(
    [...candidates].filter((bookId) => hasSavedNotesInPreferences(preferences, bookId)),
  );
}

export function collectLibraryReadingNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  knownBooks: readonly BookNoteMetadata[],
  serverId?: string,
): ReadingNotesBookBackup[] {
  const metadataById = new Map(knownBooks.map((book) => [book.id, book]));
  const items: ReadingNotesBookBackup[] = [];
  for (const bookId of bookIdsWithSavedNotes(preferences)) {
    if (serverId !== undefined && !bookId.startsWith(`${serverId}:`)) continue;
    const bookmarks = parseBookmarks(
      getPrefValue(preferences, bookmarksPreferenceKey(bookId)) ?? null,
    );
    const annotations = parseStoredAnnotations(
      getPrefValue(preferences, annotationsPreferenceKey(bookId)) ?? null,
    );
    const known = metadataById.get(bookId);
    const saved = parseNoteMeta(getPrefValue(preferences, noteMetaPreferenceKey(bookId)));
    items.push({
      bookId,
      title: known?.title || saved?.title || bookId,
      author: known?.author ?? saved?.author ?? null,
      series: known?.series ?? saved?.series ?? null,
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

    const bookmarks = parseBookmarks(JSON.stringify(entry.bookmarks ?? []));
    const annotations = parseStoredAnnotations(JSON.stringify(entry.annotations ?? []));
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    const title =
      typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : bookId;
    const author =
      typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : null;
    const series =
      typeof entry.series === 'string' && entry.series.trim() ? entry.series.trim() : null;
    const existing = byId.get(bookId);
    byId.set(
      bookId,
      existing
        ? {
            bookId,
            title: existing.title !== bookId ? existing.title : title,
            author: existing.author ?? author,
            series: existing.series ?? series,
            bookmarks: mergeBookmarks(existing.bookmarks, bookmarks),
            annotations: mergeAnnotations(existing.annotations, annotations),
          }
        : { bookId, title, author, series, bookmarks, annotations },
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

export interface CatalogBookNoteTarget {
  id: string;
  seriesId?: number | undefined;
  chapterId?: number | undefined;
  fileId?: number | null | undefined;
}

export interface CatalogMatchedNotesBackupResult {
  backup: ReadingNotesBackup;
  matchedBookCount: number;
  skippedBookCount: number;
}

export interface ParsedBackupBookCatalogKey {
  serverId: string;
  suffix: string;
  seriesId: number;
  chapterId: number;
  fileId: number | null;
}

const DIGITS_ONLY_PATTERN = /^\d+$/;

function parseNonNegativeSafeInt(segment: string): number | null {
  if (!DIGITS_ONLY_PATTERN.test(segment)) return null;
  const parsed = Number(segment);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseBackupBookCatalogKey(bookId: string): ParsedBackupBookCatalogKey | null {
  const parts = bookId.trim().split(':');
  if (parts.length < 3) return null;
  const last = parseNonNegativeSafeInt(parts[parts.length - 1]!);
  const secondLast = parseNonNegativeSafeInt(parts[parts.length - 2]!);
  if (last === null || secondLast === null) return null;
  if (parts.length >= 4) {
    const thirdLast = parseNonNegativeSafeInt(parts[parts.length - 3]!);
    if (thirdLast !== null) {
      const serverId = parts.slice(0, -3).join(':');
      if (!serverId) return null;
      return {
        serverId,
        suffix: `${thirdLast}:${secondLast}:${last}`,
        seriesId: thirdLast,
        chapterId: secondLast,
        fileId: last,
      };
    }
  }
  const serverId = parts.slice(0, -2).join(':');
  if (!serverId) return null;
  return {
    serverId,
    suffix: `${secondLast}:${last}`,
    seriesId: secondLast,
    chapterId: last,
    fileId: null,
  };
}

function normalizeCatalogTarget(
  entry: string | CatalogBookNoteTarget,
): CatalogBookNoteTarget | null {
  if (typeof entry === 'string') {
    const id = entry.trim();
    if (!id) return null;
    const parsed = parseBackupBookCatalogKey(id);
    return parsed
      ? {
          id,
          seriesId: parsed.seriesId,
          chapterId: parsed.chapterId,
          fileId: parsed.fileId,
        }
      : { id };
  }
  const id = entry.id.trim();
  if (!id) return null;
  const parsed = parseBackupBookCatalogKey(id);
  return {
    id,
    seriesId: entry.seriesId ?? parsed?.seriesId,
    chapterId: entry.chapterId ?? parsed?.chapterId,
    fileId: entry.fileId !== undefined ? entry.fileId : parsed?.fileId,
  };
}

export function matchReadingNotesBackupToCatalog(
  backup: ReadingNotesBackup,
  serverId: string,
  catalogBooks: Iterable<string | CatalogBookNoteTarget>,
): CatalogMatchedNotesBackupResult {
  const catalogById = new Map<string, CatalogBookNoteTarget>();
  const singleByChapterFile = new Map<string, string | null>();
  for (const rawTarget of catalogBooks) {
    const target = normalizeCatalogTarget(rawTarget);
    if (!target) continue;
    catalogById.set(target.id, target);
    if (
      target.seriesId !== undefined &&
      target.chapterId !== undefined &&
      target.fileId !== undefined &&
      target.fileId !== null
    ) {
      const fileKey = `${target.seriesId}:${target.chapterId}:${target.fileId}`;
      singleByChapterFile.set(fileKey, singleByChapterFile.has(fileKey) ? null : target.id);
    }
  }

  const mergedByTargetId = new Map<string, ReadingNotesBookBackup>();
  let skippedBookCount = 0;

  for (const book of backup.books) {
    let resolvedBookId: string | null = null;
    if (catalogById.has(book.bookId)) {
      resolvedBookId = book.bookId;
    } else {
      const parsed = parseBackupBookCatalogKey(book.bookId);
      if (parsed) {
        const directCandidate = `${serverId}:${parsed.suffix}`;
        if (catalogById.has(directCandidate)) {
          resolvedBookId = directCandidate;
        } else if (parsed.fileId !== null) {
          resolvedBookId = singleByChapterFile.get(parsed.suffix) ?? null;
        }
      }
    }

    if (!resolvedBookId) {
      skippedBookCount += 1;
      continue;
    }

    const existing = mergedByTargetId.get(resolvedBookId);
    const normalizedTitle = book.title === book.bookId ? resolvedBookId : book.title;
    mergedByTargetId.set(
      resolvedBookId,
      existing
        ? {
            bookId: resolvedBookId,
            title: existing.title !== resolvedBookId ? existing.title : normalizedTitle,
            author: existing.author ?? book.author,
            series: existing.series ?? book.series,
            bookmarks: mergeBookmarks(existing.bookmarks, book.bookmarks),
            annotations: mergeAnnotations(existing.annotations, book.annotations),
          }
        : {
            ...book,
            bookId: resolvedBookId,
            title: normalizedTitle,
          },
    );
  }

  const matchedBooks = [...mergedByTargetId.values()];
  return {
    backup: {
      ...backup,
      books: matchedBooks,
    },
    matchedBookCount: matchedBooks.length,
    skippedBookCount,
  };
}

export function filterReadingNotesBackupForServer(
  backup: ReadingNotesBackup,
  serverId: string,
  catalogBooks?: Iterable<string | CatalogBookNoteTarget>,
): ReadingNotesBackup {
  if (catalogBooks !== undefined) {
    return matchReadingNotesBackupToCatalog(backup, serverId, catalogBooks).backup;
  }
  const bookIdPrefix = `${serverId}:`;
  return {
    ...backup,
    books: backup.books.filter((book) => book.bookId.startsWith(bookIdPrefix)),
  };
}

function normalizeServerBaseUrlForFingerprint(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href.replace(/\/+$/, '');
  } catch {
    throw new Error(t('notesBackup.error.serverIdentityUnavailable'));
  }
}

async function digestSha256Hex(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error(t('notesBackup.error.serverIdentityUnavailable'));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createReadingNotesServerFingerprint(
  baseUrl: string,
  identity?: { accountKey: string | null; libraryFingerprint?: string | undefined },
): Promise<string> {
  const normalizedUrl = normalizeServerBaseUrlForFingerprint(baseUrl);
  const accountKey = identity?.accountKey?.trim() ?? '';
  const identityValue = accountKey ? `account\0${accountKey}` : `url\0${normalizedUrl}`;
  return digestSha256Hex(identityValue);
}

export async function matchesReadingNotesServerFingerprint(
  backupFingerprint: string,
  baseUrl: string,
  identity?: { accountKey: string | null; libraryFingerprint?: string | undefined },
): Promise<boolean> {
  if (!SERVER_FINGERPRINT_PATTERN.test(backupFingerprint)) return false;
  const primaryFingerprint = await createReadingNotesServerFingerprint(baseUrl, identity);
  if (backupFingerprint === primaryFingerprint) return true;
  const accountKey = identity?.accountKey?.trim() ?? '';
  const libraryFingerprint = identity?.libraryFingerprint?.trim() ?? '';
  if (accountKey || libraryFingerprint) {
    const legacyFingerprint = await digestSha256Hex(
      `account-libraries\0${identity?.accountKey ?? ''}\0${identity?.libraryFingerprint ?? ''}`,
    );
    if (backupFingerprint === legacyFingerprint) return true;
  }
  return false;
}

export function mergeBookmarks(
  existing: readonly StoredReaderLocation[],
  incoming: readonly StoredReaderLocation[],
): StoredReaderLocation[] {
  const merged = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    if (!merged.has(item.id)) merged.set(item.id, item);
  }
  return [...merged.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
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
  return [...byCfi.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function buildRestorePreferencesUpdate(
  backup: ReadingNotesBackup,
  existingPreferences: ReadonlyMap<string, string> | Record<string, string>,
): { updates: Map<string, string>; restoredBookCount: number } {
  const updates = new Map<string, string>();
  let restoredBookCount = 0;
  for (const book of backup.books) {
    const currentBookmarks = parseBookmarks(
      getPrefValue(existingPreferences, bookmarksPreferenceKey(book.bookId)) ?? null,
    );
    const currentAnnotations = parseStoredAnnotations(
      getPrefValue(existingPreferences, annotationsPreferenceKey(book.bookId)) ?? null,
    );
    const bookmarks = mergeBookmarks(currentBookmarks, book.bookmarks);
    const annotations = mergeAnnotations(currentAnnotations, book.annotations);
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    restoredBookCount += 1;
    if (bookmarks.length > 0) {
      updates.set(bookmarksPreferenceKey(book.bookId), JSON.stringify(bookmarks));
    }
    if (annotations.length > 0) {
      updates.set(annotationsPreferenceKey(book.bookId), JSON.stringify(annotations));
    }

    const currentMeta = parseNoteMeta(
      getPrefValue(existingPreferences, noteMetaPreferenceKey(book.bookId)),
    );
    const meta = {
      title: currentMeta?.title ?? book.title,
      author: currentMeta?.author ?? book.author,
      series: currentMeta?.series ?? book.series,
    };
    if ((meta.title && meta.title !== book.bookId) || meta.author || meta.series) {
      updates.set(noteMetaPreferenceKey(book.bookId), JSON.stringify(meta));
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
