import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import {
  CapacitorSQLite,
  SQLiteConnection,
  type capSQLiteSet,
  type capTask,
  type DBSQLiteValues,
  type SQLiteDBConnection,
} from '@capacitor-community/sqlite';
import { isMessageKey, type MessageDescriptor } from '../i18n/index.svelte';
import { toKavitaPageNumber } from '../sync/conflict';
import {
  deriveLocatorSpineIndex,
  descopeKavitaXPath,
  parseKavitaXPath,
} from '../reader/kavita-xpath';
import { normalizeKavitaUtcTimestamp, sanitizeEpubFileName } from '../kavita/normalization';
import {
  extractNormalizedWorkIsbn,
  hasConflictingWorkChapterKeys,
  hasSameChapterWorkIdentity,
  hasSameWorkIdentity,
  normalizeWorkChapterKey,
  normalizeWorkIdentityText,
} from '../kavita/work-identity';
import {
  advanceSyncStorageEpoch,
  clearUnconfirmedUploads,
  deleteUnconfirmedUpload,
  getSyncStorageEpoch,
  isSyncStorageEpochCurrent,
  rekeyUnconfirmedUploads,
  type SyncStorageEpoch,
} from '../sync/unconfirmed-uploads';
import type { KavitaProgress } from '../kavita/types';
import {
  hasNonEmptyReaderPreferenceValue,
  mergeReaderPreferenceValue,
  READER_PREFERENCE_PREFIXES,
  type ReaderPreferencePrefix,
} from '../reader/bookmarks';
import {
  mergeNoteMetaPreferenceValue,
  NOTE_META_PREFERENCE_PREFIX,
  parseBookIdCoordinates,
  parseNoteMeta,
  readingNotePreferencePrefixesForServer,
  type BookNoteMetadata,
} from '../reader/note-meta';
import type * as NotesBackupModule from '../reader/notes-backup';
import type * as StagedReadingNotesModule from './staged-reading-notes';
import type {
  CatalogNotesBook,
  ReadingNotesBackup,
  RemapReadingNotesBackupOptions,
} from '../reader/notes-backup';
import { clearBootThemeCache, mirrorBootThemePreferences } from '../themes/themes';
import {
  BOOKS_SERVER_FILE_INDEX_NAME,
  BOOKS_SERVER_FILE_INDEX_SQL,
  migrations,
  STUDY_STORAGE_MIGRATION_VERSION,
  V8_BOOK_COLUMNS,
  V9_BOOK_COLUMNS,
  V9_MIGRATION_VERSION,
  V10_BOOK_COLUMNS,
  V10_MIGRATION_VERSION,
  V12_BOOK_COLUMNS,
  V12_MIGRATION_VERSION,
  V14_BOOK_COLUMNS,
  V14_MIGRATION_VERSION,
  V17_MIGRATION_VERSION,
  V19_MIGRATION_VERSION,
} from './schema';
import {
  migrateLegacyPreferenceEntries,
  parseStrictStudyPreference,
  type LegacyAnnotationRecord,
  type LegacyBookmarkRecord,
  type LegacyHistoryRecord,
} from './study-records';

export { mergeReaderPreferenceValue, READER_PREFERENCE_PREFIXES, type ReaderPreferencePrefix };

export interface ServerConfig {
  id: string;
  displayName: string;
  baseUrl: string;
  credentialRef: string;
  kavitaVersion: string | null;
  lastConnectedAt: string;
}

export interface BookRecord {
  id: string;
  serverId: string;
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  fileId?: number | null;
  fileName?: string | null;
  title: string;
  author: string | null;
  writers?: string[];
  series: string | null;
  descriptionHtml: string | null;
  coverKey?: string | null;
  format: string;
  pages: number;
  pagesRead: number;
  createdAt: string;
  lastReadAt: string | null;
  downloadPath: string | null;
  downloadStatus: string;
  fileSize: number | null;
  remoteFileSize?: number | null;
  chapterEpubIndex?: number;
  multiFileChapter?: boolean;
  /** False keeps progress local when Kavita shares chapter progress with another primary file. */
  syncProgress?: boolean;
  sortOrder?: number | null;
  minNumber?: number | null;
  volumeNumber?: number | null;
  downloadedBytes?: number | null;
  downloadedPages?: number | null;
  downloadOutdated?: boolean;
  hasLocalData?: boolean;
  chapterKey?: string | null;
  /** False means Kavita reported the series has no cover image; omitted means unknown. */
  hasCoverImage?: boolean;
  /** False means Kavita no longer advertises the book; local retention may keep it. */
  remoteAvailable?: boolean;
  /** False means Kavita omitted usable progress fields from this metadata snapshot. */
  remoteProgressKnown?: boolean;
  /** False means Kavita omitted a usable last-read date from this metadata snapshot. */
  remoteReadDateKnown?: boolean;
  /** Fractional reading progress (0..1) projected from local reading_state when present. */
  localPercentage?: number | null;
  /** True when local reading_state holds an active in-progress locator (CFI or XPath). */
  hasActiveLocator?: boolean;
}

export interface SeriesFingerprint {
  seriesId: number;
  libraryId: number;
  name: string | null;
  format: number;
  pages: number;
  pagesRead: number | null;
  created: string;
  latestReadDate: string;
  lastChapterAddedUtc: string;
  coverToken?: string;
}

export interface SeriesSyncState {
  fingerprints: Map<number, SeriesFingerprint>;
  seriesIdsWithBooks: Set<number>;
}

export interface ReconcileBooksOptions {
  preserveMissing?: boolean;
  snapshotStartedAt?: string;
  seriesFingerprints?: readonly SeriesFingerprint[];
  reconciledSeriesIds?: ReadonlySet<number>;
  remoteSeriesIds?: ReadonlySet<number>;
  retainedSeriesIds?: ReadonlySet<number>;
  retainedBookIds?: ReadonlySet<string>;
  keptFingerprintSeriesIds?: ReadonlySet<number>;
  missingSeriesIds?: ReadonlySet<number>;
  preSweepBookIds?: ReadonlySet<string>;
}

export interface BrowserStoredLibraryRow {
  libraryId: number;
  name: string;
  type: number;
}

export interface BrowserStoredShelfItemRow {
  order: number;
  seriesId: number;
  chapterId: number;
}

export interface BrowserStoredShelfRow {
  id: string;
  serverId: string;
  kind: 'want-to-read' | 'reading-list' | 'collection';
  remoteId: number;
  title: string;
  promoted: boolean;
  sortOrder: number;
  updatedAt: string;
  items: BrowserStoredShelfItemRow[];
}

function serializeWritersJson(writers: string[] | undefined): string | null {
  if (!writers || writers.length === 0) return null;
  const normalized = writers.map((writer) => writer.trim()).filter(Boolean);
  return normalized.length > 0 ? JSON.stringify([...new Set(normalized)]) : null;
}

function parseWritersJson(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return undefined;
    const writers = parsed
      .filter((writer): writer is string => typeof writer === 'string')
      .map((writer) => writer.trim())
      .filter(Boolean);
    return writers.length > 0 ? [...new Set(writers)] : undefined;
  } catch {
    return undefined;
  }
}

export function isBookDownloadOutdated(book: {
  downloadPath: string | null;
  downloadStatus: string;
  pages: number;
  remoteFileSize?: number | null;
  downloadedBytes?: number | null;
  downloadedPages?: number | null;
}): boolean {
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  if (!hasDownload) return false;
  const sizeMismatch =
    book.downloadedBytes != null &&
    book.downloadedBytes > 0 &&
    book.remoteFileSize != null &&
    book.remoteFileSize > 0 &&
    book.downloadedBytes !== book.remoteFileSize;
  const pagesMismatch =
    book.downloadedPages != null &&
    book.downloadedPages > 0 &&
    book.pages > 0 &&
    book.downloadedPages !== book.pages;
  return sizeMismatch || pagesMismatch;
}

function hasOutdatedLocalDownload(book: {
  downloadPath: string | null;
  downloadStatus: string;
  pages: number;
  remoteFileSize?: number | null;
  downloadedBytes?: number | null;
  downloadedPages?: number | null;
  downloadOutdated?: boolean;
}): boolean {
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  if (!hasDownload) return false;
  return Boolean(book.downloadOutdated) || isBookDownloadOutdated(book);
}

function scaleInProgressPageNumber(
  pageNum: number,
  sourcePages: number,
  targetPages: number,
): number {
  if (pageNum <= 0 || sourcePages <= 0 || targetPages <= 0) return Math.max(0, pageNum);
  if (sourcePages === targetPages) {
    return Math.min(Math.max(0, targetPages - 1), pageNum);
  }
  const scaled = Math.max(1, Math.round((pageNum / sourcePages) * targetPages));
  return Math.min(Math.max(0, targetPages - 1), scaled);
}

function scalePreservedPagesRead(
  oldPages: number,
  oldPagesRead: number,
  newPages: number,
  readingPercentage?: number | null,
): number {
  if (newPages <= 0) return oldPagesRead;
  const activeSingleSpine =
    oldPages === 1 && typeof readingPercentage === 'number' && readingPercentage < 1;
  const completed =
    (!activeSingleSpine && oldPages > 0 && oldPagesRead >= oldPages) ||
    (typeof readingPercentage === 'number' && readingPercentage >= 1);
  if (completed) {
    return oldPages > 0 && newPages !== oldPages ? newPages : Math.max(oldPagesRead, newPages);
  }
  if (
    activeSingleSpine &&
    newPages > 1 &&
    typeof readingPercentage === 'number' &&
    readingPercentage > 0
  ) {
    return Math.min(
      Math.max(0, newPages - 1),
      Math.max(1, Math.round(readingPercentage * newPages)),
    );
  }
  if (oldPages > 0 && oldPagesRead > 0 && oldPagesRead < oldPages && newPages !== oldPages) {
    return scaleInProgressPageNumber(oldPagesRead, oldPages, newPages);
  }
  return oldPagesRead;
}

interface LineageCandidate {
  id: string;
  libraryId: number;
  seriesId: number;
  chapterId: number;
  fileName?: string | null;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  syncProgress?: boolean;
}

const normalizeLineageText = normalizeWorkIdentityText;

function semanticLineageTitle(book: Pick<LineageCandidate, 'title' | 'chapterId'>): string {
  const trimmed = book.title.trim();
  if (!trimmed || trimmed === `Book ${book.chapterId}`) return '';
  return normalizeLineageText(trimmed);
}

function normalizedChapterMarker(book: Pick<LineageCandidate, 'chapterKey'>): string | null {
  return normalizeWorkChapterKey(book.chapterKey);
}

function extractNormalizedIsbn(book: Pick<LineageCandidate, 'chapterKey'>): string | null {
  return extractNormalizedWorkIsbn(book.chapterKey);
}

function hasConflictingChapterIdentity(a: LineageCandidate, b: LineageCandidate): boolean {
  const isbnA = extractNormalizedIsbn(a);
  const isbnB = extractNormalizedIsbn(b);
  if (isbnA !== null && isbnB !== null && isbnA !== isbnB) return true;
  const markerA = normalizedChapterMarker(a);
  const markerB = normalizedChapterMarker(b);
  if (
    markerA?.startsWith('number:') &&
    markerB?.startsWith('number:') &&
    markerA !== 'number:0' &&
    markerB !== 'number:0' &&
    markerA !== markerB
  ) {
    return true;
  }
  if (markerA?.startsWith('range:') && markerB?.startsWith('range:') && markerA !== markerB) {
    return true;
  }
  return false;
}

const LINEAGE_KEY_TIERS: ReadonlyArray<(book: LineageCandidate) => string | null> = [
  (book) => {
    const isbn = extractNormalizedIsbn(book);
    return isbn ? `isbn|isbn:${isbn}` : null;
  },
  (book) => {
    const marker = normalizedChapterMarker(book);
    if (!marker || marker.startsWith('isbn:')) return null;
    return `series-marker|${book.seriesId}|${marker}|${semanticLineageTitle(book)}|${normalizeLineageText(book.author)}`;
  },
  (book) => {
    const title = semanticLineageTitle(book);
    return title
      ? `series-title|${book.seriesId}|${title}|${normalizeLineageText(book.author)}`
      : null;
  },
  (book) => {
    const title = semanticLineageTitle(book);
    const series = normalizeLineageText(book.series);
    if (!title || !series) return null;
    const marker = normalizedChapterMarker(book) ?? '';
    return `named-series|${series}|${title}|${normalizeLineageText(book.author)}|${marker}`;
  },
  (book) => {
    const title = semanticLineageTitle(book);
    return title ? `work-title|${title}|${normalizeLineageText(book.author)}` : null;
  },
];

interface BookLineageMatchResult {
  remapped: Map<string, string>;
  sameIdMatchedIds: Set<string>;
}

function matchBookLineage(
  existing: readonly LineageCandidate[],
  incoming: readonly LineageCandidate[],
  preMatchedOldIds?: ReadonlySet<string>,
  preMatchedNewIds?: ReadonlySet<string>,
  options?: { allowUnsyncedBooks?: boolean },
): BookLineageMatchResult {
  const incomingById = new Map(incoming.map((book) => [book.id, book]));
  const matchedOld = new Set<string>(preMatchedOldIds);
  const matchedNew = new Set<string>(preMatchedNewIds);
  const sameIdMatchedIds = new Set<string>();
  for (const oldBook of existing) {
    if (matchedOld.has(oldBook.id)) continue;
    const sameIdNew = incomingById.get(oldBook.id);
    if (
      sameIdNew &&
      !matchedNew.has(sameIdNew.id) &&
      hasSameChapterWorkIdentity(oldBook, sameIdNew)
    ) {
      matchedOld.add(oldBook.id);
      matchedNew.add(sameIdNew.id);
      sameIdMatchedIds.add(oldBook.id);
    }
  }
  const remapped = new Map<string, string>();
  if (matchedOld.size >= existing.length || matchedNew.size >= incoming.length) {
    return { remapped, sameIdMatchedIds };
  }

  for (const tierKey of LINEAGE_KEY_TIERS) {
    const oldByKey = new Map<string, LineageCandidate[]>();
    for (const book of existing) {
      const key = tierKey(book);
      if (!key) continue;
      const list = oldByKey.get(key);
      if (list) list.push(book);
      else oldByKey.set(key, [book]);
    }
    const newByKey = new Map<string, LineageCandidate[]>();
    for (const book of incoming) {
      const key = tierKey(book);
      if (!key) continue;
      const list = newByKey.get(key);
      if (list) list.push(book);
      else newByKey.set(key, [book]);
    }
    for (const [key, oldGroup] of oldByKey) {
      if (oldGroup.length !== 1) continue;
      const newGroup = newByKey.get(key);
      if (!newGroup || newGroup.length !== 1) continue;
      const oldBook = oldGroup[0]!;
      const newBook = newGroup[0]!;
      if (matchedOld.has(oldBook.id) || matchedNew.has(newBook.id)) continue;
      if (
        !options?.allowUnsyncedBooks &&
        (oldBook.syncProgress === false || newBook.syncProgress === false)
      ) {
        continue;
      }
      if (oldBook.syncProgress === false || newBook.syncProgress === false) {
        const oldFileName = normalizeLineageText(oldBook.fileName);
        const newFileName = normalizeLineageText(newBook.fileName);
        if (oldFileName && newFileName && oldFileName !== newFileName) continue;
      }
      if (hasConflictingChapterIdentity(oldBook, newBook)) continue;
      if (oldBook.id === newBook.id) {
        if (!hasSameWorkIdentity(oldBook, newBook)) continue;
        matchedOld.add(oldBook.id);
        matchedNew.add(newBook.id);
        sameIdMatchedIds.add(oldBook.id);
        continue;
      }
      matchedOld.add(oldBook.id);
      matchedNew.add(newBook.id);
      remapped.set(oldBook.id, newBook.id);
    }
  }
  return { remapped, sameIdMatchedIds };
}

function allocateRetainedOfflineBookId(oldId: string, occupiedIds: Set<string>): string {
  const baseId = oldId.replace(/:offline(?:-\d+)?$/, '');
  let candidate = `${baseId}:offline`;
  let suffix = 2;
  while (occupiedIds.has(candidate)) {
    candidate = `${baseId}:offline-${suffix}`;
    suffix += 1;
  }
  occupiedIds.add(candidate);
  return candidate;
}

function hasBrowserReaderPreferences(
  preferences: Readonly<Record<string, string>>,
  bookId: string,
): boolean {
  return READER_PREFERENCE_PREFIXES.some((prefix) =>
    hasNonEmptyReaderPreferenceValue(preferences[`${prefix}${bookId}`]),
  );
}

function hasBrowserLocalData(state: BrowserDatabaseState, book: BookRecord): boolean {
  return (
    Boolean(book.downloadPath) ||
    book.downloadStatus === 'available' ||
    Boolean(state.syncQueue[book.id]) ||
    Boolean(state.readingState[book.id]) ||
    hasBrowserReaderPreferences(state.preferences, book.id)
  );
}

function withoutRemoteProgressMarkers(book: BookRecord): BookRecord {
  const record: BookRecord = {
    ...book,
    ...(book.fileName !== undefined ? { fileName: sanitizeEpubFileName(book.fileName) } : {}),
  };
  delete record.remoteProgressKnown;
  delete record.remoteReadDateKnown;
  if (typeof record.hasCoverImage !== 'boolean') {
    delete record.hasCoverImage;
  }
  return record;
}

let connection: SQLiteDBConnection | null = null;
let connectionGeneration = -1;
let openConnection: SQLiteDBConnection | null = null;
let opening: Promise<SQLiteDBConnection | null> | null = null;
let activeDbOpen: Promise<void> | null = null;
let resetting: Promise<void> | null = null;
let nativeTransactionQueue: Promise<void> = Promise.resolve();
const retiredConnections = new WeakSet<object>();
const pendingStartupCleanupHandles = new Set<SQLiteDBConnection>();
const recentLineageRemaps = new Map<string, string>();

function recordLineageRemaps(
  serverId: string,
  incomingBooks: readonly Pick<BookRecord, 'id'>[],
  remapped: ReadonlyMap<string, string>,
  displacedRetainedMoves?: ReadonlyMap<string, string>,
  invalidatedIds?: ReadonlySet<string>,
): void {
  const incomingIds = new Set(incomingBooks.map((book) => book.id));
  const stepMoves = new Map<string, string>();
  for (const [oldId, newId] of remapped) {
    if (oldId !== newId) stepMoves.set(oldId, newId);
  }
  if (displacedRetainedMoves) {
    for (const [oldId, retainedId] of displacedRetainedMoves) {
      if (oldId !== retainedId) stepMoves.set(oldId, retainedId);
    }
  }
  const prefix = `${serverId}:`;
  for (const [historicalId, currentId] of [...recentLineageRemaps.entries()]) {
    if (!historicalId.startsWith(prefix) && !currentId.startsWith(prefix)) continue;
    if (invalidatedIds?.has(currentId)) {
      recentLineageRemaps.delete(historicalId);
      continue;
    }
    const nextId = stepMoves.get(currentId);
    if (nextId !== undefined) {
      if (nextId === historicalId) {
        recentLineageRemaps.delete(historicalId);
      } else {
        recentLineageRemaps.set(historicalId, nextId);
      }
    }
  }
  for (const id of incomingIds) {
    recentLineageRemaps.delete(id);
  }
  if (displacedRetainedMoves) {
    for (const retainedId of displacedRetainedMoves.values()) {
      recentLineageRemaps.delete(retainedId);
    }
  }
  for (const [oldId, newId] of remapped) {
    if (oldId !== newId && !incomingIds.has(oldId)) {
      recentLineageRemaps.set(oldId, newId);
    }
  }
}

function clearServerLineageRemaps(serverId?: string): void {
  if (!serverId) {
    recentLineageRemaps.clear();
    return;
  }
  const prefix = `${serverId}:`;
  for (const [oldId, newId] of recentLineageRemaps) {
    if (oldId.startsWith(prefix) || newId.startsWith(prefix)) {
      recentLineageRemaps.delete(oldId);
    }
  }
}

function resolveRemappedBookId(bookId: string): string {
  return recentLineageRemaps.get(bookId) ?? bookId;
}

interface BrowserSeriesFingerprintRow extends SeriesFingerprint {
  serverId: string;
}

interface PendingPreferenceEntry {
  value: string;
  minRevision: number;
  revision: number;
  retryCount: number;
}

interface PreferenceWaiter {
  generation: number;
  minRevision: number;
  revision: number;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

const PREFERENCE_RETRY_DELAYS_MS = [5, 15, 30, 60, 120] as const;

let databaseResetGeneration = 0;
let preferenceWriteRevision = 0;
let preferenceFlushedRevision = 0;
let scheduledPreferenceFlushGeneration: number | null = null;
let preferenceRetryTimer: ReturnType<typeof setTimeout> | null = null;
const pendingNativePreferences = new Map<string, PendingPreferenceEntry>();
const preferenceWaiters: PreferenceWaiter[] = [];

function clearPendingPreferenceState(): void {
  databaseResetGeneration += 1;
  pendingNativePreferences.clear();
  scheduledPreferenceFlushGeneration = null;
  if (preferenceRetryTimer !== null) {
    clearTimeout(preferenceRetryTimer);
    preferenceRetryTimer = null;
  }
  const superseded = preferenceWaiters.splice(0, preferenceWaiters.length);
  for (const waiter of superseded) {
    waiter.resolve();
  }
}

export interface StagedReadingNoteRecord {
  stagedId: string;
  serverId: string;
  sourceBookId: string;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey: string | null;
  fileName: string | null;
  libraryId: number | null;
  seriesId: number | null;
  chapterId: number | null;
  fileId: number | null;
  bookmarksJson: string;
  annotationsJson: string;
  readingStateJson: string | null;
  updatedAt: string;
}

interface BrowserDatabaseState {
  serverConfig: ServerConfig | null;
  books: BookRecord[];
  readingState: Record<string, StoredReadingState>;
  syncQueue: Record<string, BrowserSyncQueueRow>;
  preferences: Record<string, string>;
  stagedReadingNotes: Record<string, StagedReadingNoteRecord>;
  seriesFingerprints?: Record<string, BrowserSeriesFingerprintRow>;
  serverLibraries: Record<string, BrowserStoredLibraryRow[]>;
  shelves: Record<string, BrowserStoredShelfRow[]>;
}

interface BrowserSyncQueueRow {
  bookId: string;
  serverId: string;
  payloadJson: string;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  lastErrorKey?: string | null;
  lastErrorParams?: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
  conflictHold?: boolean;
  conflictRemoteJson?: string | null;
  conflictBaselinePageNum?: number | null;
  conflictBaselineXpath?: string | null;
  conflictBaselineUpdatedAt?: string | null;
}

export const BROWSER_BOOKS_STORAGE_KEY = 'turnleaf_browser_books_v1';
export const BROWSER_FINGERPRINTS_STORAGE_KEY = 'turnleaf_browser_fingerprints_v1';
export const BROWSER_SHELVES_STORAGE_KEY = 'turnleaf_browser_shelves_v1';
export const BROWSER_READING_STATE_STORAGE_KEY = 'turnleaf_browser_reading_state_v1';
export const BROWSER_STAGED_NOTES_STORAGE_KEY = 'turnleaf_browser_staged_notes_v1';
const LEGACY_BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';
const REKEY_TEMP_PREFIX = '__turnleaf_rekey__:';
const SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX = /:(?:offline|staged)(?:-\d+)?$/;

const SERVER_SCOPED_READER_PREFERENCE_PREFIXES = [
  ...READER_PREFERENCE_PREFIXES,
  NOTE_META_PREFERENCE_PREFIX,
] as const;

type AnyReaderBookPreferencePrefix = (typeof SERVER_SCOPED_READER_PREFERENCE_PREFIXES)[number];

const STAGED_NOTE_PREFERENCE_PREFIXES = [
  'readerBookmarks:',
  'readerAnnotations:',
  'readerHistory:',
  NOTE_META_PREFERENCE_PREFIX,
] as const;

function readerPreferenceKeys(bookId: string): string[] {
  return SERVER_SCOPED_READER_PREFERENCE_PREFIXES.map((prefix) => `${prefix}${bookId}`);
}

function serializeCatalogBookNoteMeta(
  book: Pick<
    BookRecord,
    | 'title'
    | 'author'
    | 'series'
    | 'chapterKey'
    | 'fileName'
    | 'libraryId'
    | 'seriesId'
    | 'chapterId'
    | 'fileId'
  >,
): string {
  return JSON.stringify({
    title: book.title,
    author: book.author,
    series: book.series,
    ...(book.chapterKey ? { chapterKey: book.chapterKey } : {}),
    ...(book.fileName ? { fileName: book.fileName } : {}),
    libraryId: book.libraryId,
    seriesId: book.seriesId,
    chapterId: book.chapterId,
    ...(book.fileId != null ? { fileId: book.fileId } : {}),
  });
}

function mergeAnyReaderPreferenceValue(
  prefix: AnyReaderBookPreferencePrefix,
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (prefix === NOTE_META_PREFERENCE_PREFIX) {
    return mergeNoteMetaPreferenceValue(existing, incoming);
  }
  return mergeReaderPreferenceValue(prefix, existing, incoming);
}

function matchAnyReaderBookPreferenceKey(
  key: string,
): { prefix: AnyReaderBookPreferencePrefix; bookId: string } | null {
  for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
    if (key.startsWith(prefix)) {
      const bookId = key.slice(prefix.length);
      if (bookId) return { prefix, bookId };
    }
  }
  return null;
}

function createStagedReadingNoteId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `staged-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractLegacyOrphanedStagedNotes(
  preferenceEntries: Iterable<readonly [string, string]>,
  activeBookIds: ReadonlySet<string>,
  now: string,
  allowedServerIds?: ReadonlySet<string>,
): { records: StagedReadingNoteRecord[]; keysToDelete: string[] } {
  const grouped = new Map<
    string,
    {
      bookmarksRaw?: string;
      annotationsRaw?: string;
      metaRaw?: string;
      keys: string[];
    }
  >();

  for (const [key, value] of preferenceEntries) {
    const matched = matchAnyReaderBookPreferenceKey(key);
    if (
      !matched ||
      matched.prefix === 'readerReturnStack:' ||
      matched.prefix === 'readerHistory:' ||
      !SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX.test(matched.bookId) ||
      activeBookIds.has(matched.bookId)
    ) {
      continue;
    }
    const bucket = grouped.get(matched.bookId) ?? { keys: [] };
    bucket.keys.push(key);
    if (matched.prefix === 'readerBookmarks:') {
      bucket.bookmarksRaw = value;
    } else if (matched.prefix === 'readerAnnotations:') {
      bucket.annotationsRaw = value;
    } else if (matched.prefix === NOTE_META_PREFERENCE_PREFIX) {
      bucket.metaRaw = value;
    }
    grouped.set(matched.bookId, bucket);
  }

  const records: StagedReadingNoteRecord[] = [];
  const keysToDelete: string[] = [];
  for (const [bookId, bucket] of grouped) {
    const coords = parseBookIdCoordinates(bookId);
    const colonIndex = bookId.indexOf(':');
    const serverId = coords?.namespace ?? (colonIndex > 0 ? bookId.slice(0, colonIndex) : '');
    if (!serverId) continue;
    if (allowedServerIds && !allowedServerIds.has(serverId)) continue;

    const hasBookmarks = hasNonEmptyReaderPreferenceValue(bucket.bookmarksRaw);
    const hasAnnotations = hasNonEmptyReaderPreferenceValue(bucket.annotationsRaw);
    keysToDelete.push(...bucket.keys);
    if (!hasBookmarks && !hasAnnotations) {
      continue;
    }

    const meta = parseNoteMeta(bucket.metaRaw);
    const normalizedId = bookId.replace(SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX, '');
    const rawTitle = meta?.title?.trim() ?? '';
    const title = rawTitle && rawTitle !== bookId && rawTitle !== normalizedId ? rawTitle : '';
    records.push({
      stagedId: createStagedReadingNoteId(),
      serverId,
      sourceBookId: bookId,
      title,
      author: meta?.author ?? null,
      series: meta?.series ?? null,
      chapterKey: meta?.chapterKey ?? null,
      fileName: meta?.fileName ? sanitizeEpubFileName(meta.fileName) : null,
      libraryId: meta?.libraryId ?? null,
      seriesId: meta?.seriesId ?? coords?.seriesId ?? null,
      chapterId: meta?.chapterId ?? coords?.chapterId ?? null,
      fileId: meta?.fileId ?? coords?.fileId ?? null,
      bookmarksJson: hasBookmarks && bucket.bookmarksRaw ? bucket.bookmarksRaw : '[]',
      annotationsJson: hasAnnotations && bucket.annotationsRaw ? bucket.annotationsRaw : '[]',
      readingStateJson: null,
      updatedAt: now,
    });
  }

  return { records, keysToDelete };
}

let stagedReadingNotesModulePromise: Promise<typeof StagedReadingNotesModule> | null = null;
function loadStagedReadingNotesModule(): Promise<typeof StagedReadingNotesModule> {
  stagedReadingNotesModulePromise ??= import('./staged-reading-notes');
  return stagedReadingNotesModulePromise;
}

function allocateStagedBookId(oldId: string, occupiedIds: Set<string>): string {
  const baseId = oldId.replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  let candidate = `${baseId}:staged`;
  let suffix = 2;
  while (occupiedIds.has(candidate)) {
    candidate = `${baseId}:staged-${suffix}`;
    suffix += 1;
  }
  occupiedIds.add(candidate);
  return candidate;
}

interface StagedReconciliationCandidate extends ExistingBookIdentity, LineageCandidate {
  exactLookupIds: readonly string[];
  hasSemanticMeta: boolean;
}

function reconcileStagedCandidates(
  candidates: readonly StagedReconciliationCandidate[],
  incomingBooks: readonly BookRecord[],
  unchangedActiveBooks: readonly LineageCandidate[],
  alreadyClaimedIncomingIds: ReadonlySet<string>,
  preserveMissing: boolean,
  options: { passClaimedStagedIdsToLineage: boolean },
): Map<string, string> {
  const matchedTargetByStagedId = new Map<string, string>();
  if (
    candidates.length === 0 ||
    (incomingBooks.length === 0 && unchangedActiveBooks.length === 0)
  ) {
    return matchedTargetByStagedId;
  }

  const incomingById = new Map(incomingBooks.map((book) => [book.id, book]));
  const claimedStagedIds = new Set<string>();
  const claimedNewIds = new Set<string>(alreadyClaimedIncomingIds);
  const claimedByStagedNewIds = new Set<string>();

  const matchesStagedWork = (staged: StagedReconciliationCandidate, book: BookRecord): boolean => {
    if (book.syncProgress === false) {
      const stagedFileName = normalizeLineageText(staged.fileName);
      const bookFileName = normalizeLineageText(book.fileName);
      if (stagedFileName && bookFileName && stagedFileName !== bookFileName) {
        return false;
      }
    }
    if (!staged.hasSemanticMeta) return true;
    return hasSameWorkIdentity(staged, book) && !hasConflictingChapterIdentity(staged, book);
  };

  for (const staged of candidates) {
    let exact: BookRecord | undefined;
    for (const lookupId of staged.exactLookupIds) {
      exact = incomingById.get(lookupId);
      if (exact) break;
    }
    if (exact && !claimedByStagedNewIds.has(exact.id) && matchesStagedWork(staged, exact)) {
      claimedStagedIds.add(staged.id);
      claimedNewIds.add(exact.id);
      claimedByStagedNewIds.add(exact.id);
      matchedTargetByStagedId.set(staged.id, exact.id);
    }
  }

  for (const staged of candidates) {
    if (claimedStagedIds.has(staged.id)) continue;
    if (staged.fileId != null) {
      const fileMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          book.fileId === staged.fileId &&
          matchesStagedWork(staged, book),
      );
      if (fileMatches.length === 1) {
        const matched = fileMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
        continue;
      }
    }

    if (staged.seriesId > 0 && staged.chapterId > 0) {
      const coordMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          book.seriesId === staged.seriesId &&
          book.chapterId === staged.chapterId &&
          (staged.libraryId === 0 || book.libraryId === staged.libraryId) &&
          matchesStagedWork(staged, book),
      );
      const stagedFileName = normalizeLineageText(staged.fileName);
      const narrowedCoordMatches =
        coordMatches.length > 1 && stagedFileName
          ? coordMatches.filter((book) => normalizeLineageText(book.fileName) === stagedFileName)
          : coordMatches;
      if (narrowedCoordMatches.length === 1) {
        const matched = narrowedCoordMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
        continue;
      }
    }

    const stagedIsbn = extractNormalizedIsbn(staged);
    if (stagedIsbn) {
      const isbnMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          extractNormalizedIsbn(book) === stagedIsbn &&
          matchesStagedWork(staged, book),
      );
      if (isbnMatches.length === 1) {
        const matched = isbnMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
      }
    }
  }

  if (!preserveMissing) {
    const semanticRemaining = candidates.filter(
      (staged) => !claimedStagedIds.has(staged.id) && staged.hasSemanticMeta,
    );
    if (semanticRemaining.length > 0) {
      const lineage = matchBookLineage(
        semanticRemaining,
        [...unchangedActiveBooks, ...incomingBooks],
        options.passClaimedStagedIdsToLineage ? claimedStagedIds : undefined,
        claimedNewIds,
        { allowUnsyncedBooks: true },
      );
      for (const [stagedId, targetId] of lineage.remapped) {
        claimedStagedIds.add(stagedId);
        claimedNewIds.add(targetId);
        claimedByStagedNewIds.add(targetId);
        matchedTargetByStagedId.set(stagedId, targetId);
      }
    }
  }

  return matchedTargetByStagedId;
}

interface StagedNoteReconciliationPlan {
  matchedTargetByStagedId: Map<string, string>;
  displacedStagedMoves: Map<string, string>;
}

function planStagedNoteReconciliation(
  serverId: string,
  stagedPreferences: ReadonlyMap<string, string>,
  existingIds: ReadonlySet<string>,
  incomingBooks: readonly BookRecord[],
  unchangedActiveBooks: readonly LineageCandidate[],
  alreadyClaimedIncomingIds: ReadonlySet<string>,
  preserveMissing: boolean,
): StagedNoteReconciliationPlan {
  const displacedStagedMoves = new Map<string, string>();
  if (stagedPreferences.size === 0 || incomingBooks.length === 0) {
    return { matchedTargetByStagedId: new Map<string, string>(), displacedStagedMoves };
  }

  const serverPrefix = `${serverId}:`;
  const stagedIdsWithStudyData = new Set<string>();
  for (const [key, value] of stagedPreferences) {
    const matched = matchAnyReaderBookPreferenceKey(key);
    if (
      !matched ||
      matched.prefix === 'readerReturnStack:' ||
      matched.prefix === NOTE_META_PREFERENCE_PREFIX ||
      !matched.bookId.startsWith(serverPrefix) ||
      existingIds.has(matched.bookId) ||
      /:offline(?:-\d+)?$/.test(matched.bookId)
    ) {
      continue;
    }
    if (hasNonEmptyReaderPreferenceValue(value)) {
      stagedIdsWithStudyData.add(matched.bookId);
    }
  }
  if (stagedIdsWithStudyData.size === 0) {
    return { matchedTargetByStagedId: new Map<string, string>(), displacedStagedMoves };
  }

  const stagedCandidates: StagedReconciliationCandidate[] = [];
  for (const stagedId of stagedIdsWithStudyData) {
    const coords = parseBookIdCoordinates(stagedId);
    const meta = parseNoteMeta(stagedPreferences.get(`${NOTE_META_PREFERENCE_PREFIX}${stagedId}`));
    const seriesId = meta?.seriesId ?? coords?.seriesId ?? 0;
    const chapterId = meta?.chapterId ?? coords?.chapterId ?? 0;
    const libraryId = meta?.libraryId ?? 0;
    const fileId = meta?.fileId ?? coords?.fileId ?? null;
    const fileName = meta?.fileName ?? null;
    const chapterKey = meta?.chapterKey ?? null;
    const rawTitle = meta?.title?.trim() ?? '';
    const hasSemanticMeta = Boolean(
      rawTitle && rawTitle !== stagedId && rawTitle !== `Book ${chapterId}`,
    );
    stagedCandidates.push({
      id: stagedId,
      exactLookupIds: [stagedId],
      libraryId,
      seriesId,
      chapterId,
      fileId,
      fileName,
      title: hasSemanticMeta ? rawTitle : '',
      author: meta?.author ?? null,
      series: meta?.series ?? null,
      chapterKey,
      hasSemanticMeta,
    });
  }

  const matchedTargetByStagedId = reconcileStagedCandidates(
    stagedCandidates,
    incomingBooks,
    unchangedActiveBooks,
    alreadyClaimedIncomingIds,
    preserveMissing,
    { passClaimedStagedIdsToLineage: true },
  );

  const incomingIds = new Set(incomingBooks.map((book) => book.id));
  const occupiedIds = new Set<string>([...existingIds, ...incomingIds, ...stagedIdsWithStudyData]);
  for (const staged of stagedCandidates) {
    if (!matchedTargetByStagedId.has(staged.id) && incomingIds.has(staged.id)) {
      displacedStagedMoves.set(staged.id, allocateStagedBookId(staged.id, occupiedIds));
    }
  }

  return { matchedTargetByStagedId, displacedStagedMoves };
}

interface ExistingBookIdentity {
  id: string;
  libraryId: number;
  seriesId: number;
  chapterId: number;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  fileId?: number | null;
  multiFileChapter?: boolean;
}

interface BookReconciliationPlan {
  matchedOldIdByIncomingId: Map<string, string>;
  claimedExistingIds: Set<string>;
  rekeys: Array<{ oldId: string; newId: string }>;
  evictedIds: string[];
}

function legacyChapterBookId(
  serverId: string,
  book: Pick<BookRecord, 'seriesId' | 'chapterId'>,
): string {
  return `${serverId}:${book.seriesId}:${book.chapterId}`;
}

function findMatchingExistingBook<T extends ExistingBookIdentity>(
  serverId: string,
  existingByFileId: ReadonlyMap<number, readonly T[]>,
  existingById: ReadonlyMap<string, readonly T[]>,
  claimedExistingIds: ReadonlySet<string>,
  book: BookRecord,
  verifyWorkIdentity: boolean,
): T | undefined {
  if (book.fileId != null) {
    const fileCandidates = existingByFileId.get(book.fileId);
    if (fileCandidates && fileCandidates.length > 0) {
      const exactMatches = fileCandidates.filter((row) => {
        if (claimedExistingIds.has(row.id)) return false;
        if (!verifyWorkIdentity) return true;
        if (
          (row.multiFileChapter || book.multiFileChapter) &&
          row.libraryId === book.libraryId &&
          row.seriesId === book.seriesId &&
          row.chapterId === book.chapterId
        ) {
          return true;
        }
        return hasSameWorkIdentity(row, book);
      });
      if (exactMatches.length > 0) {
        return [...exactMatches].sort((left, right) => {
          const leftChapter = left.chapterId === book.chapterId ? 0 : 1;
          const rightChapter = right.chapterId === book.chapterId ? 0 : 1;
          if (leftChapter !== rightChapter) return leftChapter - rightChapter;
          const leftId = left.id === book.id ? 0 : 1;
          const rightId = right.id === book.id ? 0 : 1;
          return leftId - rightId;
        })[0];
      }
    }
    if ((book.chapterEpubIndex ?? 0) === 0) {
      const legacyId = legacyChapterBookId(serverId, book);
      const idCandidates: T[] = [];
      const directRows = existingById.get(book.id);
      if (directRows) {
        for (const row of directRows) {
          if (!claimedExistingIds.has(row.id)) idCandidates.push(row);
        }
      }
      if (legacyId !== book.id) {
        const legacyRows = existingById.get(legacyId);
        if (legacyRows) {
          for (const row of legacyRows) {
            if (!claimedExistingIds.has(row.id)) idCandidates.push(row);
          }
        }
      }
      if (idCandidates.length > 0) {
        const nullMatches = idCandidates.filter((row) => {
          if (row.fileId != null) return false;
          if (!verifyWorkIdentity) {
            return row.id === book.id || row.id === legacyId;
          }
          if (book.multiFileChapter && (book.chapterEpubIndex ?? 0) === 0) {
            if (row.id !== book.id && row.id !== legacyId) return false;
            if (hasConflictingWorkChapterKeys(row.chapterKey, book.chapterKey)) return false;
            const rowAuthor = normalizeLineageText(row.author);
            const bookAuthor = normalizeLineageText(book.author);
            if (rowAuthor && bookAuthor && rowAuthor !== bookAuthor) return false;
            const rowSeries = normalizeLineageText(row.series);
            const bookSeries = normalizeLineageText(book.series);
            if (!rowSeries || !bookSeries || rowSeries === bookSeries) return true;
            const rowTitle = normalizeLineageText(row.title);
            const bookTitle = normalizeLineageText(book.title);
            return Boolean(
              rowTitle &&
              (bookTitle === rowTitle ||
                bookTitle.startsWith(`${rowTitle} (`) ||
                bookSeries === rowTitle),
            );
          }
          return row.id === book.id && hasSameWorkIdentity(row, book);
        });
        if (nullMatches.length > 0) {
          return [...nullMatches].sort((left, right) => {
            const leftId = left.id === book.id ? 0 : 1;
            const rightId = right.id === book.id ? 0 : 1;
            return leftId - rightId;
          })[0];
        }
      }
    }
    return undefined;
  }
  const directRows = existingById.get(book.id);
  if (!directRows) return undefined;
  return directRows.find(
    (row) =>
      !claimedExistingIds.has(row.id) &&
      row.fileId == null &&
      (!verifyWorkIdentity || hasSameWorkIdentity(row, book)),
  );
}

export function planBookFileReconciliation<T extends ExistingBookIdentity>(
  serverId: string,
  existingRows: readonly T[],
  incomingBooks: readonly BookRecord[],
  options?: { verifyWorkIdentity?: boolean },
): BookReconciliationPlan {
  const verifyWorkIdentity = options?.verifyWorkIdentity ?? true;
  const incomingById = new Map(incomingBooks.map((book) => [book.id, book]));
  const existingByFileId = new Map<number, T[]>();
  const existingById = new Map<string, T[]>();
  for (const row of existingRows) {
    const byId = existingById.get(row.id);
    if (byId) {
      byId.push(row);
    } else {
      existingById.set(row.id, [row]);
    }
    if (row.fileId != null) {
      const byFileId = existingByFileId.get(row.fileId);
      if (byFileId) {
        byFileId.push(row);
      } else {
        existingByFileId.set(row.fileId, [row]);
      }
    }
  }
  const matchedOldIdByIncomingId = new Map<string, string>();
  const claimedExistingIds = new Set<string>();
  const rekeys: Array<{ oldId: string; newId: string }> = [];

  for (const book of incomingById.values()) {
    const matched = findMatchingExistingBook(
      serverId,
      existingByFileId,
      existingById,
      claimedExistingIds,
      book,
      verifyWorkIdentity,
    );
    if (!matched) continue;
    claimedExistingIds.add(matched.id);
    matchedOldIdByIncomingId.set(book.id, matched.id);
    if (matched.id !== book.id) {
      rekeys.push({ oldId: matched.id, newId: book.id });
    }
  }

  const evictedIds = existingRows
    .filter((row) => {
      if (claimedExistingIds.has(row.id)) return false;
      const incomingBook = incomingById.get(row.id);
      if (!incomingBook) return false;
      if (!verifyWorkIdentity) return true;
      return (
        hasSameWorkIdentity(row, incomingBook) &&
        (row.fileId != null || incomingBook.fileId != null) &&
        row.fileId !== incomingBook.fileId
      );
    })
    .map((row) => row.id);

  return {
    matchedOldIdByIncomingId,
    claimedExistingIds,
    rekeys,
    evictedIds,
  };
}

function enqueueNativeWrite<T>(operation: () => Promise<T>): Promise<T> {
  const next = nativeTransactionQueue.then(operation);
  nativeTransactionQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function toNativeStatementSet(tasks: readonly capTask[]): capSQLiteSet[] {
  return tasks.map((task) => ({
    statement: task.statement,
    values: task.values ?? [],
  }));
}

const NATIVE_RESTORE_STATEMENT_BATCH_LIMIT = 200;
const NATIVE_RESTORE_STATEMENT_BATCH_MAX_BYTES = 1024 * 1024;
const utf8ByteEncoder = new TextEncoder();

function estimateStatementSetEntryBytes(entry: capSQLiteSet): number {
  return utf8ByteEncoder.encode(JSON.stringify(entry)).byteLength;
}

async function runNativeStatementSet(
  db: Pick<SQLiteDBConnection, 'executeSet'>,
  tasks: readonly capTask[],
): Promise<number> {
  const result = await db.executeSet(toNativeStatementSet(tasks));
  return Number(result.changes?.changes ?? 0);
}

type NativeStatementUnit = capTask | readonly capTask[];

async function runChunkedNativeStatementSet(
  db: Pick<SQLiteDBConnection, 'executeSet'>,
  tasks: readonly NativeStatementUnit[],
  isEpochActive: () => boolean,
): Promise<boolean> {
  if (tasks.length === 0) return isEpochActive();
  let batch: capSQLiteSet[] = [];
  let batchBytes = 2;

  for (const unit of tasks) {
    const entries = toNativeStatementSet(Array.isArray(unit) ? unit : [unit]);
    if (entries.length === 0) continue;
    const unitBytes = entries.reduce(
      (sum, entry, index) => sum + (index > 0 ? 1 : 0) + estimateStatementSetEntryBytes(entry),
      0,
    );
    const separatorBytes = batch.length > 0 ? 1 : 0;
    if (
      batch.length > 0 &&
      (batch.length + entries.length > NATIVE_RESTORE_STATEMENT_BATCH_LIMIT ||
        batchBytes + separatorBytes + unitBytes > NATIVE_RESTORE_STATEMENT_BATCH_MAX_BYTES)
    ) {
      if (!isEpochActive()) return false;
      await db.executeSet(batch);
      batch = [];
      batchBytes = 2;
    }
    const nextSeparatorBytes = batch.length > 0 ? 1 : 0;
    batch.push(...entries);
    batchBytes += nextSeparatorBytes + unitBytes;
  }

  if (batch.length > 0) {
    if (!isEpochActive()) return false;
    await db.executeSet(batch);
  }
  return isEpochActive();
}

async function executeNativeTransaction(
  db: Pick<SQLiteDBConnection, 'executeSet'>,
  tasks: readonly capTask[],
): Promise<void> {
  await enqueueNativeWrite(async () => {
    if (retiredConnections.has(db)) return;
    await runNativeStatementSet(db, tasks);
  });
}

async function executeNativeQuery(
  db: Pick<SQLiteDBConnection, 'query'>,
  statement: string,
  values?: unknown[],
): Promise<DBSQLiteValues> {
  return enqueueNativeWrite(() =>
    values === undefined ? db.query(statement) : db.query(statement, values),
  );
}

function normalizeChapterLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseReadingStateRow(row: Record<string, unknown> | undefined): StoredReadingState | null {
  if (!row) return null;
  return {
    cfi: String(row.cfi),
    xpath: row.kavita_xpath ? String(row.kavita_xpath) : null,
    percentage: Number(row.percentage),
    chapterLabel: normalizeChapterLabel(row.chapter_label),
    localUpdatedAt: String(row.local_updated_at),
    syncedLocalUpdatedAt: row.synced_local_updated_at ? String(row.synced_local_updated_at) : null,
    localSyncedAt: normalizeKavitaUtcTimestamp(
      row.local_synced_at == null ? null : String(row.local_synced_at),
    ),
    serverPageNum: parseNullableInteger(row.server_page_num),
    serverXpath: row.server_xpath ? String(row.server_xpath) : null,
    serverUpdatedAt: row.server_updated_at
      ? normalizeKavitaUtcTimestamp(String(row.server_updated_at))
      : null,
    pendingSync: Number(row.pending_sync) === 1,
    syncRevision: Number(row.sync_revision ?? 0),
  };
}

async function queryNativeReadingState(
  db: Pick<SQLiteDBConnection, 'query'>,
  bookId: string,
): Promise<StoredReadingState | null> {
  const result = await db.query('SELECT * FROM reading_state WHERE book_id=?', [bookId]);
  return parseReadingStateRow(result.values?.[0] as Record<string, unknown> | undefined);
}

interface BrowserReadingStateSlice {
  serverConfig: ServerConfig | null;
  readingState: Record<string, StoredReadingState>;
  syncQueue: Record<string, BrowserSyncQueueRow>;
  preferences: Record<string, string>;
}

interface BrowserShelvesSlice {
  serverLibraries: Record<string, BrowserStoredLibraryRow[]>;
  shelves: Record<string, BrowserStoredShelfRow[]>;
}

interface CompactBrowserBookRow {
  id?: string;
  serverId?: string;
  libraryId?: number;
  seriesId: number;
  volumeId?: number;
  chapterId: number;
  fileId?: number;
  fileName?: string;
  title: string;
  author?: string;
  writers?: string[];
  series?: string;
  coverKey?: string;
  hasCoverImage?: boolean;
  format?: string;
  pages: number;
  pagesRead?: number;
  createdAt: string;
  lastReadAt?: string;
  downloadPath?: string;
  downloadStatus?: string;
  fileSize?: number;
  remoteFileSize?: number | null;
  downloadedBytes?: number | null;
  downloadedPages?: number | null;
  chapterEpubIndex?: number;
  multiFileChapter?: boolean;
  syncProgress?: boolean;
  sortOrder?: number;
  minNumber?: number;
  volumeNumber?: number;
  chapterKey?: string;
  remoteAvailable?: boolean;
}

interface BrowserBooksPayload {
  serverId?: string;
  libraryId?: number;
  books: CompactBrowserBookRow[];
}

interface CompactBrowserFingerprintRow {
  serverId?: string;
  seriesId: number;
  libraryId?: number;
  name?: string;
  format?: number;
  pages?: number;
  pagesRead?: number | null;
  created?: string;
  latestReadDate?: string;
  lastChapterAddedUtc?: string;
  coverToken?: string;
}

interface BrowserFingerprintsPayload {
  serverId?: string;
  libraryId?: number;
  fingerprints: CompactBrowserFingerprintRow[];
}

const KAVITA_EMPTY_READ_DATE = '0001-01-01T00:00:00';

function createBrowserState(): BrowserDatabaseState {
  return {
    serverConfig: null,
    books: [],
    readingState: {},
    syncQueue: {},
    preferences: {},
    stagedReadingNotes: {},
    seriesFingerprints: {},
    serverLibraries: {},
    shelves: {},
  };
}

function parseJsonObject<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function readLegacyBrowserState(): Partial<BrowserDatabaseState> | null {
  if (typeof window === 'undefined') return null;
  return parseJsonObject<Partial<BrowserDatabaseState>>(
    window.localStorage.getItem(LEGACY_BROWSER_STORAGE_KEY),
  );
}

function serializeCompactBrowserBook(
  book: BookRecord,
  defaultServerId: string | undefined,
  defaultLibraryId: number | undefined,
): CompactBrowserBookRow {
  const serverId = book.serverId;
  const defaultId = `${serverId}:${book.seriesId}:${book.chapterId}`;
  const fileName = book.fileName !== undefined ? sanitizeEpubFileName(book.fileName) : null;
  const lastReadAt = normalizeKavitaUtcTimestamp(book.lastReadAt);
  const fileSize = book.fileSize ?? null;
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  const defaultDownloadedPages = book.pages > 0 ? book.pages : null;
  const omitRedundantSingleWriter =
    Array.isArray(book.writers) &&
    book.writers.length === 1 &&
    book.writers[0] === book.author &&
    typeof book.author === 'string' &&
    !book.author.includes(',');

  const compact: CompactBrowserBookRow = {
    ...(book.id !== defaultId ? { id: book.id } : {}),
    ...(serverId !== defaultServerId ? { serverId } : {}),
    ...(book.libraryId !== defaultLibraryId ? { libraryId: book.libraryId } : {}),
    seriesId: book.seriesId,
    ...(book.volumeId !== book.seriesId ? { volumeId: book.volumeId } : {}),
    chapterId: book.chapterId,
    ...(book.fileId != null ? { fileId: book.fileId } : {}),
    ...(fileName != null ? { fileName } : {}),
    title: book.title,
    ...(book.author != null ? { author: book.author } : {}),
    ...(Array.isArray(book.writers) && book.writers.length > 0 && !omitRedundantSingleWriter
      ? { writers: book.writers }
      : {}),
    ...(book.series != null ? { series: book.series } : {}),
    ...(book.coverKey != null ? { coverKey: book.coverKey } : {}),
    ...(typeof book.hasCoverImage === 'boolean' ? { hasCoverImage: book.hasCoverImage } : {}),
    ...(book.format && book.format !== 'epub' ? { format: book.format } : {}),
    pages: book.pages,
    ...(book.pagesRead !== 0 ? { pagesRead: book.pagesRead } : {}),
    createdAt: book.createdAt,
    ...(lastReadAt !== null ? { lastReadAt } : {}),
    ...(book.downloadPath != null ? { downloadPath: book.downloadPath } : {}),
    ...(book.downloadStatus && book.downloadStatus !== 'none'
      ? { downloadStatus: book.downloadStatus }
      : {}),
    ...(fileSize !== null ? { fileSize } : {}),
    ...(book.remoteFileSize !== undefined && book.remoteFileSize !== fileSize
      ? { remoteFileSize: book.remoteFileSize }
      : {}),
    ...(hasDownload && book.downloadedBytes !== undefined && book.downloadedBytes !== fileSize
      ? { downloadedBytes: book.downloadedBytes }
      : {}),
    ...(hasDownload &&
    book.downloadedPages !== undefined &&
    book.downloadedPages !== defaultDownloadedPages
      ? { downloadedPages: book.downloadedPages }
      : {}),
    ...(book.chapterEpubIndex !== undefined && book.chapterEpubIndex !== 0
      ? { chapterEpubIndex: book.chapterEpubIndex }
      : {}),
    ...(book.multiFileChapter === true ? { multiFileChapter: true } : {}),
    ...(book.syncProgress === false ? { syncProgress: false } : {}),
    ...(book.sortOrder != null ? { sortOrder: book.sortOrder } : {}),
    ...(book.minNumber != null ? { minNumber: book.minNumber } : {}),
    ...(book.volumeNumber != null ? { volumeNumber: book.volumeNumber } : {}),
    ...(book.chapterKey != null ? { chapterKey: book.chapterKey } : {}),
    ...(book.remoteAvailable === false ? { remoteAvailable: false } : {}),
  };
  return compact;
}

function parseCompactBrowserBook(
  raw: { [K in keyof BookRecord]?: BookRecord[K] | null | undefined },
  defaultServerId: string | undefined,
  defaultLibraryId: number | undefined,
): BookRecord {
  const serverId = typeof raw.serverId === 'string' ? raw.serverId : (defaultServerId ?? '');
  const seriesId = Number(raw.seriesId ?? 0);
  const chapterId = Number(raw.chapterId ?? 0);
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `${serverId}:${seriesId}:${chapterId}`;
  const sanitizedFileName =
    raw.fileName !== undefined ? sanitizeEpubFileName(raw.fileName) : undefined;
  const hasFileId = raw.fileId != null;
  const fileSize = typeof raw.fileSize === 'number' ? raw.fileSize : null;
  const remoteFileSize =
    raw.remoteFileSize !== undefined
      ? typeof raw.remoteFileSize === 'number'
        ? raw.remoteFileSize
        : null
      : fileSize;
  const normalized: BookRecord = {
    id,
    serverId,
    libraryId: raw.libraryId !== undefined ? Number(raw.libraryId ?? 0) : (defaultLibraryId ?? 0),
    seriesId,
    volumeId: raw.volumeId !== undefined ? Number(raw.volumeId ?? 0) : seriesId,
    chapterId,
    ...(hasFileId ? { fileId: Number(raw.fileId) } : {}),
    ...(sanitizedFileName != null ? { fileName: sanitizedFileName } : {}),
    title: String(raw.title ?? ''),
    author: raw.author ?? null,
    ...(Array.isArray(raw.writers) && raw.writers.length > 0
      ? { writers: raw.writers.map(String) }
      : {}),
    series: raw.series ?? null,
    descriptionHtml: null,
    ...(raw.coverKey != null ? { coverKey: String(raw.coverKey) } : {}),
    ...(typeof raw.hasCoverImage === 'boolean' ? { hasCoverImage: raw.hasCoverImage } : {}),
    format: typeof raw.format === 'string' && raw.format ? raw.format : 'epub',
    pages: Number(raw.pages ?? 0),
    pagesRead: Number(raw.pagesRead ?? 0),
    createdAt: String(raw.createdAt ?? ''),
    lastReadAt: normalizeKavitaUtcTimestamp(raw.lastReadAt ?? null),
    downloadPath: raw.downloadPath ?? null,
    downloadStatus:
      typeof raw.downloadStatus === 'string' && raw.downloadStatus ? raw.downloadStatus : 'none',
    fileSize,
    ...(remoteFileSize !== null || raw.remoteFileSize === null ? { remoteFileSize } : {}),
    ...(raw.downloadedBytes !== undefined ? { downloadedBytes: raw.downloadedBytes } : {}),
    ...(raw.downloadedPages !== undefined ? { downloadedPages: raw.downloadedPages } : {}),
    ...(raw.chapterEpubIndex !== undefined
      ? { chapterEpubIndex: Number(raw.chapterEpubIndex) }
      : hasFileId
        ? { chapterEpubIndex: 0 }
        : {}),
    ...(raw.multiFileChapter !== undefined
      ? { multiFileChapter: Boolean(raw.multiFileChapter) }
      : hasFileId
        ? { multiFileChapter: false }
        : {}),
    ...(raw.syncProgress !== undefined || hasFileId
      ? { syncProgress: raw.syncProgress !== false }
      : {}),
    ...(raw.sortOrder != null ? { sortOrder: Number(raw.sortOrder) } : {}),
    ...(raw.minNumber != null ? { minNumber: Number(raw.minNumber) } : {}),
    ...(raw.volumeNumber != null ? { volumeNumber: Number(raw.volumeNumber) } : {}),
    ...(raw.chapterKey != null ? { chapterKey: String(raw.chapterKey) } : {}),
    remoteAvailable: raw.remoteAvailable !== false,
  };
  return normalized;
}

function serializeBrowserBooksPayload(books: readonly BookRecord[]): string | null {
  if (books.length === 0) return null;
  const defaultServerId = books[0]?.serverId;
  const defaultLibraryId = books[0]?.libraryId;
  const payload: BrowserBooksPayload = {
    ...(defaultServerId ? { serverId: defaultServerId } : {}),
    ...(defaultLibraryId !== undefined ? { libraryId: defaultLibraryId } : {}),
    books: books.map((book) =>
      serializeCompactBrowserBook(book, defaultServerId, defaultLibraryId),
    ),
  };
  return JSON.stringify(payload);
}

function readBrowserBooksSlice(legacy?: Partial<BrowserDatabaseState> | null): BookRecord[] {
  if (typeof window === 'undefined') return [];
  const rawBooks = window.localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY);
  if (rawBooks !== null) {
    const parsed = parseJsonObject<Partial<BrowserBooksPayload>>(rawBooks);
    if (!parsed || !Array.isArray(parsed.books)) return [];
    const defaultServerId = typeof parsed.serverId === 'string' ? parsed.serverId : undefined;
    const defaultLibraryId = typeof parsed.libraryId === 'number' ? parsed.libraryId : undefined;
    return parsed.books.map((row) =>
      parseCompactBrowserBook(row, defaultServerId, defaultLibraryId),
    );
  }
  const resolvedLegacy = legacy === undefined ? readLegacyBrowserState() : legacy;
  if (!resolvedLegacy || !Array.isArray(resolvedLegacy.books)) return [];
  return (resolvedLegacy.books as BookRecord[]).map((row) =>
    parseCompactBrowserBook(row, undefined, undefined),
  );
}

function serializeBrowserFingerprintsPayload(
  fingerprints: Record<string, BrowserSeriesFingerprintRow> | undefined,
): string | null {
  const rows = Object.values(fingerprints ?? {});
  if (rows.length === 0) return null;
  const defaultServerId = rows[0]?.serverId;
  const defaultLibraryId = rows[0]?.libraryId;
  const compactRows: CompactBrowserFingerprintRow[] = rows.map((row) => ({
    ...(row.serverId !== defaultServerId ? { serverId: row.serverId } : {}),
    seriesId: row.seriesId,
    ...(row.libraryId !== defaultLibraryId ? { libraryId: row.libraryId } : {}),
    ...(row.name != null ? { name: row.name } : {}),
    ...(row.format !== 3 ? { format: row.format } : {}),
    ...(row.pages !== 0 ? { pages: row.pages } : {}),
    ...(row.pagesRead !== 0 ? { pagesRead: row.pagesRead } : {}),
    ...(row.created ? { created: row.created } : {}),
    ...(row.latestReadDate !== KAVITA_EMPTY_READ_DATE
      ? { latestReadDate: row.latestReadDate }
      : {}),
    ...(row.lastChapterAddedUtc !== row.created
      ? { lastChapterAddedUtc: row.lastChapterAddedUtc }
      : {}),
    ...(row.coverToken ? { coverToken: row.coverToken } : {}),
  }));
  const payload: BrowserFingerprintsPayload = {
    ...(defaultServerId ? { serverId: defaultServerId } : {}),
    ...(defaultLibraryId !== undefined ? { libraryId: defaultLibraryId } : {}),
    fingerprints: compactRows,
  };
  return JSON.stringify(payload);
}

function readBrowserFingerprintsSlice(
  legacy?: Partial<BrowserDatabaseState> | null,
): Record<string, BrowserSeriesFingerprintRow> {
  if (typeof window === 'undefined') return {};
  const raw = window.localStorage.getItem(BROWSER_FINGERPRINTS_STORAGE_KEY);
  if (raw !== null) {
    const parsed = parseJsonObject<
      Partial<BrowserFingerprintsPayload> & Record<string, BrowserSeriesFingerprintRow>
    >(raw);
    if (!parsed) return {};
    if (Array.isArray(parsed.fingerprints)) {
      const defaultServerId = typeof parsed.serverId === 'string' ? parsed.serverId : '';
      const defaultLibraryId = typeof parsed.libraryId === 'number' ? parsed.libraryId : 0;
      const result: Record<string, BrowserSeriesFingerprintRow> = {};
      for (const row of parsed.fingerprints) {
        if (!row) continue;
        const serverId = typeof row.serverId === 'string' ? row.serverId : defaultServerId;
        const seriesId = Number(row.seriesId);
        const created = String(row.created ?? '');
        result[`${serverId}:${seriesId}`] = {
          serverId,
          seriesId,
          libraryId: row.libraryId !== undefined ? Number(row.libraryId) : defaultLibraryId,
          name: row.name ?? null,
          format: row.format === undefined ? 3 : Number(row.format),
          pages: Number(row.pages ?? 0),
          pagesRead: row.pagesRead === undefined ? 0 : row.pagesRead,
          created,
          latestReadDate:
            row.latestReadDate === undefined ? KAVITA_EMPTY_READ_DATE : String(row.latestReadDate),
          lastChapterAddedUtc:
            row.lastChapterAddedUtc === undefined ? created : String(row.lastChapterAddedUtc),
          ...(row.coverToken ? { coverToken: String(row.coverToken) } : {}),
        };
      }
      return result;
    }
    return parsed as Record<string, BrowserSeriesFingerprintRow>;
  }
  const resolvedLegacy = legacy === undefined ? readLegacyBrowserState() : legacy;
  return resolvedLegacy?.seriesFingerprints ?? {};
}

function serializeBrowserShelvesPayload(
  serverLibraries: Record<string, BrowserStoredLibraryRow[]>,
  shelves: Record<string, BrowserStoredShelfRow[]>,
): string | null {
  const hasLibraries = Object.keys(serverLibraries).length > 0;
  const hasShelves = Object.keys(shelves).length > 0;
  if (!hasLibraries && !hasShelves) return null;
  return JSON.stringify({ serverLibraries, shelves });
}

function readBrowserShelvesSlice(
  legacy?: Partial<BrowserDatabaseState> | null,
): BrowserShelvesSlice {
  if (typeof window === 'undefined') return { serverLibraries: {}, shelves: {} };
  const raw = window.localStorage.getItem(BROWSER_SHELVES_STORAGE_KEY);
  if (raw !== null) {
    const parsed = parseJsonObject<Partial<BrowserShelvesSlice>>(raw);
    return {
      serverLibraries: parsed?.serverLibraries ?? {},
      shelves: parsed?.shelves ?? {},
    };
  }
  const resolvedLegacy = legacy === undefined ? readLegacyBrowserState() : legacy;
  return {
    serverLibraries: resolvedLegacy?.serverLibraries ?? {},
    shelves: resolvedLegacy?.shelves ?? {},
  };
}

function normalizeBrowserReadingStateSlice(
  parsed: Partial<BrowserReadingStateSlice> | null,
  booksForServerIdFallback?: readonly BookRecord[],
): BrowserReadingStateSlice {
  if (!parsed) {
    return {
      serverConfig: null,
      readingState: {},
      syncQueue: {},
      preferences: {},
    };
  }
  const readingState = Object.fromEntries(
    Object.entries(parsed.readingState ?? {}).flatMap(([bookId, row]) =>
      row
        ? [
            [
              bookId,
              {
                ...row,
                chapterLabel: normalizeChapterLabel(row.chapterLabel),
                serverPageNum: parseNullableInteger(row.serverPageNum),
                serverXpath:
                  typeof row.serverXpath === 'string' && row.serverXpath ? row.serverXpath : null,
                serverUpdatedAt: normalizeKavitaUtcTimestamp(row.serverUpdatedAt),
              },
            ] as const,
          ]
        : [],
    ),
  );
  const rawQueueEntries = Object.entries(parsed.syncQueue ?? {});
  let booksById: Map<string, BookRecord> | null = null;
  if (rawQueueEntries.some(([, row]) => !row?.serverId)) {
    const resolvedBooks = booksForServerIdFallback ?? readBrowserBooksSlice();
    booksById = new Map(resolvedBooks.map((book) => [book.id, book]));
  }
  const syncQueue = Object.fromEntries(
    rawQueueEntries.map(([bookId, row]) => [
      bookId,
      {
        ...row,
        serverId: row.serverId ?? booksById?.get(bookId)?.serverId ?? '',
        revision: Number(row.revision ?? 0),
      },
    ]),
  );
  return {
    serverConfig: parsed.serverConfig ?? null,
    readingState,
    syncQueue,
    preferences: parsed.preferences ?? {},
  };
}

function readBrowserReadingStateSlice(
  legacy?: Partial<BrowserDatabaseState> | null,
  booksForServerIdFallback?: readonly BookRecord[],
): BrowserReadingStateSlice {
  if (typeof window === 'undefined') {
    return { serverConfig: null, readingState: {}, syncQueue: {}, preferences: {} };
  }
  const raw = window.localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY);
  if (raw !== null) {
    return normalizeBrowserReadingStateSlice(
      parseJsonObject<Partial<BrowserReadingStateSlice>>(raw),
      booksForServerIdFallback,
    );
  }
  const resolvedLegacy = legacy === undefined ? readLegacyBrowserState() : legacy;
  return normalizeBrowserReadingStateSlice(resolvedLegacy, booksForServerIdFallback);
}

function serializeBrowserReadingStatePayload(slice: BrowserReadingStateSlice): string {
  return JSON.stringify({
    serverConfig: slice.serverConfig,
    readingState: slice.readingState,
    syncQueue: slice.syncQueue,
    preferences: slice.preferences,
  });
}

function commitBrowserStorageEntries(
  entries: ReadonlyArray<readonly [string, string | null]>,
): boolean {
  if (typeof window === 'undefined') return false;
  const previous = new Map<string, string | null>();
  for (const [key] of entries) {
    previous.set(key, window.localStorage.getItem(key));
  }
  const written: string[] = [];
  try {
    for (const [key, nextValue] of entries) {
      const prevValue = previous.get(key) ?? null;
      if (nextValue === prevValue) continue;
      if (nextValue === null) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, nextValue);
      }
      written.push(key);
    }
    return written.length > 0;
  } catch (error) {
    for (let index = written.length - 1; index >= 0; index -= 1) {
      const key = written[index]!;
      const prevValue = previous.get(key) ?? null;
      try {
        if (prevValue === null) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(key, prevValue);
        }
      } catch {
        // Ignore rollback failures so the original storage error surfaces cleanly.
      }
    }
    throw error;
  }
}

function serializeBrowserStagedNotesPayload(
  stagedNotes: Record<string, StagedReadingNoteRecord> | undefined,
): string | null {
  const entries = Object.values(stagedNotes ?? {});
  if (entries.length === 0) return null;
  return JSON.stringify(entries);
}

function parseStagedReadingNoteRecord(raw: unknown): StagedReadingNoteRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const stagedId = typeof row.stagedId === 'string' ? row.stagedId.trim() : '';
  const serverId = typeof row.serverId === 'string' ? row.serverId.trim() : '';
  const sourceBookId = typeof row.sourceBookId === 'string' ? row.sourceBookId.trim() : '';
  if (!stagedId || !serverId || !sourceBookId) return null;
  return {
    stagedId,
    serverId,
    sourceBookId,
    title: typeof row.title === 'string' ? row.title : '',
    author: typeof row.author === 'string' && row.author.trim() ? row.author.trim() : null,
    series: typeof row.series === 'string' && row.series.trim() ? row.series.trim() : null,
    chapterKey:
      typeof row.chapterKey === 'string' && row.chapterKey.trim() ? row.chapterKey.trim() : null,
    fileName: row.fileName != null ? sanitizeEpubFileName(row.fileName) : null,
    libraryId: parseNullableInteger(row.libraryId),
    seriesId: parseNullableInteger(row.seriesId),
    chapterId: parseNullableInteger(row.chapterId),
    fileId: parseNullableInteger(row.fileId),
    bookmarksJson: typeof row.bookmarksJson === 'string' ? row.bookmarksJson : '[]',
    annotationsJson: typeof row.annotationsJson === 'string' ? row.annotationsJson : '[]',
    readingStateJson:
      typeof row.readingStateJson === 'string' && row.readingStateJson.trim()
        ? row.readingStateJson
        : null,
    updatedAt: typeof row.updatedAt === 'string' && row.updatedAt ? row.updatedAt : '',
  };
}

function readBrowserStagedNotesSlice(
  legacy?: Partial<BrowserDatabaseState> | null,
): Record<string, StagedReadingNoteRecord> {
  if (typeof window === 'undefined') return {};
  const raw = window.localStorage.getItem(BROWSER_STAGED_NOTES_STORAGE_KEY);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object'
          ? Object.values(parsed as Record<string, unknown>)
          : [];
      const result: Record<string, StagedReadingNoteRecord> = {};
      for (const item of list) {
        const normalized = parseStagedReadingNoteRecord(item);
        if (normalized) {
          result[normalized.stagedId] = normalized;
        }
      }
      return result;
    } catch {
      return {};
    }
  }
  const resolvedLegacy = legacy === undefined ? readLegacyBrowserState() : legacy;
  const legacyMap = resolvedLegacy?.stagedReadingNotes;
  if (!legacyMap || typeof legacyMap !== 'object') return {};
  const result: Record<string, StagedReadingNoteRecord> = {};
  for (const item of Object.values(legacyMap)) {
    const normalized = parseStagedReadingNoteRecord(item);
    if (normalized) {
      result[normalized.stagedId] = normalized;
    }
  }
  return result;
}

function readBrowserState(): BrowserDatabaseState {
  if (typeof window === 'undefined') return createBrowserState();
  const hasAnySplitKey =
    window.localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) !== null ||
    window.localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY) !== null ||
    window.localStorage.getItem(BROWSER_FINGERPRINTS_STORAGE_KEY) !== null ||
    window.localStorage.getItem(BROWSER_SHELVES_STORAGE_KEY) !== null ||
    window.localStorage.getItem(BROWSER_STAGED_NOTES_STORAGE_KEY) !== null;
  const legacy = readLegacyBrowserState();
  if (!hasAnySplitKey && !legacy) return createBrowserState();
  const books = readBrowserBooksSlice(legacy);
  const readingSlice = readBrowserReadingStateSlice(legacy, books);
  const stagedReadingNotes = readBrowserStagedNotesSlice(legacy);
  const seriesFingerprints = readBrowserFingerprintsSlice(legacy);
  const shelvesSlice = readBrowserShelvesSlice(legacy);

  const activeBookIds = new Set(books.map((book) => book.id));
  const legacyStaged = extractLegacyOrphanedStagedNotes(
    Object.entries(readingSlice.preferences),
    activeBookIds,
    new Date().toISOString(),
  );
  if (legacyStaged.keysToDelete.length > 0) {
    for (const key of legacyStaged.keysToDelete) {
      delete readingSlice.preferences[key];
    }
    for (const record of legacyStaged.records) {
      stagedReadingNotes[record.stagedId] = record;
    }
  }

  return {
    serverConfig: readingSlice.serverConfig,
    books,
    readingState: readingSlice.readingState,
    syncQueue: readingSlice.syncQueue,
    preferences: readingSlice.preferences,
    stagedReadingNotes,
    seriesFingerprints,
    serverLibraries: shelvesSlice.serverLibraries,
    shelves: shelvesSlice.shelves,
  };
}

function isQuotaExceededError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota/i.test(error.message)
  );
}

function writeBrowserState(state: BrowserDatabaseState): void {
  if (typeof window === 'undefined') return;
  const booksPayload = serializeBrowserBooksPayload(state.books);
  const fingerprintsPayload = serializeBrowserFingerprintsPayload(state.seriesFingerprints);
  const shelvesPayload = serializeBrowserShelvesPayload(state.serverLibraries, state.shelves);
  const stagedNotesPayload = serializeBrowserStagedNotesPayload(state.stagedReadingNotes);
  const readingPayload = serializeBrowserReadingStatePayload(state);
  const splitEntries: ReadonlyArray<readonly [string, string | null]> = [
    [BROWSER_BOOKS_STORAGE_KEY, booksPayload],
    [BROWSER_FINGERPRINTS_STORAGE_KEY, fingerprintsPayload],
    [BROWSER_SHELVES_STORAGE_KEY, shelvesPayload],
    [BROWSER_STAGED_NOTES_STORAGE_KEY, stagedNotesPayload],
    [BROWSER_READING_STATE_STORAGE_KEY, readingPayload],
    [LEGACY_BROWSER_STORAGE_KEY, null],
  ];
  try {
    commitBrowserStorageEntries(splitEntries);
  } catch (error) {
    const previousLegacy = window.localStorage.getItem(LEGACY_BROWSER_STORAGE_KEY);
    if (!previousLegacy || !isQuotaExceededError(error)) {
      throw error;
    }
    commitBrowserStorageEntries([
      [LEGACY_BROWSER_STORAGE_KEY, null],
      [BROWSER_BOOKS_STORAGE_KEY, booksPayload],
      [BROWSER_FINGERPRINTS_STORAGE_KEY, fingerprintsPayload],
      [BROWSER_SHELVES_STORAGE_KEY, shelvesPayload],
      [BROWSER_STAGED_NOTES_STORAGE_KEY, stagedNotesPayload],
      [BROWSER_READING_STATE_STORAGE_KEY, readingPayload],
    ]);
  }
}

/**
 * Browser preview commits domain slices atomically with rollback if setItem
 * throws (such as QuotaExceededError), keeping readingState, syncQueue, and
 * books consistent without leaving partial updates behind.
 */
function updateBrowserState(mutate: (state: BrowserDatabaseState) => boolean | void): boolean {
  const state = readBrowserState();
  if (mutate(state) === false) return false;
  writeBrowserState(state);
  return true;
}

function updateBrowserReadingStateSlice(
  mutate: (slice: BrowserReadingStateSlice) => boolean | void,
): boolean {
  const slice = readBrowserReadingStateSlice();
  if (mutate(slice) === false) return false;
  const payload = serializeBrowserReadingStatePayload(slice);
  commitBrowserStorageEntries([[BROWSER_READING_STATE_STORAGE_KEY, payload]]);
  return true;
}

async function openConnectionForEpoch(targetEpoch?: number): Promise<SQLiteDBConnection | null> {
  while (true) {
    if (targetEpoch !== undefined && databaseResetGeneration !== targetEpoch) {
      return null;
    }
    if (resetting) {
      await resetting;
      continue;
    }
    if (connection && connectionGeneration === databaseResetGeneration) {
      return connection;
    }
    const db = await startOpeningDatabase();
    if (targetEpoch !== undefined && databaseResetGeneration !== targetEpoch) {
      return null;
    }
    if (!resetting && db && connection === db && connectionGeneration === databaseResetGeneration) {
      return db;
    }
  }
}

export function openDatabase(): Promise<SQLiteDBConnection> {
  if (!Capacitor.isNativePlatform()) {
    return Promise.reject(new Error('Browser preview uses localStorage-backed storage.'));
  }
  return openConnectionForEpoch() as Promise<SQLiteDBConnection>;
}

async function withNativeWrite<T>(
  fallback: T,
  operation: (db: SQLiteDBConnection, targetEpoch: number) => Promise<T>,
): Promise<T> {
  const targetEpoch = databaseResetGeneration;
  const db = await openConnectionForEpoch(targetEpoch);
  if (!db || resetting || databaseResetGeneration !== targetEpoch) {
    return fallback;
  }
  return enqueueNativeWrite(async () =>
    !resetting &&
    !retiredConnections.has(db) &&
    databaseResetGeneration === targetEpoch &&
    connection === db &&
    connectionGeneration === targetEpoch
      ? operation(db, targetEpoch)
      : fallback,
  );
}

async function runNativeWriteStatement(
  statement: string,
  values: unknown[] = [],
  shouldRun?: () => boolean,
): Promise<void> {
  await withNativeWrite(undefined, async (db) => {
    if (shouldRun && !shouldRun()) return;
    await db.run(statement, values);
  });
}

const SQLITE_DB_NAME = 'turnleaf';
const SQLITE_DB_FILENAME = 'turnleafSQLite.db';
const SERVER_SCOPED_PREFERENCE_KEYS = ['libraryAuthor', 'librarySeries'] as const;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const WAL_TEARDOWN_MAX_ATTEMPTS = 3;
const WAL_TEARDOWN_RETRY_BASE_MS = 25;
const WAL_TEARDOWN_RETRY_BUSY_TIMEOUT_MS = 100;
const IOS_SQLITE_SIDECAR_FILES = SQLITE_SIDECAR_SUFFIXES.map(
  (suffix) => `${SQLITE_DB_FILENAME}${suffix}`,
).concat(`backup-${SQLITE_DB_FILENAME}`);
let walResetRefused = false;
let corruptResetPending = false;
let pendingCleanupDbUrl: string | null = null;

function isIosNativePlatform(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    typeof Capacitor.getPlatform === 'function' &&
    Capacitor.getPlatform() === 'ios'
  );
}

function isMissingFilesystemEntryError(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /does not exist|no such file|not found|enoent/i.test(message);
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

function isLockedSqliteError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
  return /database is locked|table is locked|SQLITE_BUSY|SQLITE_LOCKED|checkpoint busy/i.test(
    errorMessageOf(error),
  );
}

function isClosedSqliteError(error: unknown): boolean {
  return /not opened|is not open|database is closed|already closed/i.test(errorMessageOf(error));
}

function isCorruptSqliteError(error: unknown): boolean {
  if (isLockedSqliteError(error) || isClosedSqliteError(error)) return false;
  const code = errorCodeOf(error);
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return true;
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (errcode === 11 || errcode === 26) return true;
  return /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB|corrupt|Cannot open the DB|open_v2 failed|Database unknown/i.test(
    errorMessageOf(error),
  );
}

function isMissingSqliteConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /No available connection|Connection to .+ not available|Connection .+ does not exist/i.test(
    message,
  );
}

async function closeDatabaseHandleQuietly(
  db: Pick<SQLiteDBConnection, 'close'> | null,
  wasOpened: boolean,
): Promise<void> {
  if (!db || !wasOpened) return;
  try {
    await db.close();
  } catch {
    // Best effort only; broken handles still have their registry entry cleared.
  }
}

async function closeDatabaseHandleVerified(db: SQLiteDBConnection): Promise<void> {
  let closeError: unknown;
  try {
    await db.close();
  } catch (error) {
    closeError = error;
  }

  let isOpen: boolean | undefined;
  try {
    isOpen = (await db.isDBOpen()).result;
  } catch (error) {
    if (isMissingSqliteConnectionError(error)) return;
    throw error;
  }

  if (isOpen === false) return;
  if (closeError) throw closeError;
  throw new Error(
    isOpen === true
      ? 'Native SQLite handle remained open after close.'
      : 'Could not verify that the native SQLite handle closed before cleanup.',
  );
}

async function closeSqliteConnectionRegistryVerified(
  sqlite: Pick<SQLiteConnection, 'closeConnection' | 'isConnection'>,
): Promise<void> {
  try {
    await sqlite.closeConnection(SQLITE_DB_NAME, false);
  } catch (error) {
    if (!isMissingSqliteConnectionError(error)) throw error;
  }
  if ((await sqlite.isConnection(SQLITE_DB_NAME, false)).result) {
    throw new Error('Native SQLite connection remained registered after closeConnection().');
  }
}

async function retryPendingStartupCleanupHandles(
  sqlite: Pick<SQLiteConnection, 'closeConnection' | 'isConnection'>,
  openGeneration: number,
): Promise<void> {
  if (pendingStartupCleanupHandles.size === 0) return;

  for (const db of [...pendingStartupCleanupHandles]) {
    if (resetting || openGeneration !== databaseResetGeneration) return;
    retiredConnections.add(db);
    if (connection === db) {
      connection = null;
      connectionGeneration = -1;
    }
    if (openConnection === db) openConnection = null;

    await closeDatabaseHandleVerified(db);
    await closeSqliteConnectionRegistryVerified(sqlite);
    pendingStartupCleanupHandles.delete(db);
  }
}

async function deleteIosSqliteSidecars(): Promise<void> {
  if (!isIosNativePlatform()) return;
  const directory = Directory?.Documents ?? ('DOCUMENTS' as Directory);
  for (const path of IOS_SQLITE_SIDECAR_FILES) {
    try {
      await Filesystem.deleteFile({ path, directory });
    } catch (error) {
      if (!isMissingFilesystemEntryError(error)) {
        throw error;
      }
    }
  }
}

async function teardownOpenWalConnection(
  db: SQLiteDBConnection,
): Promise<'verified' | 'corrupt' | 'closed'> {
  let refusalError: unknown = null;
  let loweredBusyTimeout = false;
  let status: 'verified' | 'corrupt' | 'closed' = 'verified';
  for (let attempt = 0; attempt < WAL_TEARDOWN_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, WAL_TEARDOWN_RETRY_BASE_MS * attempt));
    }
    try {
      if (attempt === 0) {
        loweredBusyTimeout = true;
        await db.query(`PRAGMA busy_timeout = ${WAL_TEARDOWN_RETRY_BUSY_TIMEOUT_MS};`);
      }
      const checkpoint = await db.query('PRAGMA wal_checkpoint(TRUNCATE);');
      const checkpointRow = checkpoint.values?.[0];
      if (!checkpointRow) {
        status = 'closed';
        break;
      }
      const busy = Number(checkpointRow.busy ?? 1);
      const logFrames = Number(checkpointRow.log ?? -1);
      const checkpointedFrames = Number(checkpointRow.checkpointed ?? -1);
      if (
        !Number.isFinite(busy) ||
        busy !== 0 ||
        (logFrames > 0 && checkpointedFrames !== logFrames)
      ) {
        refusalError = new Error(
          `WAL checkpoint busy or incomplete (busy=${String(checkpointRow.busy ?? 'unknown')}, log=${String(checkpointRow.log ?? 'unknown')}, checkpointed=${String(checkpointRow.checkpointed ?? 'unknown')}).`,
        );
        continue;
      }
      const modeResult = await db.query('PRAGMA journal_mode = DELETE;');
      const journalMode = modeResult.values?.[0]?.journal_mode;
      const normalizedMode = typeof journalMode === 'string' ? journalMode.toLowerCase() : '';
      if (normalizedMode !== 'delete' && normalizedMode !== 'memory') {
        refusalError = new Error(
          `SQLite refused journal_mode=DELETE transition (journal_mode=${String(journalMode ?? 'unknown')}).`,
        );
        continue;
      }
      refusalError = null;
      break;
    } catch (error) {
      if (isClosedSqliteError(error)) {
        status = 'closed';
        break;
      }
      if (isCorruptSqliteError(error)) {
        status = 'corrupt';
        break;
      }
      refusalError = error;
    }
  }

  if (refusalError !== null) {
    walResetRefused = true;
    if (loweredBusyTimeout) {
      await db.query('PRAGMA busy_timeout = 5000;').catch(() => undefined);
    }
    throw refusalError;
  }

  pendingStartupCleanupHandles.add(db);
  await closeDatabaseHandleVerified(db);
  pendingStartupCleanupHandles.delete(db);
  return status;
}

async function openProbeConnectionWithRetry(db: SQLiteDBConnection): Promise<void> {
  for (let attempt = 0; attempt < WAL_TEARDOWN_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, WAL_TEARDOWN_RETRY_BASE_MS * attempt));
    }
    try {
      await db.open();
      return;
    } catch (error) {
      if (!isLockedSqliteError(error) || attempt + 1 >= WAL_TEARDOWN_MAX_ATTEMPTS) {
        throw error;
      }
    }
  }
}

async function getOrCreateRawConnection(
  sqlite: Pick<
    SQLiteConnection,
    'checkConnectionsConsistency' | 'isConnection' | 'retrieveConnection' | 'createConnection'
  >,
): Promise<SQLiteDBConnection> {
  const consistency = await sqlite.checkConnectionsConsistency();
  const existing = (await sqlite.isConnection(SQLITE_DB_NAME, false)).result;
  if (consistency.result && existing) {
    return sqlite.retrieveConnection(SQLITE_DB_NAME, false);
  }
  try {
    return await sqlite.createConnection(SQLITE_DB_NAME, false, 'no-encryption', 1, false);
  } catch (error) {
    if (/already exists/i.test(errorMessageOf(error))) {
      return sqlite.retrieveConnection(SQLITE_DB_NAME, false);
    }
    throw error;
  }
}

async function readConnectionFileUrlQuietly(
  db: Pick<SQLiteDBConnection, 'getUrl'> | null,
): Promise<string | null> {
  if (!db || typeof db.getUrl !== 'function') return null;
  try {
    const result = await db.getUrl();
    const url = typeof result?.url === 'string' ? result.url.trim() : '';
    return url.startsWith('file://') && url.length > 'file://'.length ? url : null;
  } catch {
    return null;
  }
}

function buildSqliteCompanionUrls(dbUrl: string): string[] {
  const slashIndex = dbUrl.lastIndexOf('/');
  const fileName = dbUrl.slice(slashIndex + 1);
  if (slashIndex < 'file://'.length || fileName !== SQLITE_DB_FILENAME) {
    throw new Error('Native SQLite returned an unexpected database file URL.');
  }
  const parentUrl = dbUrl.slice(0, slashIndex);
  return [
    ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${dbUrl}${suffix}`),
    `${parentUrl}/backup-${fileName}`,
    dbUrl,
  ];
}

async function deleteFilesystemTarget(path: string, directory?: Directory): Promise<void> {
  try {
    if (directory === undefined) {
      await Filesystem.deleteFile({ path });
    } else {
      await Filesystem.deleteFile({ path, directory });
    }
  } catch (error) {
    if (!isMissingFilesystemEntryError(error)) throw error;
  }
}

async function unlinkDatabaseAndSidecars(dbUrl: string | null): Promise<void> {
  if (isIosNativePlatform()) {
    const directory = Directory?.Documents ?? ('DOCUMENTS' as Directory);
    for (const path of [...IOS_SQLITE_SIDECAR_FILES, SQLITE_DB_FILENAME]) {
      await deleteFilesystemTarget(path, directory);
    }
    return;
  }
  if (!dbUrl) {
    throw new Error('Could not resolve the native SQLite file URL for corrupt database cleanup.');
  }
  for (const path of buildSqliteCompanionUrls(dbUrl)) {
    await deleteFilesystemTarget(path);
  }
}
async function deleteNativeDatabaseFiles(
  sqlite: Pick<
    SQLiteConnection,
    'checkConnectionsConsistency' | 'isConnection' | 'retrieveConnection' | 'createConnection'
  > &
    Pick<SQLiteConnection, 'closeConnection'>,
  initialDbUrl: string | null,
  forceDirectFileUnlink: boolean,
): Promise<void> {
  if (forceDirectFileUnlink) {
    await closeSqliteConnectionRegistryVerified(sqlite);
    await unlinkDatabaseAndSidecars(initialDbUrl);
    return;
  }

  let dbUrl = initialDbUrl;
  let registryClosed = false;
  const closeRegistry = async (): Promise<void> => {
    if (registryClosed) return;
    await closeSqliteConnectionRegistryVerified(sqlite);
    registryClosed = true;
  };
  try {
    try {
      await CapacitorSQLite.deleteDatabase({ database: SQLITE_DB_NAME, readonly: false });
    } catch (error) {
      if (isMissingSqliteConnectionError(error)) {
        const rawConn = await getOrCreateRawConnection(sqlite);
        dbUrl ??= await readConnectionFileUrlQuietly(rawConn);
        try {
          await CapacitorSQLite.deleteDatabase({ database: SQLITE_DB_NAME, readonly: false });
        } catch (deleteError) {
          if (!isCorruptSqliteError(deleteError)) throw deleteError;
          corruptResetPending = true;
          await closeRegistry();
          await unlinkDatabaseAndSidecars(dbUrl);
          return;
        }
      } else if (isCorruptSqliteError(error)) {
        corruptResetPending = true;
        await closeRegistry();
        await unlinkDatabaseAndSidecars(dbUrl);
        return;
      } else {
        throw error;
      }
    }

    await closeRegistry();
    await deleteIosSqliteSidecars();
  } finally {
    await closeRegistry();
  }
}

function startOpeningDatabase(): Promise<SQLiteDBConnection | null> {
  if (opening) return opening;
  const openGeneration = databaseResetGeneration;
  let finished = false;
  let currentOpening: Promise<SQLiteDBConnection | null> | null = null;
  const pending = (async (): Promise<SQLiteDBConnection | null> => {
    try {
      const db = await openNativeDatabase(openGeneration);
      if (
        !db ||
        resetting ||
        retiredConnections.has(db) ||
        openGeneration !== databaseResetGeneration
      ) {
        if (db && !resetting && !retiredConnections.has(db)) {
          retiredConnections.add(db);
          if (openConnection === db) openConnection = null;
          await closeDatabaseHandleQuietly(db, true);
        }
        return null;
      }
      connection = db;
      connectionGeneration = openGeneration;
      openConnection = db;
      return db;
    } finally {
      finished = true;
      if (opening !== null && opening === currentOpening) opening = null;
    }
  })();
  currentOpening = pending;
  if (!finished) opening = pending;
  return pending;
}

/**
 * Open and configure the native SQLite connection outside of any transaction.
 *
 * Durability assessment (`PRAGMA journal_mode = WAL` + `PRAGMA synchronous = NORMAL`):
 * - Corruption safety: in WAL mode, `NORMAL` fsyncs WAL checkpoints before overwriting main-DB
 *   pages, keeping database structure corruption-safe across app crashes and sudden power loss.
 * - App crash / force-stop durability: committed WAL frames are written immediately to the OS
 *   page cache, so process kills, WebView terminations, and `am force-stop` retain commits.
 * - Power-loss trade-off: `NORMAL` skips per-commit `fsync`/`F_FULLFSYNC` so frequent debounced
 *   page-turn writes do not stall on mobile or e-ink flash storage. A sudden device power loss
 *   or kernel panic before OS writeback or the next WAL checkpoint can roll back the most recent
 *   uncheckpointed local transactions (`reading_state` + `sync_queue` atomically, or recent
 *   `preferences`/`server_config` updates), while server-synced state, Keychain/Keystore API
 *   keys, and staged EPUB files on disk remain intact.
 */
async function openNativeDatabase(openGeneration: number): Promise<SQLiteDBConnection | null> {
  let releaseDbOpen: () => void = () => undefined;
  const currentDbOpen = new Promise<void>((resolve) => {
    releaseDbOpen = resolve;
  });
  activeDbOpen = currentDbOpen;
  try {
    const sqlite = new SQLiteConnection(CapacitorSQLite);
    await retryPendingStartupCleanupHandles(sqlite, openGeneration);
    if (resetting || openGeneration !== databaseResetGeneration) return null;

    let db: SQLiteDBConnection | null = null;
    let reuseOpenConnection = false;
    if (openConnection && !connection) {
      const staleOpen = openConnection;
      try {
        if (!corruptResetPending && (await staleOpen.isDBOpen()).result) {
          db = staleOpen;
          reuseOpenConnection = true;
          retiredConnections.delete(staleOpen);
        }
      } catch (error) {
        if (!isMissingSqliteConnectionError(error) && !isClosedSqliteError(error)) throw error;
      }
      if (resetting || openGeneration !== databaseResetGeneration) return null;
      if (!db) {
        pendingStartupCleanupHandles.add(staleOpen);
        await retryPendingStartupCleanupHandles(sqlite, openGeneration);
        if (resetting || openGeneration !== databaseResetGeneration) return null;
      }
    }

    if (!db) {
      const consistency = await sqlite.checkConnectionsConsistency();
      if (resetting || openGeneration !== databaseResetGeneration) return null;
      const existing = (await sqlite.isConnection(SQLITE_DB_NAME, false)).result;
      if (resetting || openGeneration !== databaseResetGeneration) return null;
      db =
        consistency.result && existing
          ? await sqlite.retrieveConnection(SQLITE_DB_NAME, false)
          : await sqlite.createConnection(SQLITE_DB_NAME, false, 'no-encryption', 1, false);
    }

    const startupDb = db;
    pendingStartupCleanupHandles.add(startupDb);
    if (resetting || openGeneration !== databaseResetGeneration) return null;

    try {
      if (!reuseOpenConnection) await startupDb.open();
      retiredConnections.delete(startupDb);
      openConnection = startupDb;
      if (resetting || openGeneration !== databaseResetGeneration) {
        return null;
      }
      const walResult = await startupDb.query('PRAGMA journal_mode = WAL;');
      const journalMode = walResult.values?.[0]?.journal_mode;
      const normalizedMode = typeof journalMode === 'string' ? journalMode.toLowerCase() : '';
      // File-backed native databases transition to 'wal'; ':memory:' SQLite test harnesses retain 'memory'.
      if (normalizedMode !== 'wal' && normalizedMode !== 'memory') {
        throw new Error(
          `SQLite refused WAL journal mode (journal_mode=${String(journalMode ?? 'unknown')}).`,
        );
      }
      if (resetting || openGeneration !== databaseResetGeneration) {
        return null;
      }
      await startupDb.execute('PRAGMA synchronous = NORMAL;', false);
      if (resetting || openGeneration !== databaseResetGeneration) {
        return null;
      }
      await startupDb.query('PRAGMA busy_timeout = 5000;');
      if (resetting || openGeneration !== databaseResetGeneration) {
        return null;
      }
      await migrateDatabase(startupDb);
      pendingStartupCleanupHandles.delete(startupDb);
      return startupDb;
    } catch (error) {
      if (openConnection === startupDb) {
        openConnection = null;
      }
      retiredConnections.add(startupDb);
      try {
        await closeDatabaseHandleVerified(startupDb);
        await closeSqliteConnectionRegistryVerified(sqlite);
        pendingStartupCleanupHandles.delete(startupDb);
      } catch {
        // Keep the handle reachable so reset can verify closure before deleting its files.
      }
      throw error;
    }
  } finally {
    if (activeDbOpen === currentDbOpen) {
      activeDbOpen = null;
    }
    releaseDbOpen();
  }
}

export async function resetLocalDatabase(): Promise<void> {
  advanceSyncStorageEpoch();
  clearPendingPreferenceState();
  if (!Capacitor.isNativePlatform()) {
    await clearUnconfirmedUploads();
    writeBrowserState(createBrowserState());
    clearServerLineageRemaps();
    clearBootThemeCache();
    return;
  }

  const previousReset = resetting;
  let releaseReset: () => void = () => undefined;
  const currentReset = new Promise<void>((resolve) => {
    releaseReset = resolve;
  });
  resetting = currentReset;
  opening = null;

  try {
    if (previousReset) {
      await previousReset;
    }
    const inFlightOpen = activeDbOpen;
    if (inFlightOpen) {
      await inFlightOpen;
    }
    let pending = nativeTransactionQueue;
    await pending;
    while (nativeTransactionQueue !== pending) {
      pending = nativeTransactionQueue;
      await pending;
    }

    const sqlite = new SQLiteConnection(CapacitorSQLite);
    const handlesToClose = new Set(pendingStartupCleanupHandles);
    if (connection) handlesToClose.add(connection);
    if (openConnection) handlesToClose.add(openConnection);
    let dbUrl = pendingCleanupDbUrl;
    let verifiedOnDiskTeardown = false;
    let forceDirectFileUnlink = corruptResetPending;

    connection = null;
    connectionGeneration = -1;
    opening = null;
    for (const db of handlesToClose) {
      openConnection = db;
      retiredConnections.add(db);
      dbUrl ??= await readConnectionFileUrlQuietly(db);
      if (dbUrl) pendingCleanupDbUrl = dbUrl;
      // Leave the known handle reachable when a reader blocks the checkpoint.
      const status = await teardownOpenWalConnection(db);
      if (status === 'verified') verifiedOnDiskTeardown = true;
      if (status === 'corrupt') {
        corruptResetPending = true;
        forceDirectFileUnlink = true;
      }
      pendingStartupCleanupHandles.delete(db);
      if (openConnection === db) openConnection = null;
    }
    if (!verifiedOnDiskTeardown && !forceDirectFileUnlink) {
      const hasIsDatabaseCheck = typeof CapacitorSQLite.isDatabase === 'function';
      const dbExistsOnDisk = hasIsDatabaseCheck
        ? Boolean((await CapacitorSQLite.isDatabase({ database: SQLITE_DB_NAME })).result)
        : true;
      if (dbExistsOnDisk || walResetRefused) {
        const probeDb = await getOrCreateRawConnection(sqlite);
        dbUrl ??= await readConnectionFileUrlQuietly(probeDb);
        if (dbUrl) pendingCleanupDbUrl = dbUrl;
        openConnection = probeDb;
        try {
          await openProbeConnectionWithRetry(probeDb);
        } catch (error) {
          const probeOpenCorrupt = isCorruptSqliteError(error);
          if (isLockedSqliteError(error)) walResetRefused = true;
          if (probeOpenCorrupt) {
            corruptResetPending = true;
            forceDirectFileUnlink = true;
          }
          await closeDatabaseHandleVerified(probeDb);
          if (!probeOpenCorrupt) await closeSqliteConnectionRegistryVerified(sqlite);
          if (openConnection === probeDb) openConnection = null;
          if (!probeOpenCorrupt) throw error;
        }

        if (!forceDirectFileUnlink) {
          let probeStatus: 'verified' | 'corrupt' | 'closed';
          try {
            probeStatus = await teardownOpenWalConnection(probeDb);
          } catch (error) {
            await closeDatabaseHandleVerified(probeDb);
            await closeSqliteConnectionRegistryVerified(sqlite);
            if (openConnection === probeDb) openConnection = null;
            throw error;
          }
          if (openConnection === probeDb) openConnection = null;
          if (probeStatus === 'verified') {
            verifiedOnDiskTeardown = true;
          } else if (probeStatus === 'corrupt') {
            corruptResetPending = true;
            forceDirectFileUnlink = true;
          } else {
            walResetRefused = true;
            throw new Error(
              'WAL checkpoint verification failed because probe connection closed unexpectedly.',
            );
          }
        }
      }
    }

    await deleteNativeDatabaseFiles(sqlite, dbUrl, forceDirectFileUnlink);
    walResetRefused = false;
    corruptResetPending = false;
    pendingCleanupDbUrl = null;
    await clearUnconfirmedUploads();
    clearServerLineageRemaps();
    clearBootThemeCache();
  } catch (error) {
    throw new Error(`Could not reset local storage: ${String(error)}`, { cause: error });
  } finally {
    if (resetting === currentReset) {
      resetting = null;
    }
    releaseReset();
  }
}

export type MigrationConnection = Pick<SQLiteDBConnection, 'execute' | 'getVersion'> &
  Partial<Pick<SQLiteDBConnection, 'query' | 'executeSet'>>;

const LATEST_SCHEMA_VERSION = migrations[migrations.length - 1]!.version;
const V1_READING_STATE_COLUMNS = [
  { name: 'chapter_label', definition: 'TEXT' },
  { name: 'server_page_num', definition: 'INTEGER' },
  { name: 'server_xpath', definition: 'TEXT' },
  { name: 'server_updated_at', definition: 'TEXT' },
] as const;
const REQUIRED_BOOK_COLUMNS = [
  ...V8_BOOK_COLUMNS,
  ...V9_BOOK_COLUMNS,
  ...V10_BOOK_COLUMNS,
  ...V12_BOOK_COLUMNS,
  ...V14_BOOK_COLUMNS,
] as const;
const COORDINATED_PREDECESSOR_BOOK_COLUMNS = [
  ...V8_BOOK_COLUMNS,
  ...V9_BOOK_COLUMNS,
  ...V10_BOOK_COLUMNS,
] as const;
const ALTER_TABLE_ADD_COLUMN_PATTERN =
  /^ALTER\s+TABLE\s+["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\s+ADD\s+(?:COLUMN\s+)?["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\s+[\s\S]+$/i;

function isMissingColumnError(error: unknown): boolean {
  return String(error).toLowerCase().includes('no such column');
}

function isMissingTableError(error: unknown, tableName: string): boolean {
  return String(error).toLowerCase().includes(`no such table: ${tableName.toLowerCase()}`);
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (char === "'") {
      if (inSingleQuote && sql[index + 1] === "'") {
        current += "''";
        index += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
    }
    if (char === ';' && !inSingleQuote) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += char;
  }
  const trailing = current.trim();
  if (trailing) statements.push(trailing);
  return statements;
}

async function queryExistingTableColumns(
  db: Pick<SQLiteDBConnection, 'query'>,
  table: string,
): Promise<Set<string>> {
  if (!SAFE_SQL_IDENTIFIER.test(table)) {
    throw new Error(`Unsafe SQLite table identifier: ${table}`);
  }
  const result = await db.query(`PRAGMA table_info('${table}');`);
  const columns = new Set<string>();
  for (const row of result.values ?? []) {
    if (typeof row.name === 'string' && row.name) {
      columns.add(row.name.toLowerCase());
    }
  }
  return columns;
}

async function queryExistingBookColumns(
  db: Pick<SQLiteDBConnection, 'query'>,
): Promise<Set<string> | null> {
  const columns = await queryExistingTableColumns(db, 'books');
  return columns.size > 0 ? columns : null;
}

async function hasBooksServerFileIndex(db: Pick<SQLiteDBConnection, 'query'>): Promise<boolean> {
  const rows = (await db.query("PRAGMA index_list('books');")).values ?? [];
  return rows.some((row) => String(row.name) === BOOKS_SERVER_FILE_INDEX_NAME);
}

async function buildIdempotentMigrationSql(
  db: Partial<Pick<SQLiteDBConnection, 'query'>>,
  migration: (typeof migrations)[number],
  columnsByTable: Map<string, Set<string>>,
  currentVersion = 0,
): Promise<{ sql: string; commitStagedColumns: () => void }> {
  if (typeof db.query !== 'function') {
    return { sql: migration.statements.trim(), commitStagedColumns: () => {} };
  }
  const parsed = splitSqlStatements(migration.statements).map((statement) => {
    const match = ALTER_TABLE_ADD_COLUMN_PATTERN.exec(statement);
    return match
      ? { statement, table: match[1]!.toLowerCase(), column: match[2]!.toLowerCase() }
      : { statement, table: null, column: null };
  });
  const tablesToInspect = new Set<string>();
  for (const item of parsed) {
    if (item.table && !columnsByTable.has(item.table)) {
      tablesToInspect.add(item.table);
    }
  }
  for (const table of tablesToInspect) {
    columnsByTable.set(table, await queryExistingTableColumns({ query: db.query.bind(db) }, table));
  }

  const booksColumns = columnsByTable.get('books');
  const readingStateColumns = columnsByTable.get('reading_state');
  const pendingColumnsByTable = new Map<string, Set<string>>();
  const hasColumn = (table: string, column: string): boolean =>
    Boolean(
      columnsByTable.get(table)?.has(column) || pendingColumnsByTable.get(table)?.has(column),
    );
  const stageColumn = (table: string, column: string): void => {
    let staged = pendingColumnsByTable.get(table);
    if (!staged) {
      staged = new Set<string>();
      pendingColumnsByTable.set(table, staged);
    }
    staged.add(column);
  };

  const predecessorReadingStateStatements =
    migration.version === 7 && readingStateColumns && readingStateColumns.size > 0
      ? V1_READING_STATE_COLUMNS.flatMap((column) => {
          if (hasColumn('reading_state', column.name)) return [];
          stageColumn('reading_state', column.name);
          return [`ALTER TABLE reading_state ADD COLUMN ${column.name} ${column.definition};`];
        })
      : [];
  const predecessorBookColumns =
    migration.version === V9_MIGRATION_VERSION
      ? V8_BOOK_COLUMNS
      : migration.version === V10_MIGRATION_VERSION
        ? [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]
        : migration.version === V12_MIGRATION_VERSION &&
            currentVersion >= V10_MIGRATION_VERSION &&
            booksColumns?.has('server_id')
          ? COORDINATED_PREDECESSOR_BOOK_COLUMNS
          : migration.version === V14_MIGRATION_VERSION
            ? [...COORDINATED_PREDECESSOR_BOOK_COLUMNS, ...V12_BOOK_COLUMNS]
            : [];
  let addedMissingV9Column = false;
  const predecessorStatements = [
    ...predecessorReadingStateStatements,
    ...(booksColumns && booksColumns.size > 0
      ? predecessorBookColumns.flatMap((column) => {
          if (hasColumn('books', column.name)) return [];
          stageColumn('books', column.name);
          if (V9_BOOK_COLUMNS.some((v9Column) => v9Column.name === column.name)) {
            addedMissingV9Column = true;
          }
          return [`ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`];
        })
      : []),
  ];
  const missingV9Index =
    booksColumns &&
    booksColumns.size > 0 &&
    (((migration.version === V10_MIGRATION_VERSION ||
      (migration.version === V12_MIGRATION_VERSION && currentVersion >= V10_MIGRATION_VERSION)) &&
      (addedMissingV9Column || !(await hasBooksServerFileIndex({ query: db.query.bind(db) })))) ||
      (migration.version === V14_MIGRATION_VERSION && addedMissingV9Column))
      ? [BOOKS_SERVER_FILE_INDEX_SQL]
      : [];
  const missingCatchupColumns =
    migration.version === V14_MIGRATION_VERSION &&
    currentVersion > V9_MIGRATION_VERSION &&
    booksColumns &&
    booksColumns.size > 0
      ? REQUIRED_BOOK_COLUMNS.filter((column) => !hasColumn('books', column.name))
      : [];
  const catchupStatements = [
    ...missingCatchupColumns.map((column) => {
      stageColumn('books', column.name);
      return `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`;
    }),
    ...(missingCatchupColumns.some((column) =>
      V9_BOOK_COLUMNS.some((v9Column) => v9Column.name === column.name),
    )
      ? [BOOKS_SERVER_FILE_INDEX_SQL]
      : []),
  ];

  let skippedColumn = false;
  const prefixStatements = [...predecessorStatements, ...missingV9Index, ...catchupStatements];
  const kept: string[] = [...prefixStatements];
  for (const item of parsed) {
    if (item.table && item.column) {
      if (hasColumn(item.table, item.column)) {
        skippedColumn = true;
        continue;
      }
      stageColumn(item.table, item.column);
    }
    kept.push(`${item.statement};`);
  }
  const sql =
    !skippedColumn && prefixStatements.length === 0 ? migration.statements.trim() : kept.join('\n');
  return {
    sql,
    commitStagedColumns() {
      for (const [table, cols] of pendingColumnsByTable) {
        const existing = columnsByTable.get(table);
        if (existing) {
          for (const col of cols) existing.add(col);
        } else {
          columnsByTable.set(table, new Set(cols));
        }
      }
    },
  };
}

function buildBookSchemaReconciliationStatements(
  existingColumns: ReadonlySet<string>,
  targetVersion: number,
): string {
  const missingColumns = REQUIRED_BOOK_COLUMNS.filter(
    (column) => !existingColumns.has(column.name),
  );
  return [
    ...missingColumns.map(
      (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
    ),
    BOOKS_SERVER_FILE_INDEX_SQL,
    `PRAGMA user_version = ${targetVersion};`,
  ].join('\n');
}

const LEGACY_ANNOTATION_COLUMN_COUNT = 23;
const LEGACY_BOOKMARK_COLUMN_COUNT = 20;
const LEGACY_HISTORY_COLUMN_COUNT = 9;

function legacyAnnotationValues(record: LegacyAnnotationRecord): unknown[] {
  return [
    record.id,
    record.bookId,
    record.remoteId,
    record.cfi,
    record.xpath,
    record.endingXPath,
    record.pageNumber,
    record.slotIndex,
    record.containsSpoiler ? 1 : 0,
    record.context,
    record.chapterTitle,
    record.href,
    record.percentage,
    record.excerpt,
    record.note,
    record.createdAt,
    record.updatedAt,
    record.remoteUpdatedAt,
    record.syncState,
    record.syncRevision,
    record.attemptCount,
    record.lastAttemptAt,
    record.lastError,
  ];
}

function legacyBookmarkValues(record: LegacyBookmarkRecord): unknown[] {
  return [
    record.id,
    record.bookId,
    record.remoteId,
    record.cfi,
    record.xpath,
    record.href,
    record.percentage,
    record.pageNumber,
    record.label,
    record.chapterTitle,
    record.excerpt,
    record.remoteTitle,
    record.remotePageNumber,
    record.savedAt,
    record.updatedAt,
    record.syncState,
    record.syncRevision,
    record.attemptCount,
    record.lastAttemptAt,
    record.lastError,
  ];
}

function legacyHistoryValues(record: LegacyHistoryRecord): unknown[] {
  return [
    record.bookId,
    record.entry.id,
    record.entry.cfi,
    record.entry.href,
    record.entry.percentage,
    record.entry.label,
    record.entry.chapter?.replace(/\s+/g, ' ').trim() || null,
    record.entry.excerpt?.replace(/\s+/g, ' ').trim() || null,
    record.entry.savedAt,
  ];
}

function chunkDistinctKeyRecords<T>(
  records: readonly T[],
  maxRowsPerStatement: number,
  getConflictKey: (record: T) => string,
): T[][] {
  if (records.length === 0) return [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let seenKeys = new Set<string>();
  for (const record of records) {
    const key = getConflictKey(record);
    if (current.length >= maxRowsPerStatement || seenKeys.has(key)) {
      chunks.push(current);
      current = [];
      seenKeys = new Set<string>();
    }
    current.push(record);
    seenKeys.add(key);
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function insertLegacyAnnotationTask(record: LegacyAnnotationRecord): capTask {
  return {
    statement: `INSERT INTO annotations
      (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
       contains_spoiler, context, chapter_title, href, percentage, excerpt, note,
       created_at, updated_at, remote_updated_at, sync_state, sync_revision,
       attempt_count, last_attempt_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: legacyAnnotationValues(record),
  };
}

function insertLegacyBookmarkTask(record: LegacyBookmarkRecord, includeV17Columns = true): capTask {
  if (!includeV17Columns) {
    return {
      statement: `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
         excerpt, remote_title, remote_page_number, saved_at, updated_at, sync_state,
         sync_revision, attempt_count, last_attempt_at, last_error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: [
        record.id,
        record.bookId,
        record.remoteId,
        record.cfi,
        record.xpath,
        record.href,
        record.percentage,
        record.pageNumber,
        record.label,
        record.excerpt,
        record.remoteTitle,
        record.remotePageNumber,
        record.savedAt,
        record.updatedAt,
        record.syncState,
        record.syncRevision,
        record.attemptCount,
        record.lastAttemptAt,
        record.lastError,
      ],
    };
  }
  return {
    statement: `INSERT INTO bookmarks
      (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
       chapter_title, excerpt, remote_title, remote_page_number, saved_at, updated_at, sync_state,
       sync_revision, attempt_count, last_attempt_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: legacyBookmarkValues(record),
  };
}

function insertLegacyHistoryTask(record: LegacyHistoryRecord, includeV17Columns = true): capTask {
  if (!includeV17Columns) {
    return {
      statement: `INSERT INTO reading_history
        (book_id, id, cfi, href, percentage, label, saved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      values: [
        record.bookId,
        record.entry.id,
        record.entry.cfi,
        record.entry.href,
        record.entry.percentage,
        record.entry.label,
        record.entry.savedAt,
      ],
    };
  }
  return {
    statement: `INSERT INTO reading_history
      (book_id, id, cfi, href, percentage, label, chapter_title, excerpt, saved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: legacyHistoryValues(record),
  };
}

function upsertLegacyAnnotationTasks(records: readonly LegacyAnnotationRecord[]): capTask[] {
  const maxRows = Math.max(
    1,
    Math.floor(SQLITE_PARAMETER_CHUNK_SIZE / LEGACY_ANNOTATION_COLUMN_COUNT),
  );
  const rowPlaceholder = `(${placeholders(LEGACY_ANNOTATION_COLUMN_COUNT)})`;
  return chunkDistinctKeyRecords(records, maxRows, (record) => record.id).map((chunk) => ({
    statement: `INSERT INTO annotations
      (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
       contains_spoiler, context, chapter_title, href, percentage, excerpt, note,
       created_at, updated_at, remote_updated_at, sync_state, sync_revision,
       attempt_count, last_attempt_at, last_error)
      VALUES ${chunk.map(() => rowPlaceholder).join(', ')} ON CONFLICT(id) DO UPDATE SET
      cfi=excluded.cfi, chapter_title=excluded.chapter_title,
      href=excluded.href, percentage=excluded.percentage,
      excerpt=excluded.excerpt, note=excluded.note, created_at=excluded.created_at,
      updated_at=excluded.updated_at,
      sync_state=CASE WHEN annotations.remote_id IS NULL THEN 'pending_create' ELSE 'pending_update' END,
      sync_revision=annotations.sync_revision+1, attempt_count=0,
      last_attempt_at=NULL, last_error=NULL
      WHERE annotations.sync_state = 'pending_delete'
         OR annotations.cfi IS NOT excluded.cfi
         OR annotations.chapter_title IS NOT excluded.chapter_title
         OR annotations.href IS NOT excluded.href
         OR annotations.percentage IS NOT excluded.percentage
         OR annotations.excerpt IS NOT excluded.excerpt
         OR annotations.note IS NOT excluded.note
         OR annotations.created_at IS NOT excluded.created_at`,
    values: chunk.flatMap(legacyAnnotationValues),
  }));
}

function upsertLegacyBookmarkTasks(records: readonly LegacyBookmarkRecord[]): capTask[] {
  const maxRows = Math.max(
    1,
    Math.floor(SQLITE_PARAMETER_CHUNK_SIZE / LEGACY_BOOKMARK_COLUMN_COUNT),
  );
  const rowPlaceholder = `(${placeholders(LEGACY_BOOKMARK_COLUMN_COUNT)})`;
  return chunkDistinctKeyRecords(records, maxRows, (record) => record.id).map((chunk) => ({
    statement: `INSERT INTO bookmarks
      (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
       chapter_title, excerpt, remote_title, remote_page_number, saved_at, updated_at, sync_state,
       sync_revision, attempt_count, last_attempt_at, last_error)
      VALUES ${chunk.map(() => rowPlaceholder).join(', ')} ON CONFLICT(id) DO UPDATE SET
      cfi=excluded.cfi, href=excluded.href,
      percentage=excluded.percentage, label=excluded.label,
      chapter_title=COALESCE(excluded.chapter_title, bookmarks.chapter_title),
      excerpt=CASE WHEN excluded.excerpt != '' THEN excluded.excerpt ELSE bookmarks.excerpt END,
      saved_at=excluded.saved_at, updated_at=excluded.updated_at,
      sync_state=CASE WHEN bookmarks.remote_id IS NULL THEN 'pending_create' ELSE 'pending_update' END,
      sync_revision=bookmarks.sync_revision+1, attempt_count=0,
      last_attempt_at=NULL, last_error=NULL
      WHERE bookmarks.sync_state = 'pending_delete'
         OR bookmarks.cfi IS NOT excluded.cfi
         OR bookmarks.href IS NOT excluded.href
         OR bookmarks.percentage IS NOT excluded.percentage
         OR bookmarks.label IS NOT excluded.label
         OR (excluded.chapter_title IS NOT NULL AND bookmarks.chapter_title IS NOT excluded.chapter_title)
         OR (excluded.excerpt != '' AND bookmarks.excerpt IS NOT excluded.excerpt)
         OR bookmarks.saved_at IS NOT excluded.saved_at`,
    values: chunk.flatMap(legacyBookmarkValues),
  }));
}

function upsertLegacyHistoryTasks(records: readonly LegacyHistoryRecord[]): capTask[] {
  const maxRows = Math.max(
    1,
    Math.floor(SQLITE_PARAMETER_CHUNK_SIZE / LEGACY_HISTORY_COLUMN_COUNT),
  );
  const rowPlaceholder = `(${placeholders(LEGACY_HISTORY_COLUMN_COUNT)})`;
  return chunkDistinctKeyRecords(
    records,
    maxRows,
    (record) => `${record.bookId}\0${record.entry.id}`,
  ).map((chunk) => ({
    statement: `INSERT INTO reading_history
      (book_id, id, cfi, href, percentage, label, chapter_title, excerpt, saved_at)
      VALUES ${chunk.map(() => rowPlaceholder).join(', ')} ON CONFLICT(book_id, id) DO UPDATE SET
      cfi=excluded.cfi, href=excluded.href, percentage=excluded.percentage,
      label=excluded.label, chapter_title=excluded.chapter_title,
      excerpt=excluded.excerpt, saved_at=excluded.saved_at
      WHERE reading_history.cfi IS NOT excluded.cfi
         OR reading_history.href IS NOT excluded.href
         OR reading_history.percentage IS NOT excluded.percentage
         OR reading_history.label IS NOT excluded.label
         OR reading_history.chapter_title IS NOT excluded.chapter_title
         OR reading_history.excerpt IS NOT excluded.excerpt
         OR reading_history.saved_at IS NOT excluded.saved_at`,
    values: chunk.flatMap(legacyHistoryValues),
  }));
}

function legacyRecordId(bookId: string, id: string): string {
  const prefix = `${bookId}:`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function preferenceRowsToRawValue(
  prefix: ReaderPreferencePrefix,
  bookId: string,
  rows: readonly Record<string, unknown>[],
): string | undefined {
  if (rows.length === 0) return undefined;
  const records = rows.map((row) => {
    if (prefix === 'readerAnnotations:') {
      const createdAt = String(row.created_at);
      const updatedAt =
        row.updated_at != null && String(row.updated_at).trim() !== ''
          ? String(row.updated_at)
          : undefined;
      return {
        id: legacyRecordId(bookId, String(row.id)),
        cfi: String(row.cfi),
        excerpt: String(row.excerpt),
        note: String(row.note),
        createdAt,
        ...(updatedAt && updatedAt !== createdAt ? { updatedAt } : {}),
        ...(row.href != null ? { href: String(row.href) } : {}),
        ...(row.chapter_title != null ? { chapter: String(row.chapter_title) } : {}),
        ...(row.percentage != null ? { percentage: Number(row.percentage) } : {}),
      };
    }
    const savedAt = String(row.saved_at);
    const updatedAt =
      prefix === 'readerBookmarks:' &&
      row.updated_at != null &&
      String(row.updated_at).trim() !== ''
        ? String(row.updated_at)
        : undefined;
    const chapter =
      row.chapter_title != null && String(row.chapter_title).trim() !== ''
        ? String(row.chapter_title).trim()
        : undefined;
    const excerpt =
      row.excerpt != null && String(row.excerpt).trim() !== ''
        ? String(row.excerpt).trim()
        : undefined;
    return {
      id: legacyRecordId(bookId, String(row.id)),
      cfi: String(row.cfi),
      href: String(row.href),
      percentage: Number(row.percentage),
      label: String(row.label),
      savedAt,
      ...(updatedAt && updatedAt !== savedAt ? { updatedAt } : {}),
      ...(chapter ? { chapter } : {}),
      ...(excerpt ? { excerpt } : {}),
    };
  });
  return JSON.stringify(records);
}

async function mergeNativeStudyPreferences(
  db: SQLiteDBConnection,
  values: Map<string, string>,
  keys: readonly string[],
): Promise<void> {
  // A stored preference is authoritative; table rows are the fallback for table-only records.
  const requested = new Map<string, Set<ReaderPreferencePrefix>>();
  for (const key of keys) {
    if (values.has(key)) continue;
    const matched = matchStudyPreferenceKey(key);
    if (!matched) continue;
    const prefixes = requested.get(matched.bookId) ?? new Set<ReaderPreferencePrefix>();
    prefixes.add(matched.prefix);
    requested.set(matched.bookId, prefixes);
  }
  if (requested.size === 0) {
    return;
  }
  const dbVersion = (await db.getVersion()).version ?? 0;
  if (dbVersion < STUDY_STORAGE_MIGRATION_VERSION) {
    return;
  }
  const hasV17Columns = dbVersion >= V17_MIGRATION_VERSION;

  const bookIds = [...requested.keys()];
  const placeholders = bookIds.map(() => '?').join(', ');
  const recordsByKey = new Map<string, Record<string, unknown>[]>();
  const queries: Array<{
    prefix: ReaderPreferencePrefix;
    statement: string;
  }> = [
    {
      prefix: 'readerAnnotations:',
      statement: `SELECT id, book_id, cfi, href, percentage, excerpt, note, created_at, updated_at,
        chapter_title FROM annotations WHERE book_id IN (${placeholders})
        AND sync_state != 'pending_delete' ORDER BY rowid`,
    },
    {
      prefix: 'readerBookmarks:',
      statement: hasV17Columns
        ? `SELECT id, book_id, cfi, href, percentage, label, chapter_title, excerpt, saved_at,
            updated_at FROM bookmarks WHERE book_id IN (${placeholders})
            AND sync_state != 'pending_delete' ORDER BY rowid`
        : `SELECT id, book_id, cfi, href, percentage, label, saved_at FROM bookmarks
            WHERE book_id IN (${placeholders}) AND sync_state != 'pending_delete' ORDER BY rowid`,
    },
    {
      prefix: 'readerHistory:',
      statement: hasV17Columns
        ? `SELECT id, book_id, cfi, href, percentage, label, chapter_title, excerpt, saved_at
            FROM reading_history WHERE book_id IN (${placeholders}) ORDER BY rowid`
        : `SELECT id, book_id, cfi, href, percentage, label, saved_at FROM reading_history
            WHERE book_id IN (${placeholders}) ORDER BY rowid`,
    },
  ];
  for (const { prefix, statement } of queries) {
    if (![...requested.values()].some((prefixes) => prefixes.has(prefix))) continue;
    const result = await executeNativeQuery(db, statement, bookIds);
    for (const row of (result.values ?? []) as Record<string, unknown>[]) {
      const bookId = String(row.book_id);
      if (!requested.get(bookId)?.has(prefix)) continue;
      const key = `${prefix}${bookId}`;
      const rows = recordsByKey.get(key) ?? [];
      rows.push(row);
      recordsByKey.set(key, rows);
    }
  }

  for (const key of keys) {
    if (values.has(key)) continue;
    const matched = matchStudyPreferenceKey(key);
    if (!matched) continue;
    const relationalValue = preferenceRowsToRawValue(
      matched.prefix,
      matched.bookId,
      recordsByKey.get(key) ?? [],
    );
    if (relationalValue !== undefined) values.set(key, relationalValue);
  }
}

function studyRecordIds(
  prefix: ReaderPreferencePrefix,
  migration: ReturnType<typeof migrateLegacyPreferenceEntries>,
): string[] {
  if (prefix === 'readerAnnotations:') return migration.annotations.map((record) => record.id);
  if (prefix === 'readerBookmarks:') return migration.bookmarks.map((record) => record.id);
  return migration.history.map((record) => record.entry.id);
}

function deleteRemovedStudyRecordTasks(
  prefix: ReaderPreferencePrefix,
  bookId: string,
  removedIds: readonly string[],
  now: string,
): capTask[] {
  if (removedIds.length === 0) return [];
  const table =
    prefix === 'readerAnnotations:'
      ? 'annotations'
      : prefix === 'readerBookmarks:'
        ? 'bookmarks'
        : 'reading_history';
  if (table === 'reading_history') {
    return chunkValues(removedIds, SQLITE_PARAMETER_CHUNK_SIZE - 1).map((chunk) => ({
      statement: `DELETE FROM reading_history WHERE book_id = ? AND id IN (${placeholders(chunk.length)})`,
      values: [bookId, ...chunk],
    }));
  }
  return chunkValues(removedIds, SQLITE_PARAMETER_CHUNK_SIZE - 2).flatMap((chunk) => {
    const inClause = placeholders(chunk.length);
    return [
      {
        statement: `UPDATE ${table} SET sync_state='pending_delete',
          sync_revision=sync_revision+1, updated_at=?, attempt_count=0,
          last_attempt_at=NULL, last_error=NULL
          WHERE book_id=? AND id IN (${inClause}) AND remote_id IS NOT NULL`,
        values: [now, bookId, ...chunk],
      },
      {
        statement: `DELETE FROM ${table} WHERE book_id=? AND id IN (${inClause}) AND remote_id IS NULL`,
        values: [bookId, ...chunk],
      },
    ];
  });
}

function isSameLegacyAnnotation(
  left: LegacyAnnotationRecord,
  right: LegacyAnnotationRecord,
): boolean {
  return (
    left.cfi === right.cfi &&
    left.chapterTitle === right.chapterTitle &&
    left.href === right.href &&
    left.percentage === right.percentage &&
    left.excerpt === right.excerpt &&
    left.note === right.note &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt
  );
}

function isSameLegacyBookmark(left: LegacyBookmarkRecord, right: LegacyBookmarkRecord): boolean {
  return (
    left.cfi === right.cfi &&
    left.href === right.href &&
    left.percentage === right.percentage &&
    left.label === right.label &&
    left.chapterTitle === right.chapterTitle &&
    left.excerpt === right.excerpt &&
    left.savedAt === right.savedAt &&
    left.updatedAt === right.updatedAt
  );
}

function isSameLegacyHistory(left: LegacyHistoryRecord, right: LegacyHistoryRecord): boolean {
  return (
    left.entry.cfi === right.entry.cfi &&
    left.entry.href === right.entry.href &&
    left.entry.percentage === right.entry.percentage &&
    left.entry.label === right.entry.label &&
    (left.entry.chapter ?? null) === (right.entry.chapter ?? null) &&
    (left.entry.excerpt ?? null) === (right.entry.excerpt ?? null) &&
    left.entry.savedAt === right.entry.savedAt
  );
}

function buildReaderStudyPreferenceTasks(
  preferences: ReadonlyMap<string, string>,
  previousValues: ReadonlyMap<string, string | undefined>,
  now: string,
  activeBookIds?: ReadonlySet<string>,
): capTask[] {
  const deleteTasks: capTask[] = [];
  const changedAnnotations: LegacyAnnotationRecord[] = [];
  const changedBookmarks: LegacyBookmarkRecord[] = [];
  const changedHistory: LegacyHistoryRecord[] = [];
  for (const [key, raw] of preferences) {
    const matched = matchStudyPreferenceKey(key);
    if (!matched) continue;
    if (activeBookIds !== undefined && !activeBookIds.has(matched.bookId)) continue;
    const previousRaw = previousValues.get(key);
    if (raw === previousRaw) continue;
    const migrated = parseStrictStudyPreference(matched.prefix, matched.bookId, raw);
    if (!migrated) continue;
    const previous =
      previousRaw !== undefined
        ? parseStrictStudyPreference(matched.prefix, matched.bookId, previousRaw)
        : null;
    const nextIds = new Set(studyRecordIds(matched.prefix, migrated));
    const removedIds = previous
      ? studyRecordIds(matched.prefix, previous).filter((id) => !nextIds.has(id))
      : [];
    if (removedIds.length > 0) {
      deleteTasks.push(
        ...deleteRemovedStudyRecordTasks(matched.prefix, matched.bookId, removedIds, now),
      );
    }
    if (matched.prefix === 'readerAnnotations:') {
      const previousById = new Map(previous?.annotations.map((record) => [record.id, record]));
      for (const record of migrated.annotations) {
        const existing = previousById.get(record.id);
        if (!existing || !isSameLegacyAnnotation(existing, record)) {
          changedAnnotations.push(record);
        }
      }
    } else if (matched.prefix === 'readerBookmarks:') {
      const previousById = new Map(previous?.bookmarks.map((record) => [record.id, record]));
      for (const record of migrated.bookmarks) {
        const existing = previousById.get(record.id);
        if (!existing || !isSameLegacyBookmark(existing, record)) {
          changedBookmarks.push(record);
        }
      }
    } else {
      const previousById = new Map(previous?.history.map((record) => [record.entry.id, record]));
      for (const record of migrated.history) {
        const existing = previousById.get(record.entry.id);
        if (!existing || !isSameLegacyHistory(existing, record)) {
          changedHistory.push(record);
        }
      }
    }
  }
  return [
    ...deleteTasks,
    ...upsertLegacyAnnotationTasks(changedAnnotations),
    ...upsertLegacyBookmarkTasks(changedBookmarks),
    ...upsertLegacyHistoryTasks(changedHistory),
  ];
}

function buildPromotedStudyTasksForBook(
  bookId: string,
  annotationsRaw: string | undefined,
  bookmarksRaw: string | undefined,
  historyRaw: string | undefined,
  studyTables: ReadonlySet<string>,
): capTask[] {
  if (studyTables.size === 0) return [];
  const tasks: capTask[] = [];
  if (studyTables.has('annotations') && annotationsRaw !== undefined) {
    const parsed = parseStrictStudyPreference('readerAnnotations:', bookId, annotationsRaw);
    if (parsed) {
      tasks.push(...upsertLegacyAnnotationTasks(parsed.annotations));
    }
  }
  if (studyTables.has('bookmarks') && bookmarksRaw !== undefined) {
    const parsed = parseStrictStudyPreference('readerBookmarks:', bookId, bookmarksRaw);
    if (parsed) {
      tasks.push(...upsertLegacyBookmarkTasks(parsed.bookmarks));
    }
  }
  if (studyTables.has('reading_history') && historyRaw !== undefined) {
    const parsed = parseStrictStudyPreference('readerHistory:', bookId, historyRaw);
    if (parsed) {
      tasks.push(...upsertLegacyHistoryTasks(parsed.history));
    }
  }
  return tasks;
}

async function buildLegacyStudyMigrationTasks(
  db: Pick<SQLiteDBConnection, 'query'>,
): Promise<{ insertTasks: capTask[] }> {
  let preferenceRows: Record<string, unknown>[];
  try {
    preferenceRows =
      (
        await db.query(
          `SELECT key, value FROM preferences
           WHERE key LIKE 'readerAnnotations:%'
              OR key LIKE 'readerBookmarks:%'
              OR key LIKE 'readerHistory:%'`,
        )
      ).values ?? [];
  } catch (error) {
    if (isMissingTableError(error, 'preferences')) return { insertTasks: [] };
    throw error;
  }
  if (preferenceRows.length === 0) return { insertTasks: [] };

  let bookRows: Record<string, unknown>[];
  try {
    bookRows =
      (
        await db.query(`SELECT id FROM books
          WHERE server_id = (
            SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1
          )`)
      ).values ?? [];
  } catch (error) {
    if (isMissingTableError(error, 'books') || isMissingTableError(error, 'server_config')) {
      return { insertTasks: [] };
    }
    throw error;
  }

  const activeBookIds = new Set(bookRows.map((row) => String(row.id)));
  if (activeBookIds.size === 0) return { insertTasks: [] };

  const migrated = migrateLegacyPreferenceEntries(
    preferenceRows.map((row) => [String(row.key), row.value] as [string, unknown]),
    activeBookIds,
  );
  return {
    insertTasks: [
      ...migrated.annotations.map(insertLegacyAnnotationTask),
      ...migrated.bookmarks.map((record) => insertLegacyBookmarkTask(record, false)),
      ...migrated.history.map((record) => insertLegacyHistoryTask(record, false)),
    ],
  };
}

export async function migrateDatabase(db: MigrationConnection): Promise<void> {
  const current = await db.getVersion();
  const currentVersion = current.version ?? 0;
  const columnsByTable = new Map<string, Set<string>>();
  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;
    const prepared = await buildIdempotentMigrationSql(
      db,
      migration,
      columnsByTable,
      currentVersion,
    );
    if (migration.version === STUDY_STORAGE_MIGRATION_VERSION && currentVersion >= 3) {
      if (typeof db.query !== 'function' || typeof db.executeSet !== 'function') {
        throw new Error('SQLite v11 migration requires query and executeSet support.');
      }
      const legacyMigration = await buildLegacyStudyMigrationTasks({ query: db.query.bind(db) });
      const tasks: capTask[] = [
        ...splitSqlStatements(prepared.sql).map((statement) => ({ statement })),
        ...legacyMigration.insertTasks,
        { statement: `PRAGMA user_version = ${migration.version};` },
      ];
      await runNativeStatementSet({ executeSet: db.executeSet.bind(db) }, tasks);
      prepared.commitStagedColumns();
      continue;
    }
    if (migration.version === V12_MIGRATION_VERSION) {
      if (typeof db.query !== 'function' || typeof db.executeSet !== 'function') {
        throw new Error('SQLite v12 migration requires query and executeSet support.');
      }
      const tasks: capTask[] = [
        ...splitSqlStatements(prepared.sql).map((statement) => ({ statement })),
        { statement: `PRAGMA user_version = ${migration.version};` },
      ];
      await runNativeStatementSet({ executeSet: db.executeSet.bind(db) }, tasks);
      prepared.commitStagedColumns();
      continue;
    }
    if (
      migration.version === V19_MIGRATION_VERSION &&
      currentVersion >= 3 &&
      typeof db.query === 'function' &&
      typeof db.executeSet === 'function'
    ) {
      const { buildLegacyStagedNotesMigrationTasks } = await loadStagedReadingNotesModule();
      const legacyStagedTasks = await buildLegacyStagedNotesMigrationTasks(
        { query: db.query.bind(db) },
        { isMissingTableError, extractLegacyOrphanedStagedNotes },
      );
      if (legacyStagedTasks.length > 0) {
        let reconcileStatements: string[] = [];
        if (currentVersion > V14_MIGRATION_VERSION) {
          const existingColumns = await queryExistingBookColumns({ query: db.query.bind(db) });
          if (existingColumns) {
            const missingColumns = REQUIRED_BOOK_COLUMNS.filter(
              (column) => !existingColumns.has(column.name),
            );
            if (missingColumns.length > 0) {
              reconcileStatements = [
                ...missingColumns.map(
                  (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition}`,
                ),
                BOOKS_SERVER_FILE_INDEX_SQL.replace(/;$/, ''),
              ];
            }
          }
        }
        const tasks: capTask[] = [
          ...reconcileStatements.map((statement) => ({ statement })),
          ...splitSqlStatements(prepared.sql).map((statement) => ({ statement })),
          ...legacyStagedTasks,
          { statement: `PRAGMA user_version = ${migration.version};` },
        ];
        await runNativeStatementSet({ executeSet: db.executeSet.bind(db) }, tasks);
        prepared.commitStagedColumns();
        continue;
      }
    }
    if (migration.version === LATEST_SCHEMA_VERSION && currentVersion > V14_MIGRATION_VERSION) {
      const probeAssignments = REQUIRED_BOOK_COLUMNS.map(
        (column) => `${column.name} = ${column.name}`,
      ).join(', ');
      const probedSql = `${prepared.sql} UPDATE books SET ${probeAssignments} WHERE 0; ${BOOKS_SERVER_FILE_INDEX_SQL}\nPRAGMA user_version = ${migration.version};`;
      try {
        await db.execute(probedSql, true);
        prepared.commitStagedColumns();
        continue;
      } catch (error) {
        if (isMissingTableError(error, 'books')) {
          // Fall through to standard v16 execution when books does not exist.
        } else if (isMissingColumnError(error) && typeof db.query === 'function') {
          const queryDb = { query: db.query.bind(db) };
          const existingColumns = await queryExistingBookColumns(queryDb);
          if (existingColumns) {
            const missingColumns = REQUIRED_BOOK_COLUMNS.filter(
              (column) => !existingColumns.has(column.name),
            );
            const reconcilePrefix = [
              ...missingColumns.map(
                (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
              ),
              BOOKS_SERVER_FILE_INDEX_SQL,
            ].join('\n');
            await db.execute(
              `${reconcilePrefix}\n${prepared.sql}\nPRAGMA user_version = ${migration.version};`,
              true,
            );
            prepared.commitStagedColumns();
            continue;
          }
        } else {
          throw error;
        }
      }
    }
    const fullSql = prepared.sql
      ? `${prepared.sql}\nPRAGMA user_version = ${migration.version};`
      : `PRAGMA user_version = ${migration.version};`;
    await db.execute(fullSql, true);
    prepared.commitStagedColumns();
  }

  if (currentVersion > LATEST_SCHEMA_VERSION) {
    const probeAssignments = REQUIRED_BOOK_COLUMNS.map(
      (column) => `${column.name} = ${column.name}`,
    ).join(', ');
    try {
      await db.execute(
        `UPDATE books SET ${probeAssignments} WHERE 0;\n${BOOKS_SERVER_FILE_INDEX_SQL}`,
        true,
      );
      return;
    } catch (error) {
      if (!isMissingColumnError(error)) {
        if (isMissingTableError(error, 'books')) return;
        throw error;
      }
    }

    if (typeof db.query !== 'function') return;
    const queryDb = { query: db.query.bind(db) };
    const existingColumns = await queryExistingBookColumns(queryDb);
    if (!existingColumns) return;
    const missingColumns = REQUIRED_BOOK_COLUMNS.filter(
      (column) => !existingColumns.has(column.name),
    );
    const hasIndex = await hasBooksServerFileIndex(queryDb);
    if (missingColumns.length === 0 && hasIndex) return;
    await db.execute(
      buildBookSchemaReconciliationStatements(existingColumns, currentVersion),
      true,
    );
  }
}

export class ServerCasMismatchError extends Error {
  constructor() {
    super('Concurrent server update superseded saveServer.');
    this.name = 'ServerCasMismatchError';
  }
}

export interface SaveServerOptions {
  staleCredentialRefs?: readonly string[];
  replaceServerId?: string;
  serverIdentityBinding?: string | null;
  pendingIdentityGate?: string | null;
  pendingCleanupJournal?: string | null;
  expectedCurrentServerId?: string;
  expectedCurrentCredentialRef?: string;
}

const SERVER_SCOPED_BOOK_PREFERENCE_PREFIXES = [
  ...READER_PREFERENCE_PREFIXES,
  NOTE_META_PREFERENCE_PREFIX,
] as const;

function serverScopedPreferencePrefixes(serverId: string): string[] {
  return SERVER_SCOPED_BOOK_PREFERENCE_PREFIXES.map((prefix) => `${prefix}${serverId}:`);
}

function purgePendingNativeServerPreferences(
  serverId: string,
  clearFilterPrefs: boolean,
  clearIdentityState: boolean,
): void {
  const prefixes = serverScopedPreferencePrefixes(serverId);
  let purgedThroughRevision = preferenceFlushedRevision;
  const removePendingPreference = (key: string) => {
    const pending = pendingNativePreferences.get(key);
    if (pending) {
      purgedThroughRevision = Math.max(purgedThroughRevision, pending.revision);
      pendingNativePreferences.delete(key);
    }
  };
  if (clearFilterPrefs) {
    for (const key of SERVER_SCOPED_PREFERENCE_KEYS) {
      removePendingPreference(key);
    }
  }
  if (clearIdentityState) {
    removePendingPreference('serverIdentityBinding');
    removePendingPreference('pendingServerIdentityGate');
  }
  for (const key of [...pendingNativePreferences.keys()]) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      removePendingPreference(key);
    }
  }
  if (purgedThroughRevision > preferenceFlushedRevision) {
    preferenceFlushedRevision = purgedThroughRevision;
    if (pendingNativePreferences.size === 0) {
      resolvePreferenceWaitersThrough(databaseResetGeneration, preferenceFlushedRevision);
    }
  }
}

function purgeBrowserServerData(
  state: BrowserDatabaseState,
  serverId: string,
  clearActiveServer: boolean,
): boolean {
  const prefixes = serverScopedPreferencePrefixes(serverId);
  const matchesActiveServer = clearActiveServer && state.serverConfig?.id === serverId;
  const canClearFilterPrefs = !state.serverConfig || state.serverConfig.id === serverId;
  const matchingBookIds = new Set(
    state.books.filter((book) => book.serverId === serverId).map((book) => book.id),
  );
  const hasMatchingQueue = Object.values(state.syncQueue).some(
    (row) => row.serverId === serverId || matchingBookIds.has(row.bookId),
  );
  const matchingFingerprintKeys = Object.entries(state.seriesFingerprints ?? {})
    .filter(([, row]) => row.serverId === serverId)
    .map(([key]) => key);
  const hasMatchingPrefs =
    (canClearFilterPrefs &&
      SERVER_SCOPED_PREFERENCE_KEYS.some((key) => Object.hasOwn(state.preferences, key))) ||
    Object.keys(state.preferences).some((key) => prefixes.some((prefix) => key.startsWith(prefix)));
  const hasMatchingShelves =
    Object.hasOwn(state.serverLibraries, serverId) || Object.hasOwn(state.shelves, serverId);
  const matchingStagedIds = Object.values(state.stagedReadingNotes)
    .filter((row) => row.serverId === serverId)
    .map((row) => row.stagedId);
  if (
    !matchesActiveServer &&
    matchingBookIds.size === 0 &&
    !hasMatchingQueue &&
    matchingFingerprintKeys.length === 0 &&
    !hasMatchingPrefs &&
    !hasMatchingShelves &&
    matchingStagedIds.length === 0
  ) {
    return false;
  }
  delete state.serverLibraries[serverId];
  delete state.shelves[serverId];
  for (const stagedId of matchingStagedIds) {
    delete state.stagedReadingNotes[stagedId];
  }
  for (const bookId of matchingBookIds) {
    for (const prefix of SERVER_SCOPED_BOOK_PREFERENCE_PREFIXES) {
      delete state.preferences[`${prefix}${bookId}`];
    }
    delete state.readingState[bookId];
    delete state.syncQueue[bookId];
  }
  for (const [bookId, row] of Object.entries(state.syncQueue)) {
    if (row.serverId === serverId) {
      delete state.syncQueue[bookId];
    }
  }
  for (const key of matchingFingerprintKeys) {
    delete state.seriesFingerprints?.[key];
  }
  if (canClearFilterPrefs) {
    for (const key of SERVER_SCOPED_PREFERENCE_KEYS) {
      delete state.preferences[key];
    }
  }
  for (const key of Object.keys(state.preferences)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      delete state.preferences[key];
    }
  }
  if (matchesActiveServer) {
    state.serverConfig = null;
    state.books = [];
    state.readingState = {};
    state.syncQueue = {};
    state.stagedReadingNotes = {};
    state.seriesFingerprints = {};
    delete state.preferences.serverIdentityBinding;
    delete state.preferences.pendingServerIdentityGate;
  } else {
    state.books = state.books.filter((book) => book.serverId !== serverId);
  }
  return true;
}

function removeServerTasks(serverId: string): capTask[] {
  const prefixes = serverScopedPreferencePrefixes(serverId);
  return [
    {
      statement: `DELETE FROM preferences
        WHERE (
            key IN (?, ?)
            AND (
              ? = (SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1)
              OR NOT EXISTS (SELECT 1 FROM server_config)
            )
          )
          ${prefixes.map(() => 'OR substr(key, 1, length(?)) = ?').join(' ')}
          OR key IN (
            SELECT 'readerBookmarks:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerAnnotations:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerHistory:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerReturnStack:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerNoteMeta:' || id FROM books WHERE server_id=?
          )`,
      values: [
        SERVER_SCOPED_PREFERENCE_KEYS[0],
        SERVER_SCOPED_PREFERENCE_KEYS[1],
        serverId,
        ...prefixes.flatMap((prefix) => [prefix, prefix]),
        ...SERVER_SCOPED_BOOK_PREFERENCE_PREFIXES.map(() => serverId),
      ],
    },
    {
      statement: 'DELETE FROM server_config WHERE id=?',
      values: [serverId],
    },
  ];
}

export async function saveServer(config: ServerConfig, options?: SaveServerOptions): Promise<void> {
  const normalizedStaleRefs =
    options?.staleCredentialRefs !== undefined
      ? [...new Set(options.staleCredentialRefs)].filter(
          (ref) => Boolean(ref) && ref !== config.credentialRef,
        )
      : undefined;
  const replacedServerId =
    options?.replaceServerId && options.replaceServerId !== config.id
      ? options.replaceServerId
      : undefined;
  const serverIdentityBinding = options?.serverIdentityBinding;
  const pendingIdentityGate = options?.pendingIdentityGate;
  const pendingCleanupJournal = options?.pendingCleanupJournal;
  const expectedCurrentServerId = options?.expectedCurrentServerId;
  const expectedCurrentCredentialRef = options?.expectedCurrentCredentialRef;
  const hasCasExpectation =
    expectedCurrentServerId !== undefined || expectedCurrentCredentialRef !== undefined;

  if (!Capacitor.isNativePlatform()) {
    const committed = updateBrowserState((state) => {
      if (hasCasExpectation) {
        const current = state.serverConfig;
        if (
          !current ||
          (expectedCurrentServerId !== undefined && current.id !== expectedCurrentServerId) ||
          (expectedCurrentCredentialRef !== undefined &&
            current.credentialRef !== expectedCurrentCredentialRef)
        ) {
          return false;
        }
      }
      if (replacedServerId) {
        purgeBrowserServerData(state, replacedServerId, false);
      }
      state.serverConfig = config;
      if (normalizedStaleRefs !== undefined) {
        state.preferences.staleCredentialRefs = JSON.stringify(normalizedStaleRefs);
      }
      if (serverIdentityBinding !== undefined) {
        if (serverIdentityBinding === null) {
          delete state.preferences.serverIdentityBinding;
        } else {
          state.preferences.serverIdentityBinding = serverIdentityBinding;
        }
      }
      if (pendingIdentityGate !== undefined) {
        if (pendingIdentityGate === null) {
          delete state.preferences.pendingServerIdentityGate;
        } else {
          state.preferences.pendingServerIdentityGate = pendingIdentityGate;
        }
      }
      if (pendingCleanupJournal !== undefined) {
        if (pendingCleanupJournal === null) {
          delete state.preferences.pendingCleanupJournal;
        } else {
          state.preferences.pendingCleanupJournal = pendingCleanupJournal;
        }
      }
    });
    if (!committed) {
      throw new ServerCasMismatchError();
    }
    if (replacedServerId) {
      advanceSyncStorageEpoch(replacedServerId);
      await clearUnconfirmedUploads(replacedServerId);
      clearServerLineageRemaps(replacedServerId);
    }
    return;
  }

  const serverStatement = `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name=excluded.display_name,
        base_url=excluded.base_url,
        credential_ref=excluded.credential_ref,
        kavita_version=excluded.kavita_version,
        last_connected_at=excluded.last_connected_at`;
  const serverValues = [
    config.id,
    config.displayName,
    config.baseUrl,
    config.credentialRef,
    config.kavitaVersion,
    config.lastConnectedAt,
  ];
  if (
    !hasCasExpectation &&
    normalizedStaleRefs === undefined &&
    !replacedServerId &&
    serverIdentityBinding === undefined &&
    pendingIdentityGate === undefined &&
    pendingCleanupJournal === undefined
  ) {
    await runNativeWriteStatement(serverStatement, serverValues);
    return;
  }
  const tasks: capTask[] = [];
  if (replacedServerId) {
    tasks.push(...removeServerTasks(replacedServerId));
  }
  tasks.push({ statement: serverStatement, values: serverValues });
  const now = new Date().toISOString();
  const upsertPreferenceSql = `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`;
  if (normalizedStaleRefs !== undefined) {
    tasks.push({
      statement: upsertPreferenceSql,
      values: ['staleCredentialRefs', JSON.stringify(normalizedStaleRefs), now],
    });
  }
  if (serverIdentityBinding !== undefined) {
    if (serverIdentityBinding === null) {
      tasks.push({
        statement: 'DELETE FROM preferences WHERE key=?',
        values: ['serverIdentityBinding'],
      });
    } else {
      tasks.push({
        statement: upsertPreferenceSql,
        values: ['serverIdentityBinding', serverIdentityBinding, now],
      });
    }
  }
  if (pendingIdentityGate !== undefined) {
    if (pendingIdentityGate === null) {
      tasks.push({
        statement: 'DELETE FROM preferences WHERE key=?',
        values: ['pendingServerIdentityGate'],
      });
    } else {
      tasks.push({
        statement: upsertPreferenceSql,
        values: ['pendingServerIdentityGate', pendingIdentityGate, now],
      });
    }
  }
  if (pendingCleanupJournal !== undefined) {
    if (pendingCleanupJournal === null) {
      tasks.push({
        statement: 'DELETE FROM preferences WHERE key=?',
        values: ['pendingCleanupJournal'],
      });
    } else {
      tasks.push({
        statement: upsertPreferenceSql,
        values: ['pendingCleanupJournal', pendingCleanupJournal, now],
      });
    }
  }
  const committed = await withNativeWrite(false, async (db, targetEpoch) => {
    let replacedServerWasActive = false;
    if (hasCasExpectation || replacedServerId) {
      const currentResult = await db.query(
        `SELECT id, credential_ref
         FROM server_config ORDER BY last_connected_at DESC LIMIT 1`,
      );
      const currentRow = currentResult.values?.[0] as Record<string, unknown> | undefined;
      const activeServerId = currentRow ? String(currentRow.id) : undefined;
      replacedServerWasActive =
        replacedServerId !== undefined &&
        (activeServerId === undefined || activeServerId === replacedServerId);
      if (hasCasExpectation) {
        if (
          !currentRow ||
          (expectedCurrentServerId !== undefined &&
            String(currentRow.id) !== expectedCurrentServerId) ||
          (expectedCurrentCredentialRef !== undefined &&
            String(currentRow.credential_ref) !== expectedCurrentCredentialRef)
        ) {
          throw new ServerCasMismatchError();
        }
        if (
          resetting ||
          retiredConnections.has(db) ||
          databaseResetGeneration !== targetEpoch ||
          connection !== db ||
          connectionGeneration !== targetEpoch
        ) {
          return false;
        }
      }
    }
    if (replacedServerId) {
      advanceSyncStorageEpoch(replacedServerId);
    }
    await runNativeStatementSet(db, tasks);
    if (
      replacedServerId &&
      !resetting &&
      databaseResetGeneration === targetEpoch &&
      connection === db &&
      connectionGeneration === targetEpoch
    ) {
      purgePendingNativeServerPreferences(replacedServerId, replacedServerWasActive, false);
      clearServerLineageRemaps(replacedServerId);
    }
    return true;
  });
  if (!committed && hasCasExpectation) {
    throw new ServerCasMismatchError();
  }
  if (committed && replacedServerId) {
    await clearUnconfirmedUploads(replacedServerId);
  }
}

export async function removeServer(serverId: string): Promise<void> {
  advanceSyncStorageEpoch(serverId);
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const changed = purgeBrowserServerData(state, serverId, true);
      const hadIdentityState =
        'serverIdentityBinding' in state.preferences ||
        'pendingServerIdentityGate' in state.preferences;
      delete state.preferences.serverIdentityBinding;
      delete state.preferences.pendingServerIdentityGate;
      return changed || hadIdentityState;
    });
    await clearUnconfirmedUploads(serverId);
    clearServerLineageRemaps(serverId);
    return;
  }
  await withNativeWrite(undefined, async (db, targetEpoch) => {
    const activeServerResult = await db.query(
      'SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1',
    );
    const activeServerId = activeServerResult.values?.[0]?.id;
    const clearFilterPrefs = activeServerId === undefined || String(activeServerId) === serverId;
    await runNativeStatementSet(db, [
      ...removeServerTasks(serverId),
      {
        statement: 'DELETE FROM preferences WHERE key IN (?, ?)',
        values: ['serverIdentityBinding', 'pendingServerIdentityGate'],
      },
    ]);
    if (
      !resetting &&
      databaseResetGeneration === targetEpoch &&
      connection === db &&
      connectionGeneration === targetEpoch
    ) {
      purgePendingNativeServerPreferences(serverId, clearFilterPrefs, true);
      clearServerLineageRemaps(serverId);
    }
  });
  await clearUnconfirmedUploads(serverId);
}

export async function getServer(): Promise<ServerConfig | null> {
  if (!Capacitor.isNativePlatform()) {
    return readBrowserReadingStateSlice().serverConfig;
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT id, display_name, base_url, credential_ref, kavita_version, last_connected_at
     FROM server_config ORDER BY last_connected_at DESC LIMIT 1`,
  );
  const row = result.values?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    baseUrl: String(row.base_url),
    credentialRef: String(row.credential_ref),
    kavitaVersion: row.kavita_version ? String(row.kavita_version) : null,
    lastConnectedAt: String(row.last_connected_at),
  };
}

const SQLITE_PARAMETER_CHUNK_SIZE = 500;

function chunkValues<T>(items: Iterable<T>, size = SQLITE_PARAMETER_CHUNK_SIZE): T[][] {
  const values = [...items];
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export async function getSeriesSyncState(serverId: string): Promise<SeriesSyncState> {
  if (!Capacitor.isNativePlatform()) {
    const legacy = readLegacyBrowserState();
    const seriesFingerprints = readBrowserFingerprintsSlice(legacy);
    const books = readBrowserBooksSlice(legacy);
    const fingerprints = new Map<number, SeriesFingerprint>();
    for (const row of Object.values(seriesFingerprints)) {
      if (row.serverId !== serverId) continue;
      const coverToken = String(row.coverToken ?? '');
      fingerprints.set(row.seriesId, {
        seriesId: Number(row.seriesId),
        libraryId: Number(row.libraryId),
        name: row.name ?? null,
        format: Number(row.format),
        pages: Number(row.pages ?? 0),
        pagesRead: row.pagesRead == null ? null : Number(row.pagesRead),
        created: String(row.created ?? ''),
        latestReadDate: String(row.latestReadDate ?? ''),
        lastChapterAddedUtc: String(row.lastChapterAddedUtc ?? ''),
        ...(coverToken ? { coverToken } : {}),
      });
    }
    const seriesIdsWithBooks = new Set<number>();
    for (const book of books) {
      if (book.serverId === serverId && book.remoteAvailable !== false) {
        seriesIdsWithBooks.add(book.seriesId);
      }
    }
    return { fingerprints, seriesIdsWithBooks };
  }

  const db = await openDatabase();
  const [fingerprintResult, seriesResult] = await Promise.all([
    executeNativeQuery(
      db,
      `SELECT series_id, library_id, name, format, pages, pages_read, created,
        latest_read_date, last_chapter_added_utc, cover_token
       FROM series_fingerprints WHERE server_id = ?`,
      [serverId],
    ),
    executeNativeQuery(
      db,
      'SELECT DISTINCT series_id FROM books WHERE server_id = ? AND remote_available != 0',
      [serverId],
    ),
  ]);
  const fingerprints = new Map<number, SeriesFingerprint>();
  for (const row of fingerprintResult.values ?? []) {
    const seriesId = Number(row.series_id);
    const coverToken = String(row.cover_token ?? '');
    fingerprints.set(seriesId, {
      seriesId,
      libraryId: Number(row.library_id),
      name: row.name == null ? null : String(row.name),
      format: Number(row.format),
      pages: Number(row.pages ?? 0),
      pagesRead: row.pages_read == null ? null : Number(row.pages_read),
      created: String(row.created ?? ''),
      latestReadDate: String(row.latest_read_date ?? ''),
      lastChapterAddedUtc: String(row.last_chapter_added_utc ?? ''),
      ...(coverToken ? { coverToken } : {}),
    });
  }
  const seriesIdsWithBooks = new Set<number>(
    (seriesResult.values ?? []).map((row) => Number(row.series_id)),
  );
  return { fingerprints, seriesIdsWithBooks };
}

export async function deleteSeriesFingerprint(serverId: string, seriesId: number): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const key = `${serverId}:${seriesId}`;
      if (!state.seriesFingerprints || !(key in state.seriesFingerprints)) return false;
      delete state.seriesFingerprints[key];
    });
    return;
  }
  await runNativeWriteStatement(
    'DELETE FROM series_fingerprints WHERE server_id = ? AND series_id = ?',
    [serverId, seriesId],
  );
}

export async function reconcileSeriesBooks(
  serverId: string,
  seriesId: number,
  books: BookRecord[],
  options: Omit<ReconcileBooksOptions, 'preserveMissing' | 'reconciledSeriesIds'> = {},
): Promise<Map<string, string>> {
  return reconcileBooks(serverId, books, {
    ...options,
    preserveMissing: true,
    reconciledSeriesIds: new Set([seriesId]),
  });
}

/**
 * Reconcile a successful Kavita metadata snapshot. Complete snapshots remove
 * books that are gone remotely unless local state retains them; partial
 * snapshots set `preserveMissing` to leave unmatched rows untouched.
 */
export async function reconcileBooks(
  serverId: string,
  books: BookRecord[],
  options: ReconcileBooksOptions = {},
): Promise<Map<string, string>> {
  const preserveMissing = options.preserveMissing === true;
  const snapshotStartedAt = normalizeKavitaUtcTimestamp(options.snapshotStartedAt);
  const {
    seriesFingerprints,
    reconciledSeriesIds,
    remoteSeriesIds,
    retainedSeriesIds,
    retainedBookIds,
    keptFingerprintSeriesIds,
    missingSeriesIds,
    preSweepBookIds,
  } = options;
  const hasReconciledSeries = Boolean(reconciledSeriesIds && reconciledSeriesIds.size > 0);
  const reconcileCompleteSeries = !preserveMissing || hasReconciledSeries;
  const canSaveFingerprints =
    !preserveMissing ||
    (reconciledSeriesIds !== undefined &&
      (seriesFingerprints ?? []).every((fp) => reconciledSeriesIds.has(fp.seriesId)));
  const effectiveSeriesFingerprints = canSaveFingerprints ? (seriesFingerprints ?? []) : [];
  if (!Capacitor.isNativePlatform()) {
    const syncEpoch = getSyncStorageEpoch(serverId);
    let remapped = new Map<string, string>();
    const sameChapterRekeys = new Map<string, string>();
    const staleJournalIds = new Set<string>();
    const remappedSnapshotJournalCleanupIds: string[] = [];
    const offlineRetainedIds: string[] = [];
    const hasStagedForServer = Object.values(readBrowserState().stagedReadingNotes).some(
      (row) => row.serverId === serverId,
    );
    const stagedReadingNotesModule = hasStagedForServer
      ? await loadStagedReadingNotesModule()
      : null;
    updateBrowserState((state) => {
      const nextFingerprints: Record<string, BrowserSeriesFingerprintRow> = {
        ...(state.seriesFingerprints ?? {}),
      };
      const unknownProgress = new Set(
        books.filter((book) => book.remoteProgressKnown === false).map((book) => book.id),
      );
      const unknownReadDate = new Set(
        books.filter((book) => book.remoteReadDateKnown === false).map((book) => book.id),
      );
      const incoming = new Map(
        books.map((book) => [
          book.id,
          {
            ...withoutRemoteProgressMarkers(book),
            descriptionHtml: null,
            lastReadAt: normalizeKavitaUtcTimestamp(book.lastReadAt),
            serverId,
          },
        ]),
      );
      const incomingList = [...incoming.values()];
      const reconciledIncoming =
        preserveMissing && hasReconciledSeries
          ? incomingList.filter((book) => reconciledSeriesIds!.has(book.seriesId))
          : incomingList;
      const reconciledIncomingIds = new Set(reconciledIncoming.map((book) => book.id));
      const existing = state.books.filter((book) => book.serverId === serverId);
      const existingById = new Map(existing.map((book) => [book.id, book]));
      const baseExisting = preSweepBookIds
        ? existing.filter((book) => preSweepBookIds.has(book.id))
        : existing;
      const lineageExisting =
        preserveMissing && hasReconciledSeries
          ? baseExisting.filter(
              (book) =>
                reconciledSeriesIds!.has(book.seriesId) ||
                Boolean(missingSeriesIds?.has(book.seriesId)) ||
                (remoteSeriesIds !== undefined && !remoteSeriesIds.has(book.seriesId)),
            )
          : baseExisting;
      const plan = planBookFileReconciliation(serverId, lineageExisting, reconciledIncoming, {
        verifyWorkIdentity: reconcileCompleteSeries,
      });
      const preMatchedOldIds = new Set<string>([...plan.claimedExistingIds, ...plan.evictedIds]);
      const preMatchedNewIds = new Set<string>([
        ...plan.matchedOldIdByIncomingId.keys(),
        ...plan.evictedIds,
      ]);
      const unchangedActiveBooks =
        !preserveMissing && retainedSeriesIds
          ? lineageExisting.filter(
              (book) =>
                book.remoteAvailable !== false &&
                retainedSeriesIds.has(book.seriesId) &&
                !incoming.has(book.id) &&
                !preMatchedOldIds.has(book.id),
            )
          : [];
      const lineageResult = !reconcileCompleteSeries
        ? { remapped: new Map<string, string>(), sameIdMatchedIds: new Set<string>() }
        : matchBookLineage(
            lineageExisting,
            [...unchangedActiveBooks, ...reconciledIncoming],
            preMatchedOldIds,
            preMatchedNewIds,
          );
      const lineageRemapped = lineageResult.remapped;
      const sameIdMatchedIds = lineageResult.sameIdMatchedIds;

      const remappedResult = new Map<string, string>();
      for (const { oldId, newId } of plan.rekeys) {
        if (oldId !== newId) remappedResult.set(oldId, newId);
      }
      for (const [oldId, newId] of lineageRemapped) {
        remappedResult.set(oldId, newId);
      }
      remapped = remappedResult;
      const lineageRemappedFromNewId = new Map<string, string>();
      for (const [oldId, newId] of lineageRemapped) lineageRemappedFromNewId.set(newId, oldId);
      const remappedFromNewId = new Map<string, string>();
      for (const [oldId, newId] of remapped) remappedFromNewId.set(newId, oldId);

      const previousReadingState = { ...state.readingState };
      const previousSyncQueue = { ...state.syncQueue };
      const previousPreferences = { ...state.preferences };
      const snapshotStateForLocalCheck: BrowserDatabaseState = {
        ...state,
        readingState: previousReadingState,
        syncQueue: previousSyncQueue,
        preferences: previousPreferences,
      };

      const evictedSet = new Set<string>(plan.evictedIds);
      const displacedRetainedMoves = new Map<string, string>();
      const displacedRetainedBooks: BookRecord[] = [];
      const displacedEvictedIds: string[] = [];
      if (reconcileCompleteSeries) {
        const occupiedIds = new Set<string>([...existingById.keys(), ...incoming.keys()]);
        for (const book of lineageExisting) {
          if (
            !reconciledIncomingIds.has(book.id) ||
            plan.claimedExistingIds.has(book.id) ||
            evictedSet.has(book.id) ||
            sameIdMatchedIds.has(book.id) ||
            remapped.has(book.id)
          ) {
            continue;
          }
          if (hasBrowserLocalData(snapshotStateForLocalCheck, book)) {
            const retainedId = allocateRetainedOfflineBookId(book.id, occupiedIds);
            displacedRetainedMoves.set(book.id, retainedId);
            displacedRetainedBooks.push({
              ...withoutRemoteProgressMarkers(book),
              id: retainedId,
              remoteAvailable: false,
            });
          } else {
            displacedEvictedIds.push(book.id);
          }
        }
      }

      const recordedInvalidatedIds = new Set<string>([...plan.evictedIds, ...displacedEvictedIds]);
      const disabledSyncIds = new Set<string>();

      const clearBookLocalArtifacts = (bookId: string): void => {
        delete state.readingState[bookId];
        delete state.syncQueue[bookId];
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          delete state.preferences[`${prefix}${bookId}`];
        }
      };

      const stagedTableNotesForServer = Object.values(state.stagedReadingNotes).filter(
        (row) => row.serverId === serverId,
      );
      const alreadyClaimedIncomingForStaged = new Set<string>(remapped.values());
      const stagedTablePlan =
        stagedReadingNotesModule && stagedTableNotesForServer.length > 0
          ? reconcileStagedCandidates(
              stagedReadingNotesModule.buildStagedReadingNoteCandidates(stagedTableNotesForServer, {
                hasNonEmptyReaderPreferenceValue,
                parseBookIdCoordinates,
                extractNormalizedWorkIsbn,
              }),
              incomingList,
              unchangedActiveBooks,
              alreadyClaimedIncomingForStaged,
              preserveMissing,
              { passClaimedStagedIdsToLineage: false },
            )
          : new Map<string, string>();

      const stagedPreferencesSnapshot = new Map<string, string>();
      const serverPrefPrefix = `${serverId}:`;
      for (const [key, value] of Object.entries(previousPreferences)) {
        const matched = matchAnyReaderBookPreferenceKey(key);
        if (
          matched &&
          matched.prefix !== 'readerReturnStack:' &&
          matched.bookId.startsWith(serverPrefPrefix) &&
          !existingById.has(matched.bookId)
        ) {
          stagedPreferencesSnapshot.set(key, value);
        }
      }
      const stagedPlan = planStagedNoteReconciliation(
        serverId,
        stagedPreferencesSnapshot,
        new Set(existingById.keys()),
        incomingList,
        unchangedActiveBooks,
        new Set<string>([...alreadyClaimedIncomingForStaged, ...stagedTablePlan.values()]),
        preserveMissing,
      );

      for (const evictedId of [...plan.evictedIds, ...displacedEvictedIds]) {
        clearBookLocalArtifacts(evictedId);
      }
      // Phase 1: vacate all moving and displaced-retained source slots first so swaps/shifts never clobber.
      for (const oldId of [...remapped.keys(), ...displacedRetainedMoves.keys()]) {
        clearBookLocalArtifacts(oldId);
      }

      // Phase 2A: populate displaced-retained offline slots with their original local artifacts.
      for (const [oldId, retainedId] of displacedRetainedMoves) {
        const retainedReading = previousReadingState[oldId];
        if (retainedReading) {
          state.readingState[retainedId] = { ...retainedReading };
        }
        const retainedQueue = previousSyncQueue[oldId];
        if (retainedQueue) {
          state.syncQueue[retainedId] = {
            ...retainedQueue,
            bookId: retainedId,
          };
        }
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const oldVal = previousPreferences[`${prefix}${oldId}`];
          if (oldVal !== undefined) {
            state.preferences[`${prefix}${retainedId}`] = oldVal;
          }
        }
      }

      // Phase 2B: populate active remapped target slots cleanly without mixing another book's prior artifacts.
      for (const [oldId, newId] of remapped) {
        const newBook = incoming.get(newId);
        const oldBook = existingById.get(oldId);
        if (!newBook || !oldBook) continue;
        const isDisplacedTarget =
          existingById.has(newId) && (preSweepBookIds === undefined || preSweepBookIds.has(newId));
        const migratedReading = previousReadingState[oldId];
        const oldQueue = previousSyncQueue[oldId];
        const remappedChapterChanged =
          lineageRemapped.has(oldId) ||
          oldBook.chapterId !== newBook.chapterId ||
          oldBook.seriesId !== newBook.seriesId;
        const isUnreadChapterRemap =
          remappedChapterChanged &&
          newBook.pagesRead === 0 &&
          !normalizeKavitaUtcTimestamp(newBook.lastReadAt) &&
          !unknownProgress.has(newId);
        const oldHasDownload =
          Boolean(oldBook.downloadPath) || oldBook.downloadStatus === 'available';
        const oldDownloadedPages = oldHasDownload
          ? (oldBook.downloadedPages ?? (oldBook.pages > 0 ? oldBook.pages : null))
          : null;
        const shouldSynthesizeUnreadRemapQueue = Boolean(
          isUnreadChapterRemap &&
          !oldQueue &&
          newBook.syncProgress !== false &&
          oldBook.syncProgress !== false &&
          migratedReading &&
          hasPreservedRemapReadingProgress(migratedReading, oldBook.pagesRead),
        );
        const synthesizedRevision =
          shouldSynthesizeUnreadRemapQueue && migratedReading
            ? Number(migratedReading.syncRevision ?? 0) + 1
            : undefined;
        if (migratedReading) {
          state.readingState[newId] = {
            ...migratedReading,
            ...(isUnreadChapterRemap
              ? { serverPageNum: null, serverXpath: null, serverUpdatedAt: null }
              : {}),
            ...(newBook.syncProgress === false
              ? { pendingSync: false }
              : synthesizedRevision !== undefined
                ? { pendingSync: true, syncRevision: synthesizedRevision }
                : {}),
          };
        } else if (isDisplacedTarget) {
          delete state.readingState[newId];
        }
        if (oldQueue) {
          if (newBook.syncProgress === false) {
            disabledSyncIds.add(newId);
            delete state.syncQueue[newId];
          } else {
            const nextPagesRead = scalePreservedPagesRead(
              oldBook.pages,
              oldBook.pagesRead,
              newBook.pages,
              migratedReading?.percentage ?? null,
            );
            state.syncQueue[newId] = {
              ...oldQueue,
              bookId: newId,
              serverId,
              payloadJson: updatePendingProgressRouting(
                oldQueue.payloadJson,
                {
                  libraryId: newBook.libraryId,
                  seriesId: newBook.seriesId,
                  volumeId: newBook.volumeId,
                  chapterId: newBook.chapterId,
                  pages: newBook.pages,
                  pagesRead: nextPagesRead,
                  downloadedPages: oldDownloadedPages,
                  downloadPath: oldBook.downloadPath,
                  downloadStatus: oldBook.downloadStatus,
                  percentage: migratedReading?.percentage ?? null,
                },
                { sourcePages: oldBook.pages, persistBaseline: true },
              ),
              attemptCount: 0,
              lastAttemptAt: null,
              lastError: null,
              lastErrorKey: null,
              lastErrorParams: null,
            };
          }
        } else if (
          shouldSynthesizeUnreadRemapQueue &&
          migratedReading &&
          synthesizedRevision !== undefined
        ) {
          const nextPagesRead = scalePreservedPagesRead(
            oldBook.pages,
            oldBook.pagesRead,
            newBook.pages,
            migratedReading.percentage ?? null,
          );
          const sourcePayloadJson = synthesizeUnreadRemapPayloadJson(
            oldBook,
            migratedReading,
            oldDownloadedPages,
          );
          state.syncQueue[newId] = {
            bookId: newId,
            serverId,
            payloadJson: updatePendingProgressRouting(
              sourcePayloadJson,
              {
                libraryId: newBook.libraryId,
                seriesId: newBook.seriesId,
                volumeId: newBook.volumeId,
                chapterId: newBook.chapterId,
                pages: newBook.pages,
                pagesRead: nextPagesRead,
                downloadedPages: oldDownloadedPages,
                downloadPath: oldBook.downloadPath,
                downloadStatus: oldBook.downloadStatus,
                percentage: migratedReading.percentage ?? null,
              },
              { sourcePages: oldBook.pages, persistBaseline: true },
            ),
            attemptCount: 0,
            lastAttemptAt: null,
            lastError: null,
            lastErrorKey: null,
            lastErrorParams: null,
            createdAt: new Date().toISOString(),
            updatedAt: migratedReading.localUpdatedAt,
            revision: synthesizedRevision,
          };
        } else if (isDisplacedTarget) {
          delete state.syncQueue[newId];
        }
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${oldId}`;
          const newKey = `${prefix}${newId}`;
          const unclaimedTargetPref = isDisplacedTarget ? undefined : previousPreferences[newKey];
          const mergedPref = mergeAnyReaderPreferenceValue(
            prefix,
            previousPreferences[oldKey],
            unclaimedTargetPref,
          );
          if (mergedPref !== undefined) {
            state.preferences[newKey] = mergedPref;
          } else if (isDisplacedTarget) {
            delete state.preferences[newKey];
          }
        }
      }

      for (const [stagedId, targetId] of stagedTablePlan) {
        const stagedRow = state.stagedReadingNotes[stagedId];
        if (!stagedRow) continue;
        const targetBook = incoming.get(targetId);
        const hasBookmarks = hasNonEmptyReaderPreferenceValue(stagedRow.bookmarksJson);
        const hasAnnotations = hasNonEmptyReaderPreferenceValue(stagedRow.annotationsJson);
        if (hasBookmarks) {
          const targetKey = `readerBookmarks:${targetId}`;
          const mergedVal = mergeAnyReaderPreferenceValue(
            'readerBookmarks:',
            state.preferences[targetKey],
            stagedRow.bookmarksJson,
          );
          if (mergedVal !== undefined) {
            state.preferences[targetKey] = mergedVal;
          }
        }
        if (hasAnnotations) {
          const targetKey = `readerAnnotations:${targetId}`;
          const mergedVal = mergeAnyReaderPreferenceValue(
            'readerAnnotations:',
            state.preferences[targetKey],
            stagedRow.annotationsJson,
          );
          if (mergedVal !== undefined) {
            state.preferences[targetKey] = mergedVal;
          }
        }
        if (hasBookmarks || hasAnnotations) {
          const metaKey = `${NOTE_META_PREFERENCE_PREFIX}${targetId}`;
          const baselineMeta =
            state.preferences[metaKey] ??
            (targetBook ? serializeCatalogBookNoteMeta(targetBook) : undefined);
          const stagedMeta = stagedReadingNotesModule?.serializeStagedNoteMeta(stagedRow);
          const mergedMeta = mergeAnyReaderPreferenceValue(
            NOTE_META_PREFERENCE_PREFIX,
            baselineMeta,
            stagedMeta,
          );
          if (mergedMeta !== undefined) {
            state.preferences[metaKey] = mergedMeta;
          }
        }
        stagedReadingNotesModule?.applyStagedReadingStateToBrowserState(
          stagedRow,
          targetId,
          state,
          normalizeChapterLabel,
        );
        delete state.stagedReadingNotes[stagedId];
      }

      for (const [stagedId, displacedId] of stagedPlan.displacedStagedMoves) {
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          delete state.preferences[`${prefix}${stagedId}`];
          const oldVal = stagedPreferencesSnapshot.get(`${prefix}${stagedId}`);
          if (oldVal !== undefined) {
            state.preferences[`${prefix}${displacedId}`] = oldVal;
          }
        }
      }
      for (const [stagedId, targetId] of stagedPlan.matchedTargetByStagedId) {
        if (stagedId === targetId) continue;
        const targetBook = incoming.get(targetId);
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          delete state.preferences[`${prefix}${stagedId}`];
        }
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const stagedVal = stagedPreferencesSnapshot.get(`${prefix}${stagedId}`);
          if (stagedVal === undefined) continue;
          const targetKey = `${prefix}${targetId}`;
          const baselineVal =
            state.preferences[targetKey] ??
            (prefix === NOTE_META_PREFERENCE_PREFIX && targetBook
              ? serializeCatalogBookNoteMeta(targetBook)
              : undefined);
          const mergedVal = mergeAnyReaderPreferenceValue(prefix, baselineVal, stagedVal);
          if (mergedVal !== undefined) {
            state.preferences[targetKey] = mergedVal;
          }
        }
        remapped.set(stagedId, targetId);
      }

      const unmatched = existing.filter(
        (book) =>
          !plan.claimedExistingIds.has(book.id) && !incoming.has(book.id) && !remapped.has(book.id),
      );
      let retained: BookRecord[];
      if (preserveMissing) {
        retained = [...displacedRetainedBooks];
        const sweptSeriesIds = new Set<number>([
          ...(reconciledSeriesIds ?? []),
          ...(missingSeriesIds ?? []),
        ]);
        if (sweptSeriesIds.size > 0) {
          for (const book of unmatched) {
            if (!sweptSeriesIds.has(book.seriesId)) {
              retained.push(book);
            } else if (hasBrowserLocalData(snapshotStateForLocalCheck, book)) {
              retained.push({ ...withoutRemoteProgressMarkers(book), remoteAvailable: false });
            } else {
              recordedInvalidatedIds.add(book.id);
              for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
                delete state.preferences[`${prefix}${book.id}`];
              }
            }
          }
          for (const seriesId of sweptSeriesIds) {
            delete nextFingerprints[`${serverId}:${seriesId}`];
          }
        } else {
          retained.push(...unmatched);
        }
        for (const fingerprint of effectiveSeriesFingerprints) {
          nextFingerprints[`${serverId}:${fingerprint.seriesId}`] = {
            ...fingerprint,
            serverId,
          };
        }
      } else {
        retained = [...displacedRetainedBooks];
        for (const book of unmatched) {
          if (
            (book.remoteAvailable !== false && retainedSeriesIds?.has(book.seriesId)) ||
            (book.remoteAvailable !== false && retainedBookIds?.has(book.id))
          ) {
            retained.push(book);
          } else if (hasBrowserLocalData(snapshotStateForLocalCheck, book)) {
            retained.push({ ...withoutRemoteProgressMarkers(book), remoteAvailable: false });
          } else {
            recordedInvalidatedIds.add(book.id);
            for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
              delete state.preferences[`${prefix}${book.id}`];
            }
          }
        }
        for (const fingerprint of effectiveSeriesFingerprints) {
          nextFingerprints[`${serverId}:${fingerprint.seriesId}`] = {
            ...fingerprint,
            serverId,
          };
        }
        const allowedFingerprints =
          keptFingerprintSeriesIds ??
          new Set([
            ...books.map((book) => book.seriesId),
            ...effectiveSeriesFingerprints.map((fp) => fp.seriesId),
          ]);
        for (const [key, row] of Object.entries(nextFingerprints)) {
          if (row.serverId === serverId && !allowedFingerprints.has(row.seriesId)) {
            delete nextFingerprints[key];
          }
        }
      }
      const began = snapshotStartedAt ? Date.parse(snapshotStartedAt) : Infinity;
      const merged = incomingList.map((book) => {
        const progressiveSameId =
          preSweepBookIds && !preSweepBookIds.has(book.id) && existingById.has(book.id)
            ? book.id
            : undefined;
        const sourceOldId =
          remappedFromNewId.get(book.id) ??
          plan.matchedOldIdByIncomingId.get(book.id) ??
          (sameIdMatchedIds.has(book.id) ? book.id : undefined) ??
          progressiveSameId;
        const previous = sourceOldId ? existingById.get(sourceOldId) : undefined;
        const incomingRemoteSize = book.remoteFileSize ?? book.fileSize;
        if (!previous) {
          const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
          return {
            ...book,
            downloadPath: book.downloadPath ?? null,
            downloadStatus: book.downloadStatus ?? 'none',
            remoteFileSize: incomingRemoteSize,
            syncProgress: book.syncProgress !== false,
            remoteAvailable: true,
            sortOrder: book.sortOrder ?? null,
            minNumber: book.minNumber ?? null,
            volumeNumber: book.volumeNumber ?? null,
            ...(hasDownload
              ? {
                  downloadedBytes: book.downloadedBytes ?? book.fileSize,
                  downloadedPages: book.downloadedPages ?? (book.pages > 0 ? book.pages : null),
                }
              : {}),
          };
        }
        const reading = state.readingState[book.id] ?? previousReadingState[previous.id];
        const pending =
          Boolean(state.syncQueue[book.id]) ||
          Boolean(previousSyncQueue[previous.id] && book.syncProgress !== false) ||
          reading?.pendingSync === true;
        const localUpdatedAt = normalizeKavitaUtcTimestamp(reading?.localUpdatedAt);
        const localSyncedAt = normalizeKavitaUtcTimestamp(
          reading?.localSyncedAt ?? reading?.syncedLocalUpdatedAt,
        );
        const changedDuringRefresh =
          Boolean(reading) &&
          ((localUpdatedAt !== null && Date.parse(localUpdatedAt) >= began) ||
            (localSyncedAt !== null && Date.parse(localSyncedAt) >= began));
        const localOnlyProgress = book.syncProgress === false || previous.syncProgress === false;
        const remappedChapterChanged =
          lineageRemappedFromNewId.has(book.id) ||
          (remappedFromNewId.has(book.id) &&
            (previous.chapterId !== book.chapterId || previous.seriesId !== book.seriesId));
        const remappedWithLocalProgress =
          remappedChapterChanged &&
          book.pagesRead === 0 &&
          !book.lastReadAt &&
          (previous.pagesRead > 0 || Boolean(reading));
        const preserveProgress =
          localOnlyProgress ||
          pending ||
          changedDuringRefresh ||
          unknownProgress.has(book.id) ||
          remappedWithLocalProgress;
        const preserveReadDate = preserveProgress || unknownReadDate.has(book.id);
        const previousHasDownload =
          Boolean(previous.downloadPath) || previous.downloadStatus === 'available';
        const downloadedBytes = previousHasDownload
          ? (previous.downloadedBytes ?? previous.fileSize)
          : null;
        const downloadedPages = previousHasDownload
          ? (previous.downloadedPages ?? (previous.pages > 0 ? previous.pages : null))
          : null;
        const remoteFileSize = incomingRemoteSize ?? previous.remoteFileSize ?? null;
        const isLegacyMultiFileSplit =
          previous.fileId == null && !previous.multiFileChapter && Boolean(book.multiFileChapter);
        const preservedPagesRead = isLegacyMultiFileSplit
          ? previous.pagesRead
          : scalePreservedPagesRead(
              previous.pages,
              previous.pagesRead,
              book.pages,
              reading?.percentage ?? null,
            );
        const nextPagesRead = preserveProgress ? preservedPagesRead : book.pagesRead;
        if (!remapped.has(previous.id)) {
          if (book.syncProgress === false) {
            if (
              state.syncQueue[book.id] ||
              previousSyncQueue[previous.id] ||
              previous.syncProgress !== false
            ) {
              disabledSyncIds.add(book.id);
              disabledSyncIds.add(previous.id);
            }
            delete state.syncQueue[book.id];
            if (state.readingState[book.id]?.pendingSync) {
              state.readingState[book.id] = {
                ...state.readingState[book.id]!,
                pendingSync: false,
              };
            }
          } else if (state.syncQueue[book.id]) {
            const currentQueue = state.syncQueue[book.id]!;
            state.syncQueue[book.id] = {
              ...currentQueue,
              payloadJson: updatePendingProgressRouting(
                currentQueue.payloadJson,
                {
                  libraryId: book.libraryId,
                  seriesId: book.seriesId,
                  volumeId: book.volumeId,
                  chapterId: book.chapterId,
                  pages: book.pages,
                  pagesRead: nextPagesRead,
                  downloadedPages: isLegacyMultiFileSplit ? null : downloadedPages,
                  downloadPath: previous.downloadPath,
                  downloadStatus: previous.downloadStatus,
                  percentage: reading?.percentage ?? null,
                },
                {
                  sourcePages: isLegacyMultiFileSplit ? book.pages : previous.pages,
                  persistBaseline: !isLegacyMultiFileSplit,
                },
              ),
            };
          }
        }
        const preservedCoverPresence =
          typeof book.hasCoverImage === 'boolean'
            ? book.hasCoverImage
            : previous.seriesId === book.seriesId
              ? previous.hasCoverImage
              : undefined;
        const mergedRecord: BookRecord = {
          ...withoutRemoteProgressMarkers(previous),
          ...book,
          id: book.id,
          serverId,
          fileId: book.fileId ?? previous.fileId ?? null,
          syncProgress: book.syncProgress !== false,
          remoteAvailable: true,
          downloadPath: previous.downloadPath,
          downloadStatus: previous.downloadStatus,
          fileSize: previousHasDownload ? (downloadedBytes ?? previous.fileSize) : remoteFileSize,
          remoteFileSize,
          downloadedBytes,
          downloadedPages,
          chapterKey: book.chapterKey ?? previous.chapterKey ?? null,
          ...(sourceOldId && sourceOldId !== book.id && book.coverKey === undefined
            ? { coverKey: null }
            : {}),
          pagesRead: nextPagesRead,
          lastReadAt: preserveReadDate ? previous.lastReadAt : book.lastReadAt,
          sortOrder: book.sortOrder ?? null,
          minNumber: book.minNumber ?? null,
          volumeNumber: book.volumeNumber ?? null,
        };
        if (typeof preservedCoverPresence === 'boolean') {
          mergedRecord.hasCoverImage = preservedCoverPresence;
        } else {
          delete mergedRecord.hasCoverImage;
        }
        return mergedRecord;
      });
      state.books = [
        ...state.books.filter((book) => book.serverId !== serverId),
        ...merged,
        ...retained,
      ];
      for (const book of retained) {
        if (book.remoteAvailable === false && book.id.includes(':offline')) {
          offlineRetainedIds.push(book.id);
        }
      }
      state.seriesFingerprints = nextFingerprints;
      recordLineageRemaps(
        serverId,
        books,
        remapped,
        displacedRetainedMoves,
        recordedInvalidatedIds,
      );
      for (const id of disabledSyncIds) {
        remappedSnapshotJournalCleanupIds.push(id);
      }
      sameChapterRekeys.clear();
      staleJournalIds.clear();
      for (const id of [
        ...plan.evictedIds,
        ...displacedEvictedIds,
        ...displacedRetainedMoves.keys(),
      ]) {
        staleJournalIds.add(id);
      }
      for (const [oldId, newId] of remapped) {
        const oldBook = existingById.get(oldId);
        const newBook = incoming.get(newId);
        if (
          oldBook &&
          newBook &&
          oldBook.syncProgress !== false &&
          newBook.syncProgress !== false &&
          oldBook.chapterId === newBook.chapterId
        ) {
          sameChapterRekeys.set(oldId, newId);
        } else {
          staleJournalIds.add(oldId);
          if (newBook?.syncProgress === false) staleJournalIds.add(newId);
        }
      }
      for (const book of incomingList) {
        if (book.syncProgress === false) staleJournalIds.add(book.id);
      }
      for (const id of remappedSnapshotJournalCleanupIds) staleJournalIds.add(id);
    });
    const postState = readBrowserState();
    for (const book of postState.books) {
      if (
        book.serverId === serverId &&
        book.remoteAvailable === false &&
        book.id.includes(':offline')
      ) {
        const displacedSourceId = book.id.replace(/:offline(?:-\d+)?$/, '');
        if (!sameChapterRekeys.has(displacedSourceId)) {
          staleJournalIds.add(displacedSourceId);
        }
      }
    }
    for (const retainedId of offlineRetainedIds) {
      staleJournalIds.add(retainedId.replace(/:offline(?:-\d+)?$/, ''));
    }
    await rekeyUnconfirmedUploads(serverId, sameChapterRekeys, {
      deleteBookIds: staleJournalIds,
      expectedEpoch: syncEpoch,
    });
    return remapped;
  }
  if (
    preserveMissing &&
    books.length === 0 &&
    effectiveSeriesFingerprints.length === 0 &&
    !hasReconciledSeries &&
    !missingSeriesIds?.size
  ) {
    return new Map();
  }
  const targetEpoch = databaseResetGeneration;
  const db = await openConnectionForEpoch(targetEpoch);
  if (!db || resetting || databaseResetGeneration !== targetEpoch) return new Map();
  return reconcileBooksInTransaction(
    db,
    serverId,
    books,
    undefined,
    preserveMissing,
    snapshotStartedAt,
    {
      seriesFingerprints,
      reconciledSeriesIds,
      remoteSeriesIds,
      retainedSeriesIds,
      retainedBookIds,
      keptFingerprintSeriesIds,
      missingSeriesIds,
      preSweepBookIds,
    },
    targetEpoch,
  );
}

// An upload can finish while the catalog is in flight and clear pending_sync.
const preserveReadingProgress = `EXISTS (
  SELECT 1 FROM reading_state WHERE book_id=excluded.id AND (
    pending_sync=1 OR julianday(local_updated_at)>=julianday(?) OR
    julianday(local_synced_at)>=julianday(?)
  )
) OR EXISTS (SELECT 1 FROM sync_queue WHERE book_id=excluded.id)`;

const replaceBookStatement = `INSERT INTO books
  (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, writers_json, series,
   description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
   pages, pages_read, created_at, last_read_at, remote_available,
   remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, cover_path, has_cover_image,
   file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
   sort_order, min_number, volume_number)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
   library_id=excluded.library_id, series_id=excluded.series_id,
   volume_id=excluded.volume_id, chapter_id=excluded.chapter_id,
   title=excluded.title, author=excluded.author, writers_json=excluded.writers_json,
   series=excluded.series,
   description_html=excluded.description_html, format=excluded.format,
   metadata_refreshed_at=excluded.metadata_refreshed_at,
   download_path=COALESCE(books.download_path, excluded.download_path),
   download_status=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available' THEN books.download_status
     ELSE excluded.download_status
   END,
   file_size=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available'
       OR excluded.download_path IS NOT NULL OR excluded.download_status='available'
       THEN COALESCE(books.downloaded_bytes, excluded.downloaded_bytes, books.file_size, excluded.file_size)
     ELSE COALESCE(excluded.remote_file_size, excluded.file_size, books.file_size)
   END,
   remote_file_size=COALESCE(excluded.remote_file_size, books.remote_file_size),
   downloaded_bytes=COALESCE(
     books.downloaded_bytes,
     excluded.downloaded_bytes,
     CASE WHEN books.download_path IS NOT NULL OR books.download_status='available' THEN books.file_size ELSE NULL END
   ),
   downloaded_pages=COALESCE(
     books.downloaded_pages,
     excluded.downloaded_pages,
     CASE WHEN (books.download_path IS NOT NULL OR books.download_status='available') AND books.pages>0 THEN books.pages ELSE NULL END
   ),
   chapter_key=COALESCE(excluded.chapter_key, books.chapter_key),
   pages=excluded.pages,
   pages_read=CASE
     WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ${preserveReadingProgress} THEN
       CASE
         WHEN books.pages>0 AND books.pages_read>=books.pages AND excluded.pages>0
           AND NOT (books.file_id IS NULL AND books.multi_file_chapter=0 AND excluded.multi_file_chapter=1)
           THEN excluded.pages
         WHEN books.pages>0 AND books.pages_read>0 AND books.pages_read<books.pages AND excluded.pages>0 AND excluded.pages<>books.pages
           AND NOT (books.file_id IS NULL AND books.multi_file_chapter=0 AND excluded.multi_file_chapter=1)
           THEN
           MIN(
             MAX(0, excluded.pages - 1),
             MAX(1, CAST((CAST(books.pages_read AS REAL) * excluded.pages) / books.pages + 0.5 AS INTEGER))
           )
         ELSE books.pages_read
       END
     ELSE excluded.pages_read
   END,
   created_at=excluded.created_at,
   last_read_at=CASE WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ?=0 OR ${preserveReadingProgress}
     THEN books.last_read_at ELSE excluded.last_read_at END,
   remote_available=excluded.remote_available,
   cover_path=excluded.cover_path,
   has_cover_image=CASE
     WHEN books.series_id=excluded.series_id THEN COALESCE(excluded.has_cover_image, books.has_cover_image)
     ELSE excluded.has_cover_image
   END,
   file_id=COALESCE(excluded.file_id, books.file_id), file_name=excluded.file_name,
   chapter_epub_index=excluded.chapter_epub_index,
   multi_file_chapter=excluded.multi_file_chapter,
   sync_progress=excluded.sync_progress,
   sort_order=excluded.sort_order,
   min_number=excluded.min_number,
   volume_number=excluded.volume_number`;

const BASE_BOOK_COLUMNS_WITHOUT_ID = [
  'server_id',
  'library_id',
  'series_id',
  'volume_id',
  'chapter_id',
  'title',
  'author',
  'writers_json',
  'series',
  'description_html',
  'cover_path',
  'has_cover_image',
  'format',
  'metadata_refreshed_at',
  'download_path',
  'download_status',
  'file_size',
  'pages',
  'pages_read',
  'created_at',
  'last_read_at',
  'remote_available',
  'file_id',
  'file_name',
  'remote_file_size',
  'downloaded_bytes',
  'downloaded_pages',
  'chapter_key',
  'chapter_epub_index',
  'multi_file_chapter',
  'sync_progress',
  'sort_order',
  'min_number',
  'volume_number',
] as const;

const bookColumnsWithoutId = BASE_BOOK_COLUMNS_WITHOUT_ID.join(', ');

const OPTIONAL_STUDY_TABLES = ['annotations', 'bookmarks', 'reading_history'] as const;

interface IdentityMigrationSchema {
  extraBookColumns: readonly string[];
  bookColumnsCsv: string;
  studyTables: ReadonlySet<string>;
  hasSyncQueueErrorKeys: boolean;
  hasSyncQueueRevision: boolean;
  hasReadingStateServerBaseline: boolean;
  hasReadingStateSyncRevision: boolean;
}

const DEFAULT_IDENTITY_MIGRATION_SCHEMA: IdentityMigrationSchema = {
  extraBookColumns: [],
  bookColumnsCsv: bookColumnsWithoutId,
  studyTables: new Set(),
  hasSyncQueueErrorKeys: false,
  hasSyncQueueRevision: true,
  hasReadingStateServerBaseline: true,
  hasReadingStateSyncRevision: true,
};

const SAFE_SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;

async function queryIdentityMigrationSchema(
  db: Pick<SQLiteDBConnection, 'query'>,
): Promise<IdentityMigrationSchema> {
  const [tableInfo, syncQueueInfo, readingStateInfo, studyTableInfo] = await Promise.all([
    db.query("PRAGMA table_info('books')"),
    db.query("PRAGMA table_info('sync_queue')"),
    db.query("PRAGMA table_info('reading_state')"),
    db.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('annotations', 'bookmarks', 'reading_history')",
    ),
  ]);
  const knownColumns = new Set<string>(['id', ...BASE_BOOK_COLUMNS_WITHOUT_ID]);
  const extraBookColumns = (tableInfo.values ?? [])
    .map((row) => String(row.name))
    .filter((name) => SAFE_SQL_IDENTIFIER.test(name) && !knownColumns.has(name));
  const allColumns =
    extraBookColumns.length > 0
      ? [...BASE_BOOK_COLUMNS_WITHOUT_ID, ...extraBookColumns].join(', ')
      : bookColumnsWithoutId;
  const studyTables = new Set(
    (studyTableInfo.values ?? [])
      .map((row) => String(row.name))
      .filter((name) => (OPTIONAL_STUDY_TABLES as readonly string[]).includes(name)),
  );
  const syncQueueRows = syncQueueInfo.values ?? [];
  const syncQueueColumns = new Set(syncQueueRows.map((row) => String(row.name).toLowerCase()));
  const readingStateRows = readingStateInfo.values ?? [];
  const readingStateColumns = new Set(
    readingStateRows.map((row) => String(row.name).toLowerCase()),
  );
  return {
    extraBookColumns,
    bookColumnsCsv: allColumns,
    studyTables,
    hasSyncQueueErrorKeys:
      syncQueueColumns.has('last_error_key') && syncQueueColumns.has('last_error_params'),
    hasSyncQueueRevision: syncQueueRows.length === 0 || syncQueueColumns.has('revision'),
    hasReadingStateServerBaseline:
      readingStateRows.length === 0 ||
      (readingStateColumns.has('server_page_num') && readingStateColumns.has('server_xpath')),
    hasReadingStateSyncRevision:
      readingStateRows.length === 0 || readingStateColumns.has('sync_revision'),
  };
}

function moveBookIdentityTasks(
  sourceId: string,
  targetId: string,
  clearTargetPreferences: boolean,
  schema: IdentityMigrationSchema = DEFAULT_IDENTITY_MIGRATION_SCHEMA,
): capTask[] {
  const tasks: capTask[] = [];
  if (clearTargetPreferences) {
    tasks.push({
      statement: `DELETE FROM preferences WHERE key IN (?, ?, ?, ?, ?)
        AND EXISTS (SELECT 1 FROM books WHERE id = ?)`,
      values: [...readerPreferenceKeys(targetId), sourceId],
    });
  }
  tasks.push(
    {
      statement: `INSERT INTO books (id, ${schema.bookColumnsCsv})
        SELECT ?, ${schema.bookColumnsCsv} FROM books WHERE id = ?`,
      values: [targetId, sourceId],
    },
    {
      statement: 'UPDATE reading_state SET book_id = ? WHERE book_id = ?',
      values: [targetId, sourceId],
    },
    {
      statement: 'UPDATE sync_queue SET book_id = ? WHERE book_id = ?',
      values: [targetId, sourceId],
    },
    {
      statement: `UPDATE OR REPLACE preferences
        SET key = substr(key, 1, instr(key, ':')) || ?
        WHERE key IN (?, ?, ?, ?, ?)`,
      values: [targetId, ...readerPreferenceKeys(sourceId)],
    },
  );
  for (const studyTable of OPTIONAL_STUDY_TABLES) {
    if (schema.studyTables.has(studyTable)) {
      tasks.push({
        statement: `UPDATE OR IGNORE ${studyTable} SET book_id = ? WHERE book_id = ?`,
        values: [targetId, sourceId],
      });
    }
  }
  tasks.push({
    statement: 'DELETE FROM books WHERE id = ? AND EXISTS (SELECT 1 FROM books WHERE id = ?)',
    values: [sourceId, targetId],
  });
  return tasks;
}

function evictBookIdentityTasks(serverId: string, bookId: string): capTask[] {
  return [
    {
      statement: `DELETE FROM preferences WHERE key IN (?, ?, ?, ?, ?)
        AND EXISTS (SELECT 1 FROM books WHERE id = ? AND server_id = ?)`,
      values: [...readerPreferenceKeys(bookId), bookId, serverId],
    },
    {
      statement: 'DELETE FROM books WHERE id = ? AND server_id = ?',
      values: [bookId, serverId],
    },
  ];
}

function plannedNativeIdentityTasks(
  serverId: string,
  plan: BookReconciliationPlan,
  schema: IdentityMigrationSchema = DEFAULT_IDENTITY_MIGRATION_SCHEMA,
): capTask[] {
  const tasks: capTask[] = [];
  plan.rekeys.forEach(({ oldId }, index) => {
    tasks.push(...moveBookIdentityTasks(oldId, `${REKEY_TEMP_PREFIX}${index}`, false, schema));
  });
  for (const evictedId of plan.evictedIds) {
    tasks.push(...evictBookIdentityTasks(serverId, evictedId));
  }
  plan.rekeys.forEach(({ newId }, index) => {
    tasks.push(...moveBookIdentityTasks(`${REKEY_TEMP_PREFIX}${index}`, newId, true, schema));
  });
  return tasks;
}

function sqlOnlyIdentityTasks(serverId: string, incomingBooks: readonly BookRecord[]): capTask[] {
  const uniqueBooks = [...new Map(incomingBooks.map((book) => [book.id, book])).values()];
  const tasks: capTask[] = [];

  uniqueBooks.forEach((book, index) => {
    const tempId = `${REKEY_TEMP_PREFIX}${index}`;
    let matchSubquery: string;
    let matchParams: unknown[];
    if (book.fileId != null) {
      const legacyId = legacyChapterBookId(serverId, book);
      const allowNull = (book.chapterEpubIndex ?? 0) === 0 ? 1 : 0;
      matchSubquery = `(SELECT id FROM books
        WHERE server_id = ?
          AND id NOT LIKE '${REKEY_TEMP_PREFIX}%'
          AND (file_id = ? OR (? = 1 AND file_id IS NULL AND (id = ? OR id = ?)))
        ORDER BY
          CASE WHEN file_id = ? THEN 0 ELSE 1 END,
          CASE WHEN chapter_id = ? THEN 0 ELSE 1 END,
          CASE WHEN id = ? THEN 0 ELSE 1 END
        LIMIT 1)`;
      matchParams = [
        serverId,
        book.fileId,
        allowNull,
        book.id,
        legacyId,
        book.fileId,
        book.chapterId,
        book.id,
      ];
    } else {
      matchSubquery = `(SELECT id FROM books
        WHERE server_id = ? AND id = ? AND file_id IS NULL
        LIMIT 1)`;
      matchParams = [serverId, book.id];
    }
    tasks.push(
      {
        statement: `INSERT INTO books (id, ${bookColumnsWithoutId})
          SELECT ?, ${bookColumnsWithoutId} FROM books WHERE id = ${matchSubquery}`,
        values: [tempId, ...matchParams],
      },
      {
        statement: `UPDATE reading_state SET book_id = ? WHERE book_id = ${matchSubquery}`,
        values: [tempId, ...matchParams],
      },
      {
        statement: `UPDATE sync_queue SET book_id = ? WHERE book_id = ${matchSubquery}`,
        values: [tempId, ...matchParams],
      },
      {
        statement: `UPDATE OR REPLACE preferences
          SET key = substr(key, 1, instr(key, ':')) || ?
          WHERE key IN (
            SELECT prefix || matched.id
            FROM (
              SELECT 'readerBookmarks:' AS prefix
              UNION ALL SELECT 'readerHistory:'
              UNION ALL SELECT 'readerAnnotations:'
              UNION ALL SELECT 'readerReturnStack:'
              UNION ALL SELECT 'readerNoteMeta:'
            )
            JOIN (SELECT id FROM books WHERE id = ${matchSubquery}) AS matched
          )`,
        values: [tempId, ...matchParams],
      },
      {
        statement: `DELETE FROM books WHERE id = ${matchSubquery}
          AND EXISTS (SELECT 1 FROM books WHERE id = ?)`,
        values: [...matchParams, tempId],
      },
    );
  });

  uniqueBooks.forEach((book, index) => {
    const tempId = `${REKEY_TEMP_PREFIX}${index}`;
    tasks.push(
      ...evictBookIdentityTasks(serverId, book.id),
      ...moveBookIdentityTasks(tempId, book.id, true),
    );
  });

  return tasks;
}

function parseNullableInteger(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function parseNullableNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function queryExistingBookIdentities(
  db: Pick<SQLiteDBConnection, 'query'>,
  serverId: string,
): Promise<ExistingBookIdentity[]> {
  const result = await db.query(
    `SELECT id, library_id, series_id, chapter_id, file_id, multi_file_chapter,
       title, author, series, chapter_key
     FROM books WHERE server_id = ?`,
    [serverId],
  );
  return (result.values ?? []).map((row) => ({
    id: String(row.id),
    libraryId: Number(row.library_id ?? 0),
    seriesId: Number(row.series_id ?? 0),
    chapterId: Number(row.chapter_id),
    title: row.title == null ? '' : String(row.title),
    author: row.author ? String(row.author) : null,
    series: row.series ? String(row.series) : null,
    chapterKey: row.chapter_key ? String(row.chapter_key) : null,
    fileId: parseNullableInteger(row.file_id),
    multiFileChapter: Number(row.multi_file_chapter ?? 0) !== 0,
  }));
}

function replaceBookTask(
  serverId: string,
  book: BookRecord,
  refreshedAt: string,
  snapshotStartedAt: string | null = null,
): capTask {
  const normalizedSnapshotStartedAt = normalizeKavitaUtcTimestamp(snapshotStartedAt);
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  const remoteFileSize = book.remoteFileSize !== undefined ? book.remoteFileSize : book.fileSize;
  const downloadedBytes = hasDownload
    ? book.downloadedBytes !== undefined
      ? book.downloadedBytes
      : book.fileSize
    : null;
  const downloadedPages = hasDownload
    ? book.downloadedPages !== undefined
      ? book.downloadedPages
      : book.pages > 0
        ? book.pages
        : null
    : null;
  return {
    statement: replaceBookStatement,
    values: [
      book.id,
      serverId,
      book.libraryId,
      book.seriesId,
      book.volumeId,
      book.chapterId,
      book.title,
      book.author,
      serializeWritersJson(book.writers),
      book.series,
      book.descriptionHtml,
      book.format,
      refreshedAt,
      book.downloadPath,
      book.downloadStatus,
      book.fileSize,
      book.pages,
      book.pagesRead,
      book.createdAt,
      normalizeKavitaUtcTimestamp(book.lastReadAt),
      book.remoteAvailable !== false ? 1 : 0,
      remoteFileSize,
      downloadedBytes,
      downloadedPages,
      book.chapterKey ?? null,
      book.coverKey ?? null,
      typeof book.hasCoverImage === 'boolean' ? (book.hasCoverImage ? 1 : 0) : null,
      book.fileId ?? null,
      sanitizeEpubFileName(book.fileName),
      book.chapterEpubIndex ?? 0,
      book.multiFileChapter ? 1 : 0,
      book.syncProgress === false ? 0 : 1,
      book.sortOrder ?? null,
      book.minNumber ?? null,
      book.volumeNumber ?? null,
      book.remoteProgressKnown === false ? 0 : 1,
      normalizedSnapshotStartedAt,
      normalizedSnapshotStartedAt,
      book.remoteProgressKnown === false ? 0 : 1,
      book.remoteReadDateKnown === false ? 0 : 1,
      normalizedSnapshotStartedAt,
      normalizedSnapshotStartedAt,
    ],
  };
}

/**
 * Apply a native library refresh as one SQLite transaction. The UPSERT only
 * changes metadata and progress columns on existing rows, leaving downloaded
 * file columns and related reading/sync rows intact.
 */
export async function replaceBooksInTransaction(
  db: Pick<SQLiteDBConnection, 'executeSet'> & Partial<Pick<SQLiteDBConnection, 'query'>>,
  serverId: string,
  books: BookRecord[],
  refreshedAt = new Date().toISOString(),
): Promise<void> {
  if (books.length === 0) return;
  if (books.every((book) => book.fileId == null)) {
    await executeNativeTransaction(
      db,
      books.map((book) => replaceBookTask(serverId, book, refreshedAt)),
    );
    return;
  }
  await enqueueNativeWrite(async () => {
    let identityTasks: capTask[];
    if (typeof db.query === 'function') {
      const queryDb = { query: db.query.bind(db) };
      const plan = planBookFileReconciliation(
        serverId,
        await queryExistingBookIdentities(queryDb, serverId),
        books,
        { verifyWorkIdentity: false },
      );
      const schema =
        plan.rekeys.length > 0
          ? await queryIdentityMigrationSchema(queryDb)
          : DEFAULT_IDENTITY_MIGRATION_SCHEMA;
      identityTasks = plannedNativeIdentityTasks(serverId, plan, schema);
    } else {
      identityTasks = sqlOnlyIdentityTasks(serverId, books);
    }
    const tasks = [
      ...identityTasks,
      ...books.map((book) => replaceBookTask(serverId, book, refreshedAt)),
    ];
    await runNativeStatementSet(db, tasks);
  });
}

const upsertSeriesFingerprintStatement = `INSERT INTO series_fingerprints
  (server_id, series_id, library_id, name, format, pages, pages_read, created,
   latest_read_date, last_chapter_added_utc, cover_token, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(server_id, series_id) DO UPDATE SET
   library_id=excluded.library_id, name=excluded.name, format=excluded.format,
   pages=excluded.pages, pages_read=excluded.pages_read, created=excluded.created,
   latest_read_date=excluded.latest_read_date,
   last_chapter_added_utc=excluded.last_chapter_added_utc,
   cover_token=excluded.cover_token,
   updated_at=excluded.updated_at`;

function upsertSeriesFingerprintTask(
  serverId: string,
  fingerprint: SeriesFingerprint,
  updatedAt: string,
): capTask {
  return {
    statement: upsertSeriesFingerprintStatement,
    values: [
      serverId,
      fingerprint.seriesId,
      fingerprint.libraryId,
      fingerprint.name,
      fingerprint.format,
      fingerprint.pages,
      fingerprint.pagesRead,
      fingerprint.created,
      fingerprint.latestReadDate,
      fingerprint.lastChapterAddedUtc,
      fingerprint.coverToken ?? '',
      updatedAt,
    ],
  };
}

const retainedBookCondition = `(download_path IS NOT NULL OR download_status='available'
  OR EXISTS (SELECT 1 FROM reading_state WHERE reading_state.book_id=books.id)
  OR EXISTS (SELECT 1 FROM sync_queue WHERE sync_queue.book_id=books.id)
  OR EXISTS (
    SELECT 1 FROM preferences
    WHERE preferences.key IN (
      'readerBookmarks:' || books.id,
      'readerAnnotations:' || books.id,
      'readerHistory:' || books.id,
      'readerReturnStack:' || books.id
    )
    AND TRIM(preferences.value) NOT IN ('', '[]')
  ))`;

function buildRetainedBookCondition(schema: IdentityMigrationSchema): string {
  const studyChecks: string[] = [];
  if (schema.studyTables.has('annotations')) {
    studyChecks.push(
      "EXISTS (SELECT 1 FROM annotations WHERE annotations.book_id=books.id AND annotations.sync_state!='pending_delete')",
    );
  }
  if (schema.studyTables.has('bookmarks')) {
    studyChecks.push(
      "EXISTS (SELECT 1 FROM bookmarks WHERE bookmarks.book_id=books.id AND bookmarks.sync_state!='pending_delete')",
    );
  }
  if (schema.studyTables.has('reading_history')) {
    studyChecks.push(
      'EXISTS (SELECT 1 FROM reading_history WHERE reading_history.book_id=books.id)',
    );
  }
  if (studyChecks.length === 0) return retainedBookCondition;
  return `(${retainedBookCondition} OR ${studyChecks.join(' OR ')})`;
}

interface ExistingBookSnapshot extends LineageCandidate {
  libraryId: number;
  volumeId: number;
  fileId: number | null;
  multiFileChapter: boolean;
  pages: number;
  pagesRead: number;
  createdAt: string;
  lastReadAt: string | null;
  downloadPath: string | null;
  downloadStatus: string;
  fileSize: number | null;
  remoteFileSize: number | null;
  downloadedBytes: number | null;
  downloadedPages: number | null;
  remoteAvailable: boolean;
  hasCoverImage?: boolean;
}

export interface NativeReconcileSweepOptions {
  seriesFingerprints?: readonly SeriesFingerprint[] | undefined;
  reconciledSeriesIds?: ReadonlySet<number> | undefined;
  remoteSeriesIds?: ReadonlySet<number> | undefined;
  retainedSeriesIds?: ReadonlySet<number> | undefined;
  retainedBookIds?: ReadonlySet<string> | undefined;
  keptFingerprintSeriesIds?: ReadonlySet<number> | undefined;
  missingSeriesIds?: ReadonlySet<number> | undefined;
  preSweepBookIds?: ReadonlySet<string> | undefined;
}

/** Apply metadata and optional removal reconciliation atomically on native SQLite. */
export async function reconcileBooksInTransaction(
  db: Pick<SQLiteDBConnection, 'executeSet'> & Partial<Pick<SQLiteDBConnection, 'query'>>,
  serverId: string,
  books: BookRecord[],
  refreshedAt = new Date().toISOString(),
  preserveMissing = false,
  snapshotStartedAt: string | null = null,
  sweepOptions: NativeReconcileSweepOptions = {},
  targetEpoch?: number,
): Promise<Map<string, string>> {
  const {
    seriesFingerprints,
    reconciledSeriesIds,
    remoteSeriesIds,
    retainedSeriesIds,
    retainedBookIds,
    keptFingerprintSeriesIds,
    missingSeriesIds,
    preSweepBookIds,
  } = sweepOptions;
  const hasReconciledSeries = Boolean(reconciledSeriesIds && reconciledSeriesIds.size > 0);
  const reconcileCompleteSeries = !preserveMissing || hasReconciledSeries;
  const canSaveFingerprints =
    !preserveMissing ||
    (reconciledSeriesIds !== undefined &&
      (seriesFingerprints ?? []).every((fp) => reconciledSeriesIds.has(fp.seriesId)));
  const effectiveSeriesFingerprints = canSaveFingerprints ? (seriesFingerprints ?? []) : [];
  const sweptSeriesIds = preserveMissing
    ? new Set<number>([...(reconciledSeriesIds ?? []), ...(missingSeriesIds ?? [])])
    : new Set<number>();
  if (
    preserveMissing &&
    books.length === 0 &&
    effectiveSeriesFingerprints.length === 0 &&
    sweptSeriesIds.size === 0
  ) {
    return new Map();
  }
  const keepStamp = refreshedAt || new Date().toISOString();
  const hasFileIds = books.some((book) => book.fileId != null);
  const reconcileGeneration = targetEpoch ?? databaseResetGeneration;
  const normalizedSnapshotStartedAt = normalizeKavitaUtcTimestamp(snapshotStartedAt);
  const useDeltaRetention =
    !preserveMissing && (retainedSeriesIds !== undefined || retainedBookIds !== undefined);
  const syncEpoch = getSyncStorageEpoch(serverId);

  return enqueueNativeWrite(async () => {
    if (
      retiredConnections.has(db) ||
      (targetEpoch !== undefined &&
        (resetting ||
          databaseResetGeneration !== targetEpoch ||
          connection !== db ||
          connectionGeneration !== targetEpoch))
    ) {
      return new Map();
    }
    const remapped = new Map<string, string>();
    let lineageRemapped = new Map<string, string>();
    let matchedOldIdByIncomingId: ReadonlyMap<string, string> | undefined;
    const displacedRetainedMoves = new Map<string, string>();
    const displacedEvictedIds: string[] = [];
    let evictedIds: string[] = [];
    let sqlFallbackIdentityTasks: capTask[] = [];
    let schema = DEFAULT_IDENTITY_MIGRATION_SCHEMA;
    const existingById = new Map<string, ExistingBookSnapshot>();
    const readingByBookId = new Map<
      string,
      {
        cfi: string;
        xpath: string | null;
        localUpdatedAt: string;
        localSyncedAt: string | null;
        pendingSync: boolean;
        percentage: number | null;
        serverPageNum: number | null;
        syncRevision: number;
      }
    >();
    const syncPayloadByBookId = new Map<string, string>();
    const readerPreferences = new Map<string, string>();
    const stagedPreferences = new Map<string, string>();
    const stagedTableNotesById = new Map<string, StagedReadingNoteRecord>();
    let stagedTablePlan = new Map<string, string>();
    let stagedReadingNotesModule: typeof StagedReadingNotesModule | null = null;
    let stagedPlan: StagedNoteReconciliationPlan = {
      matchedTargetByStagedId: new Map(),
      displacedStagedMoves: new Map(),
    };
    const studyBookIds = new Set<string>();

    if (typeof db.query === 'function') {
      const queryDb = { query: db.query.bind(db) };
      if (books.length > 0) {
        const queryStagedTableNotes = (): Promise<DBSQLiteValues> =>
          queryDb
            .query(
              `SELECT staged_id, server_id, source_book_id, title, author, series, chapter_key,
                      file_name, library_id, series_id, chapter_id, file_id,
                      bookmarks_json, annotations_json, reading_state_json, updated_at
               FROM staged_reading_notes
               WHERE server_id = ?
               ORDER BY updated_at ASC, staged_id ASC`,
              [serverId],
            )
            .catch((error: unknown) => {
              if (isMissingTableError(error, 'staged_reading_notes')) {
                return { values: [] };
              }
              throw error;
            });
        const stagedPrefixes = STAGED_NOTE_PREFERENCE_PREFIXES.map(
          (prefix) => `${prefix}${serverId}:`,
        );
        const { clause: stagedPrefClause, params: stagedPrefParams } = buildPrefixRangeFilter(
          'key',
          stagedPrefixes,
        );
        const queryStagedPrefs = (): Promise<DBSQLiteValues> =>
          stagedPrefClause
            ? queryDb
                .query(
                  `SELECT key, value FROM preferences
                 WHERE ${stagedPrefClause}
                   AND NOT EXISTS (
                     SELECT 1 FROM books
                     WHERE books.id = substr(preferences.key, instr(preferences.key, ':') + 1)
                   )`,
                  stagedPrefParams,
                )
                .catch((error: unknown) => {
                  if (
                    isMissingTableError(error, 'preferences') ||
                    isMissingTableError(error, 'books')
                  ) {
                    return { values: [] };
                  }
                  throw error;
                })
            : Promise.resolve({ values: [] });

        const selectColumns = `id, library_id, series_id, volume_id, chapter_id, file_id, multi_file_chapter, sync_progress,
                title, author, series, pages, pages_read, created_at, last_read_at,
                download_path, download_status, file_size, remote_file_size,
                downloaded_bytes, downloaded_pages, chapter_key, remote_available, has_cover_image`;
        let existingRows: NonNullable<DBSQLiteValues['values']>;
        let stagedPrefRowsResult: DBSQLiteValues;
        let stagedTableRowsResult: DBSQLiteValues;
        if (!preserveMissing) {
          const [existingRowsResult, stagedResult, stagedTableResult] = await Promise.all([
            queryDb.query(
              `SELECT ${selectColumns}
              FROM books WHERE server_id=?`,
              [serverId],
            ),
            queryStagedPrefs(),
            queryStagedTableNotes(),
          ]);
          existingRows = existingRowsResult.values ?? [];
          stagedPrefRowsResult = stagedResult;
          stagedTableRowsResult = stagedTableResult;
        } else {
          const seriesIds = new Set<number>();
          const fileIds = new Set<number>();
          const lookupBookIds = new Set<string>();
          for (const book of books) {
            seriesIds.add(book.seriesId);
            if (book.fileId != null) {
              fileIds.add(book.fileId);
            }
            lookupBookIds.add(book.id);
            lookupBookIds.add(legacyChapterBookId(serverId, book));
          }
          if (hasReconciledSeries) {
            for (const seriesId of reconciledSeriesIds!) {
              seriesIds.add(seriesId);
            }
            for (const seriesId of missingSeriesIds ?? []) {
              seriesIds.add(seriesId);
            }
            if (remoteSeriesIds !== undefined) {
              const remoteIds = [...remoteSeriesIds];
              const localSeriesQuery =
                remoteIds.length > 0 && remoteIds.length < SQLITE_PARAMETER_CHUNK_SIZE
                  ? await queryDb.query(
                      `SELECT DISTINCT series_id FROM books WHERE server_id=? AND series_id NOT IN (${placeholders(remoteIds.length)})`,
                      [serverId, ...remoteIds],
                    )
                  : await queryDb.query('SELECT DISTINCT series_id FROM books WHERE server_id=?', [
                      serverId,
                    ]);
              for (const row of localSeriesQuery.values ?? []) {
                const seriesId = Number(row.series_id);
                if (!remoteSeriesIds.has(seriesId)) {
                  seriesIds.add(seriesId);
                }
              }
            }
          }
          const branchChunkSize = SQLITE_PARAMETER_CHUNK_SIZE - 1;
          const branches: Array<{ statement: string; values: unknown[] }> = [];
          for (const chunk of chunkValues(seriesIds, branchChunkSize)) {
            branches.push({
              statement: `SELECT ${selectColumns} FROM books WHERE server_id=? AND series_id IN (${placeholders(chunk.length)})`,
              values: [serverId, ...chunk],
            });
          }
          for (const chunk of chunkValues(fileIds, branchChunkSize)) {
            branches.push({
              statement: `SELECT ${selectColumns} FROM books WHERE server_id=? AND file_id IN (${placeholders(chunk.length)})`,
              values: [serverId, ...chunk],
            });
          }
          for (const chunk of chunkValues(lookupBookIds, branchChunkSize)) {
            branches.push({
              statement: `SELECT ${selectColumns} FROM books WHERE server_id=? AND id IN (${placeholders(chunk.length)})`,
              values: [serverId, ...chunk],
            });
          }
          const unionQueries: Array<{ statement: string; values: unknown[] }> = [];
          let currentStatements: string[] = [];
          let currentValues: unknown[] = [];
          for (const branch of branches) {
            if (
              currentStatements.length > 0 &&
              currentValues.length + branch.values.length > SQLITE_PARAMETER_CHUNK_SIZE
            ) {
              unionQueries.push({
                statement: currentStatements.join('\nUNION\n'),
                values: currentValues,
              });
              currentStatements = [];
              currentValues = [];
            }
            currentStatements.push(branch.statement);
            currentValues.push(...branch.values);
          }
          if (currentStatements.length > 0) {
            unionQueries.push({
              statement: currentStatements.join('\nUNION\n'),
              values: currentValues,
            });
          }
          const bookQueryPromises = unionQueries.map(({ statement, values }) =>
            queryDb.query(statement, values),
          );
          const [bookQueryResults, stagedResult, stagedTableResult] = await Promise.all([
            Promise.all(bookQueryPromises),
            queryStagedPrefs(),
            queryStagedTableNotes(),
          ]);
          existingRows = bookQueryResults.flatMap((result) => result.values ?? []);
          stagedPrefRowsResult = stagedResult;
          stagedTableRowsResult = stagedTableResult;
        }
        for (const row of (stagedTableRowsResult.values ?? []) as Record<string, unknown>[]) {
          const normalized = parseStagedReadingNoteRecord({
            stagedId: row.staged_id,
            serverId: row.server_id,
            sourceBookId: row.source_book_id,
            title: row.title,
            author: row.author,
            series: row.series,
            chapterKey: row.chapter_key,
            fileName: row.file_name,
            libraryId: row.library_id,
            seriesId: row.series_id,
            chapterId: row.chapter_id,
            fileId: row.file_id,
            bookmarksJson: row.bookmarks_json,
            annotationsJson: row.annotations_json,
            readingStateJson: row.reading_state_json,
            updatedAt: row.updated_at,
          });
          if (normalized) {
            stagedTableNotesById.set(normalized.stagedId, normalized);
          }
        }
        for (const row of existingRows) {
          const snapshot: ExistingBookSnapshot = {
            id: String(row.id),
            libraryId: Number(row.library_id ?? 0),
            seriesId: Number(row.series_id ?? 0),
            volumeId: Number(row.volume_id ?? 0),
            chapterId: Number(row.chapter_id ?? 0),
            fileId: parseNullableInteger(row.file_id),
            multiFileChapter: Number(row.multi_file_chapter ?? 0) !== 0,
            syncProgress: Number(row.sync_progress ?? 1) !== 0,
            title: row.title == null ? '' : String(row.title),
            author: row.author ? String(row.author) : null,
            series: row.series ? String(row.series) : null,
            pages: Number(row.pages ?? 0),
            pagesRead: Number(row.pages_read ?? 0),
            createdAt: String(row.created_at ?? ''),
            lastReadAt: row.last_read_at
              ? normalizeKavitaUtcTimestamp(String(row.last_read_at))
              : null,
            downloadPath: row.download_path ? String(row.download_path) : null,
            downloadStatus: String(row.download_status ?? 'none'),
            fileSize: parseNullableInteger(row.file_size),
            remoteFileSize: parseNullableInteger(row.remote_file_size),
            downloadedBytes: parseNullableInteger(row.downloaded_bytes),
            downloadedPages: parseNullableInteger(row.downloaded_pages),
            chapterKey: row.chapter_key ? String(row.chapter_key) : null,
            remoteAvailable: Number(row.remote_available ?? 1) !== 0,
            ...(row.has_cover_image == null
              ? {}
              : { hasCoverImage: Number(row.has_cover_image) !== 0 }),
          };
          existingById.set(snapshot.id, snapshot);
        }
        const confirmedStagedBookIds = new Set<string>();
        for (const row of stagedPrefRowsResult.values ?? []) {
          const key = String(row.key);
          const matched = matchAnyReaderBookPreferenceKey(key);
          if (matched && !existingById.has(matched.bookId)) {
            confirmedStagedBookIds.add(matched.bookId);
            stagedPreferences.set(key, String(row.value));
          }
        }
        if (!resetting && reconcileGeneration === databaseResetGeneration) {
          const pendingCandidates: Array<{
            key: string;
            prefix: AnyReaderBookPreferencePrefix;
            bookId: string;
            value: string;
          }> = [];
          const uncheckedBookIds = new Set<string>();
          for (const [key, pending] of pendingNativePreferences) {
            if (!stagedPrefixes.some((prefix) => key.startsWith(prefix))) continue;
            const matched = matchAnyReaderBookPreferenceKey(key);
            if (!matched || existingById.has(matched.bookId)) continue;
            pendingCandidates.push({
              key,
              prefix: matched.prefix,
              bookId: matched.bookId,
              value: pending.value,
            });
            if (preserveMissing && !confirmedStagedBookIds.has(matched.bookId)) {
              uncheckedBookIds.add(matched.bookId);
            }
          }
          const existingUnscopedIds = new Set<string>();
          for (const chunk of chunkValues(uncheckedBookIds)) {
            try {
              const found = await queryDb.query(
                `SELECT id FROM books WHERE id IN (${placeholders(chunk.length)})`,
                chunk,
              );
              for (const row of found.values ?? []) {
                if (row.id != null) existingUnscopedIds.add(String(row.id));
              }
            } catch (error) {
              if (!isMissingTableError(error, 'books')) throw error;
            }
          }
          for (const candidate of pendingCandidates) {
            if (existingUnscopedIds.has(candidate.bookId)) continue;
            const existingStaged = stagedPreferences.get(candidate.key);
            stagedPreferences.set(
              candidate.key,
              existingStaged !== undefined
                ? (mergeAnyReaderPreferenceValue(
                    candidate.prefix,
                    existingStaged,
                    candidate.value,
                  ) ?? candidate.value)
                : candidate.value,
            );
          }
        }
      }

      const existingSnapshots = [...existingById.values()];
      const baseExisting = preSweepBookIds
        ? existingSnapshots.filter((row) => preSweepBookIds.has(row.id))
        : existingSnapshots;
      const lineageExisting =
        preserveMissing && hasReconciledSeries
          ? baseExisting.filter(
              (row) =>
                reconciledSeriesIds!.has(row.seriesId) ||
                Boolean(missingSeriesIds?.has(row.seriesId)) ||
                (remoteSeriesIds !== undefined && !remoteSeriesIds.has(row.seriesId)),
            )
          : baseExisting;
      const reconciledIncoming =
        preserveMissing && hasReconciledSeries
          ? books.filter((book) => reconciledSeriesIds!.has(book.seriesId))
          : books;
      const plan =
        reconcileCompleteSeries || hasFileIds
          ? planBookFileReconciliation(serverId, lineageExisting, reconciledIncoming, {
              verifyWorkIdentity: reconcileCompleteSeries,
            })
          : null;
      if (
        (plan && plan.rekeys.length > 0) ||
        !preserveMissing ||
        sweptSeriesIds.size > 0 ||
        stagedTableNotesById.size > 0 ||
        stagedPreferences.size > 0 ||
        (missingSeriesIds !== undefined && missingSeriesIds.size > 0)
      ) {
        schema = await queryIdentityMigrationSchema(queryDb);
      }
      if (plan) {
        matchedOldIdByIncomingId = plan.matchedOldIdByIncomingId;
        evictedIds = plan.evictedIds;
        for (const { oldId, newId } of plan.rekeys) {
          if (oldId !== newId) remapped.set(oldId, newId);
        }
      }

      if (reconcileCompleteSeries || books.length > 0 || hasFileIds) {
        const incomingIds = new Set(books.map((book) => book.id));
        const reconciledIncomingIds = new Set(reconciledIncoming.map((book) => book.id));
        const preMatchedOldIds = plan
          ? new Set<string>([...plan.claimedExistingIds, ...plan.evictedIds])
          : new Set<string>();
        const preMatchedNewIds = plan
          ? new Set<string>([...plan.matchedOldIdByIncomingId.keys(), ...plan.evictedIds])
          : new Set<string>();
        const unchangedActiveBooks =
          !preserveMissing && retainedSeriesIds
            ? lineageExisting.filter(
                (row) =>
                  row.remoteAvailable &&
                  retainedSeriesIds.has(row.seriesId) &&
                  !incomingIds.has(row.id) &&
                  !preMatchedOldIds.has(row.id),
              )
            : [];
        const lineageResult =
          !reconcileCompleteSeries || reconciledIncoming.length === 0
            ? { remapped: new Map<string, string>(), sameIdMatchedIds: new Set<string>() }
            : matchBookLineage(
                lineageExisting,
                [...unchangedActiveBooks, ...reconciledIncoming],
                preMatchedOldIds,
                preMatchedNewIds,
              );
        lineageRemapped = lineageResult.remapped;
        for (const [oldId, newId] of lineageRemapped) {
          remapped.set(oldId, newId);
        }

        const evictedSet = new Set(evictedIds);
        const displacedCandidates = !reconcileCompleteSeries
          ? []
          : lineageExisting.filter(
              (row) =>
                reconciledIncomingIds.has(row.id) &&
                !(plan?.claimedExistingIds.has(row.id) ?? false) &&
                !evictedSet.has(row.id) &&
                !lineageResult.sameIdMatchedIds.has(row.id) &&
                !remapped.has(row.id),
            );

        const alreadyClaimedIncomingForStaged = new Set<string>(remapped.values());
        if (stagedTableNotesById.size > 0 && books.length > 0) {
          stagedReadingNotesModule = await loadStagedReadingNotesModule();
          stagedTablePlan = reconcileStagedCandidates(
            stagedReadingNotesModule.buildStagedReadingNoteCandidates(
              [...stagedTableNotesById.values()],
              {
                hasNonEmptyReaderPreferenceValue,
                parseBookIdCoordinates,
                extractNormalizedWorkIsbn,
              },
            ),
            books,
            unchangedActiveBooks,
            alreadyClaimedIncomingForStaged,
            preserveMissing,
            { passClaimedStagedIdsToLineage: false },
          );
        }
        if (stagedPreferences.size > 0 && books.length > 0) {
          stagedPlan = planStagedNoteReconciliation(
            serverId,
            stagedPreferences,
            new Set(existingById.keys()),
            books,
            unchangedActiveBooks,
            new Set<string>([...alreadyClaimedIncomingForStaged, ...stagedTablePlan.values()]),
            preserveMissing,
          );
        }

        const prefKeysToLoadSet = new Set<string>();
        for (const [oldId, newId] of remapped) {
          for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
            prefKeysToLoadSet.add(`${prefix}${oldId}`);
            prefKeysToLoadSet.add(`${prefix}${newId}`);
          }
        }
        for (const targetId of stagedTablePlan.values()) {
          for (const prefix of STAGED_NOTE_PREFERENCE_PREFIXES) {
            prefKeysToLoadSet.add(`${prefix}${targetId}`);
          }
        }
        for (const [stagedId, targetId] of stagedPlan.matchedTargetByStagedId) {
          if (stagedId !== targetId) {
            for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
              prefKeysToLoadSet.add(`${prefix}${targetId}`);
            }
          }
        }
        for (const candidate of displacedCandidates) {
          for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
            prefKeysToLoadSet.add(`${prefix}${candidate.id}`);
          }
        }
        const prefKeysToLoad = [...prefKeysToLoadSet];

        const hasInPlacePageChange = books.some((book) => {
          const prior = existingById.get(plan?.matchedOldIdByIncomingId.get(book.id) ?? book.id);
          return prior && prior.pages > 0 && book.pages > 0 && prior.pages !== book.pages;
        });
        const hasSyncProgressDisable = books.some((book) => {
          if (book.syncProgress !== false) return false;
          const prior = existingById.get(plan?.matchedOldIdByIncomingId.get(book.id) ?? book.id);
          return Boolean(prior);
        });
        if (
          remapped.size > 0 ||
          stagedTablePlan.size > 0 ||
          stagedPlan.matchedTargetByStagedId.size > 0 ||
          displacedCandidates.length > 0 ||
          hasInPlacePageChange ||
          hasSyncProgressDisable
        ) {
          const stateBookIds = new Set<string>();
          for (const oldId of remapped.keys()) {
            if (existingById.has(oldId)) {
              stateBookIds.add(oldId);
            }
          }
          for (const targetId of stagedTablePlan.values()) {
            if (existingById.has(targetId)) {
              stateBookIds.add(targetId);
            }
          }
          for (const targetId of stagedPlan.matchedTargetByStagedId.values()) {
            if (existingById.has(targetId)) {
              stateBookIds.add(targetId);
            }
          }
          for (const candidate of displacedCandidates) {
            if (existingById.has(candidate.id)) {
              stateBookIds.add(candidate.id);
            }
          }
          for (const book of books) {
            const matchedOldId = matchedOldIdByIncomingId?.get(book.id) ?? book.id;
            if (existingById.has(matchedOldId)) {
              stateBookIds.add(matchedOldId);
            }
          }
          const stateBookIdChunks = stateBookIds.size > 0 ? chunkValues(stateBookIds) : [];
          const readingChunks = stateBookIdChunks.map((chunk) =>
            queryDb.query(
              `SELECT *
              FROM reading_state WHERE book_id IN (${placeholders(chunk.length)})`,
              chunk,
            ),
          );
          const queueChunks = stateBookIdChunks.map((chunk) =>
            queryDb.query(
              `SELECT book_id, payload_json
              FROM sync_queue WHERE book_id IN (${placeholders(chunk.length)})`,
              chunk,
            ),
          );
          const prefChunks: Promise<DBSQLiteValues>[] = [];
          for (let offset = 0; offset < prefKeysToLoad.length; offset += 450) {
            const chunk = prefKeysToLoad.slice(offset, offset + 450);
            prefChunks.push(
              queryDb.query(
                `SELECT key, value FROM preferences WHERE key IN (${chunk.map(() => '?').join(', ')})`,
                chunk,
              ),
            );
          }
          const studyQueries: Promise<DBSQLiteValues>[] = [];
          if (displacedCandidates.length > 0) {
            if (schema.studyTables.has('annotations')) {
              studyQueries.push(
                queryDb.query(
                  `SELECT DISTINCT book_id FROM annotations
                   WHERE book_id IN (SELECT id FROM books WHERE server_id=?)
                     AND sync_state != 'pending_delete'`,
                  [serverId],
                ),
              );
            }
            if (schema.studyTables.has('bookmarks')) {
              studyQueries.push(
                queryDb.query(
                  `SELECT DISTINCT book_id FROM bookmarks
                   WHERE book_id IN (SELECT id FROM books WHERE server_id=?)
                     AND sync_state != 'pending_delete'`,
                  [serverId],
                ),
              );
            }
            if (schema.studyTables.has('reading_history')) {
              studyQueries.push(
                queryDb.query(
                  `SELECT DISTINCT book_id FROM reading_history
                   WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
                  [serverId],
                ),
              );
            }
          }
          const queryResults = await Promise.all([
            ...readingChunks,
            ...queueChunks,
            ...prefChunks,
            ...studyQueries,
          ]);
          const readingResults = queryResults.slice(0, readingChunks.length);
          const queueResults = queryResults.slice(
            readingChunks.length,
            readingChunks.length + queueChunks.length,
          );
          const prefResults = queryResults.slice(
            readingChunks.length + queueChunks.length,
            readingChunks.length + queueChunks.length + prefChunks.length,
          );
          const studyResults = queryResults.slice(
            readingChunks.length + queueChunks.length + prefChunks.length,
          );
          for (const readingRows of readingResults) {
            for (const row of readingRows.values ?? []) {
              readingByBookId.set(String(row.book_id), {
                cfi: typeof row.cfi === 'string' ? row.cfi : '',
                xpath:
                  typeof row.kavita_xpath === 'string' && row.kavita_xpath
                    ? row.kavita_xpath
                    : null,
                localUpdatedAt: String(row.local_updated_at),
                localSyncedAt: row.local_synced_at
                  ? normalizeKavitaUtcTimestamp(String(row.local_synced_at))
                  : null,
                pendingSync: Number(row.pending_sync) === 1,
                percentage: row.percentage == null ? null : Number(row.percentage),
                serverPageNum: parseNullableInteger(row.server_page_num),
                syncRevision: Number(row.sync_revision ?? 0),
              });
            }
          }
          for (const queueRows of queueResults) {
            for (const row of queueRows.values ?? []) {
              syncPayloadByBookId.set(String(row.book_id), String(row.payload_json));
            }
          }
          for (const prefRows of prefResults) {
            for (const row of prefRows.values ?? []) {
              readerPreferences.set(String(row.key), String(row.value));
            }
          }
          for (const studyRows of studyResults) {
            for (const row of studyRows.values ?? []) {
              studyBookIds.add(String(row.book_id));
            }
          }
        }
        if (!resetting && reconcileGeneration === databaseResetGeneration) {
          for (const key of prefKeysToLoad) {
            const pending = pendingNativePreferences.get(key);
            if (pending === undefined) continue;
            const parsed = matchAnyReaderBookPreferenceKey(key);
            const existing = readerPreferences.get(key);
            readerPreferences.set(
              key,
              parsed && existing !== undefined
                ? (mergeAnyReaderPreferenceValue(parsed.prefix, existing, pending.value) ??
                    pending.value)
                : pending.value,
            );
          }
        }

        if (displacedCandidates.length > 0) {
          const occupiedIds = new Set<string>([...existingById.keys(), ...incomingIds]);
          for (const candidate of displacedCandidates) {
            const hasDownload =
              Boolean(candidate.downloadPath) || candidate.downloadStatus === 'available';
            const hasPrefs = READER_PREFERENCE_PREFIXES.some((prefix) =>
              hasNonEmptyReaderPreferenceValue(readerPreferences.get(`${prefix}${candidate.id}`)),
            );
            const hasLocalData =
              hasDownload ||
              readingByBookId.has(candidate.id) ||
              syncPayloadByBookId.has(candidate.id) ||
              hasPrefs ||
              studyBookIds.has(candidate.id);
            if (hasLocalData) {
              const retainedId = allocateRetainedOfflineBookId(candidate.id, occupiedIds);
              displacedRetainedMoves.set(candidate.id, retainedId);
            } else {
              displacedEvictedIds.push(candidate.id);
            }
          }
        }
      }
    } else if (hasFileIds) {
      sqlFallbackIdentityTasks = sqlOnlyIdentityTasks(serverId, books);
    }
    if (
      retiredConnections.has(db) ||
      (targetEpoch !== undefined &&
        (resetting ||
          databaseResetGeneration !== targetEpoch ||
          connection !== db ||
          connectionGeneration !== targetEpoch))
    ) {
      return new Map();
    }

    const lineageRemappedFromNewId = new Map<string, string>();
    for (const [oldId, newId] of lineageRemapped) lineageRemappedFromNewId.set(newId, oldId);
    const remappedFromNewId = new Map<string, string>();
    for (const [oldId, newId] of remapped) remappedFromNewId.set(newId, oldId);
    const incomingById = new Map<string, BookRecord>();
    for (const book of books) incomingById.set(book.id, book);
    const began = normalizedSnapshotStartedAt ? Date.parse(normalizedSnapshotStartedAt) : Infinity;

    const disabledSyncJournalIds = new Set<string>();
    const tasks: capTask[] = [];
    if (!preserveMissing) {
      if (useDeltaRetention) {
        tasks.push({
          statement:
            'UPDATE books SET remote_available=-1 WHERE server_id=? AND remote_available=1',
          values: [serverId],
        });
        for (const chunk of chunkValues(retainedSeriesIds ?? [])) {
          tasks.push({
            statement: `UPDATE books SET remote_available=1
              WHERE server_id=? AND remote_available=-1 AND series_id IN (${placeholders(chunk.length)})`,
            values: [serverId, ...chunk],
          });
        }
        for (const chunk of chunkValues(retainedBookIds ?? [])) {
          tasks.push({
            statement: `UPDATE books SET remote_available=1
              WHERE server_id=? AND remote_available=-1 AND id IN (${placeholders(chunk.length)})`,
            values: [serverId, ...chunk],
          });
        }
      } else {
        tasks.push({
          statement: 'UPDATE books SET remote_available=0 WHERE server_id=? AND remote_available=1',
          values: [serverId],
        });
      }
      if (keptFingerprintSeriesIds !== undefined) {
        tasks.push({
          statement: "UPDATE series_fingerprints SET updated_at='' WHERE server_id=?",
          values: [serverId],
        });
        for (const chunk of chunkValues(keptFingerprintSeriesIds)) {
          tasks.push({
            statement: `UPDATE series_fingerprints SET updated_at=?
              WHERE server_id=? AND series_id IN (${placeholders(chunk.length)})`,
            values: [keepStamp, serverId, ...chunk],
          });
        }
      }
    } else if (sweptSeriesIds.size > 0) {
      for (const chunk of chunkValues(sweptSeriesIds)) {
        tasks.push({
          statement: `UPDATE books SET remote_available=0
            WHERE server_id=? AND remote_available=1 AND series_id IN (${placeholders(chunk.length)})`,
          values: [serverId, ...chunk],
        });
      }
    }
    if (sqlFallbackIdentityTasks.length > 0) {
      tasks.push(...sqlFallbackIdentityTasks);
    }

    // Two-phase cycle-safe identity rotation across rekeys, lineage remaps, and displaced-retained rows.
    const allIdentityMoves: Array<{
      sourceId: string;
      targetId: string;
      displacedRetained: boolean;
    }> = [
      ...[...remapped.entries()].map(([sourceId, targetId]) => ({
        sourceId,
        targetId,
        displacedRetained: false,
      })),
      ...[...displacedRetainedMoves.entries()].map(([sourceId, targetId]) => ({
        sourceId,
        targetId,
        displacedRetained: true,
      })),
    ];

    allIdentityMoves.forEach(({ sourceId }, index) => {
      tasks.push(...moveBookIdentityTasks(sourceId, `${REKEY_TEMP_PREFIX}${index}`, false, schema));
    });

    for (const evictedId of [...evictedIds, ...displacedEvictedIds]) {
      for (const studyTable of OPTIONAL_STUDY_TABLES) {
        if (schema.studyTables.has(studyTable)) {
          tasks.push({
            statement: `DELETE FROM ${studyTable} WHERE book_id = ?`,
            values: [evictedId],
          });
        }
      }
      tasks.push(...evictBookIdentityTasks(serverId, evictedId));
    }

    if (preSweepBookIds !== undefined) {
      const vacatedIds = new Set<string>([
        ...allIdentityMoves.map((move) => move.sourceId),
        ...evictedIds,
        ...displacedEvictedIds,
      ]);
      for (const targetId of remapped.values()) {
        if (
          !preSweepBookIds.has(targetId) &&
          existingById.has(targetId) &&
          !vacatedIds.has(targetId)
        ) {
          tasks.push({
            statement: 'DELETE FROM books WHERE id = ? AND server_id = ?',
            values: [targetId, serverId],
          });
          vacatedIds.add(targetId);
        }
      }
    }

    allIdentityMoves.forEach(({ sourceId, targetId, displacedRetained }, index) => {
      tasks.push(...moveBookIdentityTasks(`${REKEY_TEMP_PREFIX}${index}`, targetId, true, schema));
      if (displacedRetained) {
        tasks.push({
          statement: 'UPDATE books SET remote_available=0 WHERE id=?',
          values: [targetId],
        });
        return;
      }
      const newBook = incomingById.get(targetId);
      const oldRow = existingById.get(sourceId);
      const oldReading = readingByBookId.get(sourceId);
      const remappedChapterChanged = Boolean(
        oldRow &&
        newBook &&
        (lineageRemapped.has(sourceId) ||
          oldRow.chapterId !== newBook.chapterId ||
          oldRow.seriesId !== newBook.seriesId),
      );
      const isUnreadChapterRemap = Boolean(
        remappedChapterChanged &&
        newBook &&
        newBook.pagesRead === 0 &&
        !normalizeKavitaUtcTimestamp(newBook.lastReadAt) &&
        newBook.remoteProgressKnown !== false,
      );
      if (oldRow && newBook && oldRow.seriesId !== newBook.seriesId) {
        tasks.push({
          statement: 'UPDATE books SET has_cover_image=NULL WHERE id=?',
          values: [targetId],
        });
      }
      if (oldReading && isUnreadChapterRemap) {
        tasks.push({
          statement: schema.hasReadingStateServerBaseline
            ? 'UPDATE reading_state SET server_page_num=NULL, server_xpath=NULL, server_updated_at=NULL WHERE book_id=?'
            : 'UPDATE reading_state SET server_updated_at=NULL WHERE book_id=?',
          values: [targetId],
        });
      }
      if (newBook?.syncProgress === false) {
        tasks.push({
          statement: 'UPDATE reading_state SET pending_sync=0 WHERE book_id=?',
          values: [targetId],
        });
        tasks.push({
          statement: 'DELETE FROM sync_queue WHERE book_id=?',
          values: [targetId],
        });
        disabledSyncJournalIds.add(targetId);
      } else if (newBook && oldRow && syncPayloadByBookId.has(sourceId)) {
        const oldPayloadJson = syncPayloadByBookId.get(sourceId)!;
        const percentage = oldReading?.percentage ?? null;
        const oldHasDownload =
          Boolean(oldRow.downloadPath) || oldRow.downloadStatus === 'available';
        const downloadedPages = oldHasDownload
          ? (oldRow.downloadedPages ?? (oldRow.pages > 0 ? oldRow.pages : null))
          : null;
        const rewrittenPayload = updatePendingProgressRouting(
          oldPayloadJson,
          {
            libraryId: newBook.libraryId,
            seriesId: newBook.seriesId,
            volumeId: newBook.volumeId,
            chapterId: newBook.chapterId,
            pages: newBook.pages,
            pagesRead: scalePreservedPagesRead(
              oldRow.pages,
              oldRow.pagesRead,
              newBook.pages,
              percentage,
            ),
            downloadedPages,
            downloadPath: oldRow.downloadPath,
            downloadStatus: oldRow.downloadStatus,
            percentage,
          },
          { sourcePages: oldRow.pages, persistBaseline: true },
        );
        const clearErrorKeys = schema.hasSyncQueueErrorKeys
          ? ', last_error_key=NULL, last_error_params=NULL'
          : '';
        tasks.push({
          statement: `UPDATE sync_queue
            SET payload_json=?, attempt_count=0, last_attempt_at=NULL, last_error=NULL${clearErrorKeys}
            WHERE book_id=?`,
          values: [rewrittenPayload, targetId],
        });
      } else if (
        newBook &&
        oldRow &&
        oldRow.syncProgress !== false &&
        isUnreadChapterRemap &&
        oldReading &&
        hasPreservedRemapReadingProgress(oldReading, oldRow.pagesRead)
      ) {
        const oldHasDownload =
          Boolean(oldRow.downloadPath) || oldRow.downloadStatus === 'available';
        const downloadedPages = oldHasDownload
          ? (oldRow.downloadedPages ?? (oldRow.pages > 0 ? oldRow.pages : null))
          : null;
        const nextPagesRead = scalePreservedPagesRead(
          oldRow.pages,
          oldRow.pagesRead,
          newBook.pages,
          oldReading.percentage,
        );
        const sourcePayloadJson = synthesizeUnreadRemapPayloadJson(
          oldRow,
          oldReading,
          downloadedPages,
        );
        const rewrittenPayload = updatePendingProgressRouting(
          sourcePayloadJson,
          {
            libraryId: newBook.libraryId,
            seriesId: newBook.seriesId,
            volumeId: newBook.volumeId,
            chapterId: newBook.chapterId,
            pages: newBook.pages,
            pagesRead: nextPagesRead,
            downloadedPages,
            downloadPath: oldRow.downloadPath,
            downloadStatus: oldRow.downloadStatus,
            percentage: oldReading.percentage,
          },
          { sourcePages: oldRow.pages, persistBaseline: true },
        );
        const nextRevision = oldReading.syncRevision + 1;
        tasks.push({
          statement: schema.hasReadingStateSyncRevision
            ? 'UPDATE reading_state SET pending_sync=1, sync_revision=? WHERE book_id=?'
            : 'UPDATE reading_state SET pending_sync=1 WHERE book_id=?',
          values: schema.hasReadingStateSyncRevision ? [nextRevision, targetId] : [targetId],
        });
        const clearErrorKeys = schema.hasSyncQueueErrorKeys
          ? ', last_error_key=NULL, last_error_params=NULL'
          : '';
        tasks.push({
          statement: schema.hasSyncQueueRevision
            ? `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at, revision)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(book_id) DO UPDATE SET payload_json=excluded.payload_json,
                  attempt_count=0, last_attempt_at=NULL, last_error=NULL${clearErrorKeys},
                  updated_at=excluded.updated_at, revision=excluded.revision`
            : `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(book_id) DO UPDATE SET payload_json=excluded.payload_json,
                  attempt_count=0, last_attempt_at=NULL, last_error=NULL${clearErrorKeys},
                  updated_at=excluded.updated_at`,
          values: schema.hasSyncQueueRevision
            ? [targetId, rewrittenPayload, keepStamp, oldReading.localUpdatedAt, nextRevision]
            : [targetId, rewrittenPayload, keepStamp, oldReading.localUpdatedAt],
        });
      }
      const isDisplacedTarget =
        existingById.has(targetId) &&
        (preSweepBookIds === undefined || preSweepBookIds.has(targetId));
      if (!isDisplacedTarget) {
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${sourceId}`;
          const newKey = `${prefix}${targetId}`;
          if (!readerPreferences.has(oldKey) || !readerPreferences.has(newKey)) continue;
          const mergedPref = mergeAnyReaderPreferenceValue(
            prefix,
            readerPreferences.get(oldKey),
            readerPreferences.get(newKey),
          );
          if (mergedPref !== undefined) {
            readerPreferences.set(newKey, mergedPref);
            tasks.push({
              statement: `INSERT INTO preferences (key, value, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
              values: [newKey, mergedPref, refreshedAt],
            });
          }
        }
      }
    });

    for (const book of books) {
      const normalizedBookLastReadAt = normalizeKavitaUtcTimestamp(book.lastReadAt);
      const oldId = remappedFromNewId.get(book.id);
      const oldRow = oldId ? existingById.get(oldId) : undefined;
      if (!oldRow || !oldId) {
        tasks.push(
          replaceBookTask(
            serverId,
            { ...book, lastReadAt: normalizedBookLastReadAt, remoteAvailable: true },
            keepStamp,
            normalizedSnapshotStartedAt,
          ),
        );
        const matchedOldId = matchedOldIdByIncomingId?.get(book.id) ?? book.id;
        const matchedOldRow =
          displacedRetainedMoves.has(matchedOldId) || displacedEvictedIds.includes(matchedOldId)
            ? undefined
            : existingById.get(matchedOldId);
        const matchedPayloadJson = syncPayloadByBookId.get(matchedOldId);
        const matchedReading = readingByBookId.get(matchedOldId);
        if (
          book.syncProgress === false &&
          (typeof db.query !== 'function' ||
            (matchedOldRow !== undefined &&
              (matchedPayloadJson !== undefined ||
                matchedReading?.pendingSync === true ||
                matchedOldRow.syncProgress !== false)))
        ) {
          tasks.push({
            statement: 'UPDATE reading_state SET pending_sync=0 WHERE book_id=?',
            values: [book.id],
          });
          tasks.push({
            statement: 'DELETE FROM sync_queue WHERE book_id=?',
            values: [book.id],
          });
          disabledSyncJournalIds.add(book.id);
          disabledSyncJournalIds.add(matchedOldId);
        } else if (
          matchedOldRow &&
          matchedPayloadJson !== undefined &&
          book.syncProgress !== false
        ) {
          const isLegacyMultiFileSplit =
            matchedOldRow.fileId == null && Boolean(book.multiFileChapter);
          const matchedHasDownload =
            Boolean(matchedOldRow.downloadPath) || matchedOldRow.downloadStatus === 'available';
          const matchedDownloadedPages = matchedHasDownload
            ? (matchedOldRow.downloadedPages ??
              (matchedOldRow.pages > 0 ? matchedOldRow.pages : null))
            : null;
          const scaledPagesRead = isLegacyMultiFileSplit
            ? matchedOldRow.pagesRead
            : scalePreservedPagesRead(
                matchedOldRow.pages,
                matchedOldRow.pagesRead,
                book.pages,
                matchedReading?.percentage ?? null,
              );
          const rewrittenPayload = updatePendingProgressRouting(
            matchedPayloadJson,
            {
              libraryId: book.libraryId,
              seriesId: book.seriesId,
              volumeId: book.volumeId,
              chapterId: book.chapterId,
              pages: book.pages,
              pagesRead: scaledPagesRead,
              downloadedPages: isLegacyMultiFileSplit ? null : matchedDownloadedPages,
              downloadPath: book.downloadPath ?? matchedOldRow.downloadPath,
              downloadStatus: matchedHasDownload ? 'available' : book.downloadStatus,
              percentage: matchedReading?.percentage ?? null,
            },
            {
              sourcePages: isLegacyMultiFileSplit ? book.pages : matchedOldRow.pages,
              persistBaseline: !isLegacyMultiFileSplit,
            },
          );
          if (rewrittenPayload !== matchedPayloadJson) {
            tasks.push({
              statement: 'UPDATE sync_queue SET payload_json=? WHERE book_id=?',
              values: [rewrittenPayload, book.id],
            });
          }
        }
        continue;
      }
      const oldReading = readingByBookId.get(oldId);
      const pending = syncPayloadByBookId.has(oldId) || oldReading?.pendingSync === true;
      const localUpdatedAt = normalizeKavitaUtcTimestamp(oldReading?.localUpdatedAt);
      const localSyncedAt = oldReading?.localSyncedAt ?? null;
      const changedDuringRefresh =
        Boolean(oldReading) &&
        ((localUpdatedAt !== null && Date.parse(localUpdatedAt) >= began) ||
          (localSyncedAt !== null && Date.parse(localSyncedAt) >= began));
      const localOnlyProgress = book.syncProgress === false || oldRow.syncProgress === false;
      const remappedChapterChanged =
        lineageRemappedFromNewId.has(book.id) ||
        (remappedFromNewId.has(book.id) &&
          (oldRow.chapterId !== book.chapterId || oldRow.seriesId !== book.seriesId));
      const remappedWithLocalProgress =
        remappedChapterChanged &&
        book.pagesRead === 0 &&
        !normalizedBookLastReadAt &&
        (oldRow.pagesRead > 0 || Boolean(oldReading));
      const preserveProgress =
        localOnlyProgress ||
        pending ||
        changedDuringRefresh ||
        book.remoteProgressKnown === false ||
        remappedWithLocalProgress;
      const preserveReadDate = preserveProgress || book.remoteReadDateKnown === false;
      const oldHasDownload = Boolean(oldRow.downloadPath) || oldRow.downloadStatus === 'available';
      const downloadedBytes = oldHasDownload ? (oldRow.downloadedBytes ?? oldRow.fileSize) : null;
      const downloadedPages = oldHasDownload
        ? (oldRow.downloadedPages ?? (oldRow.pages > 0 ? oldRow.pages : null))
        : null;
      const remoteFileSize = book.remoteFileSize ?? book.fileSize ?? oldRow.remoteFileSize ?? null;
      const scaledOldPagesRead = scalePreservedPagesRead(
        oldRow.pages,
        oldRow.pagesRead,
        book.pages,
        oldReading?.percentage ?? null,
      );
      const nextPagesRead = preserveProgress ? scaledOldPagesRead : book.pagesRead;
      const preservedCoverPresence =
        typeof book.hasCoverImage === 'boolean'
          ? book.hasCoverImage
          : oldRow.seriesId === book.seriesId
            ? oldRow.hasCoverImage
            : undefined;
      const remappedBook: BookRecord = {
        ...book,
        fileId: book.fileId ?? oldRow.fileId ?? null,
        remoteAvailable: true,
        remoteProgressKnown: true,
        remoteReadDateKnown: true,
        downloadPath: book.downloadPath ?? oldRow.downloadPath,
        downloadStatus: oldHasDownload ? 'available' : book.downloadStatus,
        fileSize: oldHasDownload ? (downloadedBytes ?? oldRow.fileSize) : remoteFileSize,
        remoteFileSize,
        downloadedBytes,
        downloadedPages,
        chapterKey: book.chapterKey ?? oldRow.chapterKey ?? null,
        pagesRead: nextPagesRead,
        lastReadAt: preserveReadDate ? oldRow.lastReadAt : normalizedBookLastReadAt,
      };
      if (typeof preservedCoverPresence === 'boolean') {
        remappedBook.hasCoverImage = preservedCoverPresence;
      } else {
        delete remappedBook.hasCoverImage;
      }
      tasks.push(replaceBookTask(serverId, remappedBook, keepStamp, normalizedSnapshotStartedAt));
    }

    const stagedRemaps = new Map<string, string>();
    for (const [stagedId, displacedId] of stagedPlan.displacedStagedMoves) {
      tasks.push({
        statement: 'DELETE FROM preferences WHERE key IN (?, ?, ?, ?, ?)',
        values: readerPreferenceKeys(stagedId),
      });
      for (const prefix of STAGED_NOTE_PREFERENCE_PREFIXES) {
        const oldVal = stagedPreferences.get(`${prefix}${stagedId}`);
        if (oldVal !== undefined) {
          tasks.push({
            statement: `INSERT INTO preferences (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            values: [`${prefix}${displacedId}`, oldVal, refreshedAt],
          });
        }
      }
    }

    const studyPromotionTargetIds = new Set<string>();
    const finalTargetPreferences = new Map<string, string>();
    for (const { sourceId, targetId, displacedRetained } of allIdentityMoves) {
      if (displacedRetained) continue;
      const isDisplacedTarget =
        existingById.has(targetId) &&
        (preSweepBookIds === undefined || preSweepBookIds.has(targetId));
      if (isDisplacedTarget) continue;
      let hadTargetStagedStudy = false;
      for (const prefix of ['readerAnnotations:', 'readerBookmarks:', 'readerHistory:'] as const) {
        const targetKey = `${prefix}${targetId}`;
        if (stagedPreferences.has(targetKey) || readerPreferences.has(targetKey)) {
          const effectiveVal =
            readerPreferences.get(targetKey) ?? readerPreferences.get(`${prefix}${sourceId}`);
          if (effectiveVal !== undefined) {
            finalTargetPreferences.set(targetKey, effectiveVal);
            hadTargetStagedStudy = true;
          }
        }
      }
      if (hadTargetStagedStudy) {
        studyPromotionTargetIds.add(targetId);
      }
    }

    for (const [stagedId, targetId] of stagedTablePlan) {
      const stagedRow = stagedTableNotesById.get(stagedId);
      if (!stagedRow) continue;
      const targetBook = incomingById.get(targetId);
      const hasBookmarks = hasNonEmptyReaderPreferenceValue(stagedRow.bookmarksJson);
      const hasAnnotations = hasNonEmptyReaderPreferenceValue(stagedRow.annotationsJson);
      if (hasBookmarks) {
        const targetKey = `readerBookmarks:${targetId}`;
        const currentTargetVal =
          finalTargetPreferences.get(targetKey) ??
          readerPreferences.get(targetKey) ??
          stagedPreferences.get(targetKey);
        const mergedVal =
          mergeAnyReaderPreferenceValue(
            'readerBookmarks:',
            currentTargetVal,
            stagedRow.bookmarksJson,
          ) ?? stagedRow.bookmarksJson;
        finalTargetPreferences.set(targetKey, mergedVal);
        tasks.push({
          statement: `INSERT INTO preferences (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          values: [targetKey, mergedVal, refreshedAt],
        });
      }
      if (hasAnnotations) {
        const targetKey = `readerAnnotations:${targetId}`;
        const currentTargetVal =
          finalTargetPreferences.get(targetKey) ??
          readerPreferences.get(targetKey) ??
          stagedPreferences.get(targetKey);
        const mergedVal =
          mergeAnyReaderPreferenceValue(
            'readerAnnotations:',
            currentTargetVal,
            stagedRow.annotationsJson,
          ) ?? stagedRow.annotationsJson;
        finalTargetPreferences.set(targetKey, mergedVal);
        tasks.push({
          statement: `INSERT INTO preferences (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          values: [targetKey, mergedVal, refreshedAt],
        });
      }
      if (hasBookmarks || hasAnnotations) {
        const metaKey = `${NOTE_META_PREFERENCE_PREFIX}${targetId}`;
        const currentMetaVal =
          finalTargetPreferences.get(metaKey) ??
          readerPreferences.get(metaKey) ??
          stagedPreferences.get(metaKey) ??
          (targetBook ? serializeCatalogBookNoteMeta(targetBook) : undefined);
        const stagedMetaVal = stagedReadingNotesModule?.serializeStagedNoteMeta(stagedRow);
        const mergedMetaVal = mergeAnyReaderPreferenceValue(
          NOTE_META_PREFERENCE_PREFIX,
          currentMetaVal,
          stagedMetaVal,
        );
        if (mergedMetaVal !== undefined) {
          finalTargetPreferences.set(metaKey, mergedMetaVal);
          tasks.push({
            statement: `INSERT INTO preferences (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            values: [metaKey, mergedMetaVal, refreshedAt],
          });
        }
        studyPromotionTargetIds.add(targetId);
      }
      if (stagedReadingNotesModule) {
        tasks.push(
          ...stagedReadingNotesModule.buildStagedReadingStatePromotionTasks(
            stagedRow,
            targetId,
            readingByBookId,
            createReadingStateTask,
            normalizeChapterLabel,
          ),
        );
      }
      tasks.push({
        statement: 'DELETE FROM staged_reading_notes WHERE staged_id = ?',
        values: [stagedId],
      });
    }

    for (const [stagedId, targetId] of stagedPlan.matchedTargetByStagedId) {
      if (stagedId !== targetId) {
        stagedRemaps.set(stagedId, targetId);
        const targetBook = incomingById.get(targetId);
        tasks.push({
          statement: 'DELETE FROM preferences WHERE key IN (?, ?, ?, ?, ?)',
          values: readerPreferenceKeys(stagedId),
        });
        for (const prefix of STAGED_NOTE_PREFERENCE_PREFIXES) {
          const stagedVal = stagedPreferences.get(`${prefix}${stagedId}`);
          if (stagedVal === undefined) continue;
          const targetKey = `${prefix}${targetId}`;
          const currentTargetVal =
            finalTargetPreferences.get(targetKey) ??
            readerPreferences.get(targetKey) ??
            stagedPreferences.get(targetKey) ??
            (prefix === NOTE_META_PREFERENCE_PREFIX && targetBook
              ? serializeCatalogBookNoteMeta(targetBook)
              : undefined);
          const mergedVal =
            mergeAnyReaderPreferenceValue(prefix, currentTargetVal, stagedVal) ?? stagedVal;
          finalTargetPreferences.set(targetKey, mergedVal);
          tasks.push({
            statement: `INSERT INTO preferences (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            values: [targetKey, mergedVal, refreshedAt],
          });
        }
      } else {
        for (const prefix of [
          'readerAnnotations:',
          'readerBookmarks:',
          'readerHistory:',
        ] as const) {
          const targetKey = `${prefix}${targetId}`;
          const effectiveVal =
            finalTargetPreferences.get(targetKey) ??
            readerPreferences.get(targetKey) ??
            stagedPreferences.get(targetKey);
          if (effectiveVal !== undefined) {
            finalTargetPreferences.set(targetKey, effectiveVal);
          }
        }
      }
      studyPromotionTargetIds.add(targetId);
    }

    if (schema.studyTables.size > 0 && studyPromotionTargetIds.size > 0) {
      for (const targetId of studyPromotionTargetIds) {
        tasks.push(
          ...buildPromotedStudyTasksForBook(
            targetId,
            finalTargetPreferences.get(`readerAnnotations:${targetId}`),
            finalTargetPreferences.get(`readerBookmarks:${targetId}`),
            finalTargetPreferences.get(`readerHistory:${targetId}`),
            schema.studyTables,
          ),
        );
      }
    }

    if (!preserveMissing) {
      if (useDeltaRetention) {
        tasks.push({
          statement:
            'UPDATE books SET remote_available=0 WHERE server_id=? AND remote_available=-1',
          values: [serverId],
        });
      }
      const effectiveRetainedCondition = buildRetainedBookCondition(schema);
      tasks.push({
        statement: `DELETE FROM preferences WHERE key IN (
          SELECT 'readerBookmarks:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          UNION ALL
          SELECT 'readerAnnotations:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          UNION ALL
          SELECT 'readerHistory:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          UNION ALL
          SELECT 'readerReturnStack:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          UNION ALL
          SELECT 'readerNoteMeta:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
        )`,
        values: [serverId, serverId, serverId, serverId, serverId],
      });
      tasks.push({
        statement: `DELETE FROM books WHERE server_id=? AND remote_available=0
          AND NOT ${effectiveRetainedCondition}`,
        values: [serverId],
      });
    } else if (sweptSeriesIds.size > 0) {
      const effectiveRetainedCondition = buildRetainedBookCondition(schema);
      const savedFingerprintSeriesIds = new Set(
        effectiveSeriesFingerprints.map((fp) => fp.seriesId),
      );
      const staleFingerprintSeriesIds = [...sweptSeriesIds].filter(
        (seriesId) => !savedFingerprintSeriesIds.has(seriesId),
      );
      for (const chunk of chunkValues(sweptSeriesIds, 200)) {
        const list = placeholders(chunk.length);
        tasks.push({
          statement: `DELETE FROM preferences WHERE key IN (
            SELECT 'readerBookmarks:' || id FROM books
              WHERE server_id=? AND remote_available=0 AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}
            UNION ALL
            SELECT 'readerAnnotations:' || id FROM books
              WHERE server_id=? AND remote_available=0 AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}
            UNION ALL
            SELECT 'readerHistory:' || id FROM books
              WHERE server_id=? AND remote_available=0 AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}
            UNION ALL
            SELECT 'readerReturnStack:' || id FROM books
              WHERE server_id=? AND remote_available=0 AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}
            UNION ALL
            SELECT 'readerNoteMeta:' || id FROM books
              WHERE server_id=? AND remote_available=0 AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}
          )`,
          values: [
            serverId,
            ...chunk,
            serverId,
            ...chunk,
            serverId,
            ...chunk,
            serverId,
            ...chunk,
            serverId,
            ...chunk,
          ],
        });
        tasks.push({
          statement: `DELETE FROM books WHERE server_id=? AND remote_available=0
            AND series_id IN (${list}) AND NOT ${effectiveRetainedCondition}`,
          values: [serverId, ...chunk],
        });
      }
      for (const chunk of chunkValues(staleFingerprintSeriesIds)) {
        tasks.push({
          statement: `DELETE FROM series_fingerprints
            WHERE server_id=? AND series_id IN (${placeholders(chunk.length)})`,
          values: [serverId, ...chunk],
        });
      }
    }
    for (const fingerprint of effectiveSeriesFingerprints) {
      tasks.push(upsertSeriesFingerprintTask(serverId, fingerprint, keepStamp));
    }
    if (!preserveMissing && keptFingerprintSeriesIds !== undefined) {
      tasks.push({
        statement: "DELETE FROM series_fingerprints WHERE server_id=? AND updated_at=''",
        values: [serverId],
      });
    }

    if (tasks.length > 0) {
      await runNativeStatementSet(db, tasks);
    }
    for (const [stagedId, targetId] of stagedRemaps) {
      remapped.set(stagedId, targetId);
    }
    const allPendingMoves = [
      ...allIdentityMoves,
      ...[...stagedRemaps.entries()].map(([sourceId, targetId]) => ({
        sourceId,
        targetId,
        displacedRetained: false,
      })),
      ...[...stagedPlan.displacedStagedMoves.entries()].map(([sourceId, targetId]) => ({
        sourceId,
        targetId,
        displacedRetained: true,
      })),
    ];
    const epochStillActive =
      !resetting &&
      reconcileGeneration === databaseResetGeneration &&
      (targetEpoch === undefined || (connection === db && connectionGeneration === targetEpoch));
    if (epochStillActive && allPendingMoves.length > 0 && pendingNativePreferences.size > 0) {
      const stagedPending = new Map<string, PendingPreferenceEntry>();
      for (const { sourceId } of allPendingMoves) {
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${sourceId}`;
          const pendingOld = pendingNativePreferences.get(oldKey);
          if (pendingOld) {
            stagedPending.set(oldKey, pendingOld);
            pendingNativePreferences.delete(oldKey);
          }
        }
      }
      for (const { sourceId, targetId, displacedRetained } of allPendingMoves) {
        for (const prefix of SERVER_SCOPED_READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${sourceId}`;
          const pendingOld = stagedPending.get(oldKey);
          if (!pendingOld) continue;
          const newKey = `${prefix}${targetId}`;
          const movedFromOld = readerPreferences.get(oldKey) ?? stagedPreferences.get(oldKey);
          const pendingNew =
            displacedRetained || existingById.has(targetId)
              ? undefined
              : pendingNativePreferences.get(newKey);
          const unclaimedTarget =
            displacedRetained || existingById.has(targetId)
              ? undefined
              : (pendingNew?.value ??
                readerPreferences.get(newKey) ??
                stagedPreferences.get(newKey));
          const baseTargetValue =
            movedFromOld !== undefined && unclaimedTarget !== undefined
              ? (mergeAnyReaderPreferenceValue(prefix, movedFromOld, unclaimedTarget) ??
                unclaimedTarget)
              : (unclaimedTarget ?? movedFromOld);
          const merged =
            mergeAnyReaderPreferenceValue(prefix, baseTargetValue, pendingOld.value) ??
            pendingOld.value;
          pendingNativePreferences.set(newKey, {
            value: merged,
            minRevision:
              pendingNew !== undefined
                ? Math.min(pendingOld.minRevision, pendingNew.minRevision)
                : pendingOld.minRevision,
            revision: Math.max(pendingOld.revision, pendingNew?.revision ?? 0),
            retryCount:
              pendingNew !== undefined
                ? Math.min(pendingOld.retryCount, pendingNew.retryCount)
                : pendingOld.retryCount,
          });
        }
      }
    }
    if (epochStillActive) {
      const invalidatedIds = new Set<string>([...evictedIds, ...displacedEvictedIds]);
      recordLineageRemaps(serverId, books, remapped, displacedRetainedMoves, invalidatedIds);
      const sameChapterRekeys = new Map<string, string>();
      const staleJournalIds = new Set<string>([
        ...displacedRetainedMoves.keys(),
        ...displacedEvictedIds,
        ...evictedIds,
        ...disabledSyncJournalIds,
      ]);
      for (const [oldId, newId] of remapped) {
        const oldRow = existingById.get(oldId);
        const newBook = incomingById.get(newId);
        if (
          oldRow &&
          newBook &&
          oldRow.syncProgress !== false &&
          newBook.syncProgress !== false &&
          oldRow.chapterId === newBook.chapterId
        ) {
          sameChapterRekeys.set(oldId, newId);
        } else {
          staleJournalIds.add(oldId);
          if (newBook?.syncProgress === false) {
            staleJournalIds.add(newId);
          }
        }
      }
      for (const book of books) {
        if (book.syncProgress === false) {
          staleJournalIds.add(book.id);
        }
      }
      await rekeyUnconfirmedUploads(serverId, sameChapterRekeys, {
        deleteBookIds: staleJournalIds,
        expectedEpoch: syncEpoch,
      });
    }
    return remapped;
  });
}

function formatBrowserBook(
  state: BrowserDatabaseState,
  book: BookRecord,
  includeDescription: boolean,
): BookRecord {
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  const remoteFileSize =
    book.remoteFileSize !== undefined ? book.remoteFileSize : (book.fileSize ?? null);
  const downloadedBytes = hasDownload ? (book.downloadedBytes ?? book.fileSize ?? null) : null;
  const downloadedPages = hasDownload
    ? (book.downloadedPages ?? (book.pages > 0 ? book.pages : null))
    : null;
  const readingState = state.readingState[book.id];
  const localPercentage =
    typeof readingState?.percentage === 'number' && Number.isFinite(readingState.percentage)
      ? readingState.percentage
      : undefined;
  const hasActiveLocator = Boolean(
    readingState &&
    (typeof readingState.percentage !== 'number' || readingState.percentage < 1) &&
    ((typeof readingState.cfi === 'string' && readingState.cfi.trim().length > 0) ||
      (typeof readingState.xpath === 'string' && readingState.xpath.trim().length > 0)),
  );
  const nextBook: BookRecord = {
    ...book,
    ...(book.fileName !== undefined ? { fileName: sanitizeEpubFileName(book.fileName) } : {}),
    ...(book.syncProgress !== undefined ? { syncProgress: book.syncProgress !== false } : {}),
    descriptionHtml: includeDescription ? book.descriptionHtml : null,
    remoteFileSize,
    downloadedBytes,
    downloadedPages,
    downloadOutdated: isBookDownloadOutdated({
      downloadPath: book.downloadPath,
      downloadStatus: book.downloadStatus,
      pages: book.pages,
      remoteFileSize,
      downloadedBytes,
      downloadedPages,
    }),
    hasLocalData: hasBrowserLocalData(state, book),
  };
  delete nextBook.localPercentage;
  delete nextBook.hasActiveLocator;
  if (localPercentage !== undefined) {
    nextBook.localPercentage = localPercentage;
  }
  if (hasActiveLocator) {
    nextBook.hasActiveLocator = true;
  }
  return nextBook;
}

function bookSelectColumns(includeDescription: boolean): string {
  return `id, server_id, library_id, series_id, volume_id, chapter_id, file_id, file_name,
      title, author, writers_json, series, cover_path, format, pages, pages_read, created_at, last_read_at,
      download_path, download_status, file_size, remote_file_size, downloaded_bytes,
      downloaded_pages, chapter_key, chapter_epub_index, multi_file_chapter, sync_progress,
      remote_available, has_cover_image, sort_order, min_number, volume_number,
      (SELECT percentage FROM reading_state WHERE reading_state.book_id = books.id) AS reading_percentage,
      CASE WHEN EXISTS (
        SELECT 1 FROM reading_state
        WHERE reading_state.book_id = books.id
          AND (reading_state.percentage IS NULL OR reading_state.percentage < 1)
          AND (
            (reading_state.cfi IS NOT NULL AND TRIM(reading_state.cfi) <> '')
            OR (reading_state.kavita_xpath IS NOT NULL AND TRIM(reading_state.kavita_xpath) <> '')
          )
      ) THEN 1 ELSE 0 END AS has_active_locator,
      CASE WHEN ${retainedBookCondition} THEN 1 ELSE 0 END AS has_local_data${includeDescription ? ', description_html' : ''}`;
}

function parseBookRow(row: Record<string, unknown>): BookRecord {
  const downloadPath = row.download_path ? String(row.download_path) : null;
  const downloadStatus = String(row.download_status);
  const hasDownload = Boolean(downloadPath) || downloadStatus === 'available';
  const pages = Number(row.pages ?? 0);
  const fileSize = parseNullableInteger(row.file_size);
  const rawDownloadedBytes = parseNullableInteger(row.downloaded_bytes);
  const rawRemoteFileSize = parseNullableInteger(row.remote_file_size);
  const remoteFileSize =
    rawRemoteFileSize == null ? (rawDownloadedBytes == null ? fileSize : null) : rawRemoteFileSize;
  const downloadedBytes =
    rawDownloadedBytes == null ? (hasDownload ? fileSize : null) : rawDownloadedBytes;
  const rawDownloadedPages = parseNullableInteger(row.downloaded_pages);
  const downloadedPages =
    rawDownloadedPages == null ? (hasDownload && pages > 0 ? pages : null) : rawDownloadedPages;
  const writers = parseWritersJson(row.writers_json);
  const localPercentage = parseNullableNumber(row.reading_percentage);
  const hasActiveLocator = row.has_active_locator != null && Number(row.has_active_locator) !== 0;
  return {
    id: String(row.id),
    serverId: String(row.server_id),
    libraryId: Number(row.library_id),
    seriesId: Number(row.series_id),
    volumeId: Number(row.volume_id),
    chapterId: Number(row.chapter_id),
    fileId: parseNullableInteger(row.file_id),
    fileName: sanitizeEpubFileName(row.file_name),
    title: String(row.title),
    author: row.author ? String(row.author) : null,
    ...(writers ? { writers } : {}),
    series: row.series ? String(row.series) : null,
    descriptionHtml: row.description_html ? String(row.description_html) : null,
    coverKey: row.cover_path ? String(row.cover_path) : null,
    ...(row.has_cover_image == null ? {} : { hasCoverImage: Number(row.has_cover_image) !== 0 }),
    format: String(row.format),
    pages,
    pagesRead: Number(row.pages_read ?? 0),
    createdAt: String(row.created_at ?? ''),
    lastReadAt: row.last_read_at ? normalizeKavitaUtcTimestamp(String(row.last_read_at)) : null,
    downloadPath,
    downloadStatus,
    fileSize,
    remoteFileSize,
    downloadedBytes,
    downloadedPages,
    chapterEpubIndex: Number(row.chapter_epub_index ?? 0),
    multiFileChapter: Number(row.multi_file_chapter ?? 0) !== 0,
    syncProgress: Number(row.sync_progress ?? 1) !== 0,
    downloadOutdated: isBookDownloadOutdated({
      downloadPath,
      downloadStatus,
      pages,
      remoteFileSize,
      downloadedBytes,
      downloadedPages,
    }),
    hasLocalData: row.has_local_data == null ? hasDownload : Number(row.has_local_data) !== 0,
    ...(localPercentage !== null ? { localPercentage } : {}),
    ...(hasActiveLocator ? { hasActiveLocator: true } : {}),
    ...(row.chapter_key ? { chapterKey: String(row.chapter_key) } : {}),
    remoteAvailable: Number(row.remote_available ?? 1) !== 0,
    sortOrder: parseNullableNumber(row.sort_order),
    minNumber: parseNullableNumber(row.min_number),
    volumeNumber: parseNullableNumber(row.volume_number),
  };
}

export async function getBooks(
  serverId: string,
  {
    includeDescription = true,
    ids,
    seriesIds,
  }: {
    includeDescription?: boolean;
    ids?: readonly string[];
    seriesIds?: readonly number[];
  } = {},
): Promise<BookRecord[]> {
  if (
    (ids !== undefined && ids.length === 0) ||
    (seriesIds !== undefined && seriesIds.length === 0)
  ) {
    return [];
  }
  if (!Capacitor.isNativePlatform()) {
    const idSet = ids ? new Set(ids) : null;
    const seriesSet = seriesIds ? new Set(seriesIds) : null;
    const state = readBrowserState();
    return state.books
      .filter(
        (book) =>
          book.serverId === serverId &&
          (!idSet || idSet.has(book.id)) &&
          (!seriesSet || seriesSet.has(book.seriesId)),
      )
      .map((book) => formatBrowserBook(state, book, includeDescription));
  }
  const db = await openDatabase();
  const columns = bookSelectColumns(includeDescription);
  if (ids) {
    const seriesSet = seriesIds ? new Set(seriesIds) : null;
    const rows: Record<string, unknown>[] = [];
    for (const chunk of chunkValues(ids)) {
      const result = await executeNativeQuery(
        db,
        `SELECT ${columns} FROM books WHERE server_id = ? AND id IN (${placeholders(chunk.length)})`,
        [serverId, ...chunk],
      );
      if (result.values) rows.push(...result.values);
    }
    const parsed = rows.map((row) => parseBookRow(row));
    return seriesSet ? parsed.filter((book) => seriesSet.has(book.seriesId)) : parsed;
  }
  if (seriesIds) {
    const rows: Record<string, unknown>[] = [];
    for (const chunk of chunkValues(seriesIds)) {
      const result = await executeNativeQuery(
        db,
        `SELECT ${columns} FROM books WHERE server_id = ? AND series_id IN (${placeholders(chunk.length)})`,
        [serverId, ...chunk],
      );
      if (result.values) rows.push(...result.values);
    }
    return rows.map((row) => parseBookRow(row));
  }
  const result = await executeNativeQuery(
    db,
    `SELECT ${columns}
      FROM books WHERE server_id = ?`,
    [serverId],
  );
  return (result.values ?? []).map((row) => parseBookRow(row));
}

export async function getBookNoteMetadata(
  serverId: string,
  ids: Iterable<string>,
): Promise<BookNoteMetadata[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  if (!Capacitor.isNativePlatform()) {
    const idSet = new Set(uniqueIds);
    const state = readBrowserState();
    return state.books
      .filter((book) => book.serverId === serverId && idSet.has(book.id))
      .map((book) => ({
        id: book.id,
        title: book.title,
        author: book.author ?? null,
        series: book.series ?? null,
      }));
  }
  const db = await openDatabase();
  const rows: Record<string, unknown>[] = [];
  for (const chunk of chunkValues(uniqueIds)) {
    const result = await executeNativeQuery(
      db,
      `SELECT id, title, author, series FROM books WHERE server_id = ? AND id IN (${placeholders(chunk.length)})`,
      [serverId, ...chunk],
    );
    if (result.values) rows.push(...result.values);
  }
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    author: row.author ? String(row.author) : null,
    series: row.series ? String(row.series) : null,
  }));
}

export async function getBookById(
  bookId: string,
  { includeDescription = true } = {},
): Promise<BookRecord | null> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const book = state.books.find((item) => item.id === bookId) ?? null;
    return book ? formatBrowserBook(state, book, includeDescription) : null;
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT ${bookSelectColumns(includeDescription)}
      FROM books WHERE id = ? LIMIT 1`,
    [bookId],
  );
  const row = result.values?.[0] as Record<string, unknown> | undefined;
  return row ? parseBookRow(row) : null;
}

export interface MarkDownloadedBaseline {
  downloadedBytes?: number | null | undefined;
  downloadedPages?: number | null | undefined;
  preserveCatalogBaseline?: boolean | undefined;
  fileSize?: number | null | undefined;
  remoteFileSize?: number | null | undefined;
  pages?: number | null | undefined;
  downloadStatus?: string | undefined;
}

export async function markDownloaded(
  bookId: string,
  path: string,
  size: number,
  baseline?: MarkDownloadedBaseline,
): Promise<void> {
  const effectiveFileSize = baseline?.fileSize !== undefined ? baseline.fileSize : size;
  const effectiveStatus = baseline?.downloadStatus ?? 'available';
  const baselineBytes =
    baseline?.downloadedBytes !== undefined ? baseline.downloadedBytes : effectiveFileSize;
  const validBaselinePages =
    baseline?.downloadedPages != null && baseline.downloadedPages > 0
      ? baseline.downloadedPages
      : null;
  const hasExplicitRestore =
    baseline?.preserveCatalogBaseline === true &&
    (baseline.fileSize !== undefined ||
      baseline.remoteFileSize !== undefined ||
      baseline.pages !== undefined ||
      baseline.downloadStatus !== undefined);
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = state.books.some((item) => item.id === bookId)
        ? bookId
        : resolveRemappedBookId(bookId);
      const syncCatalogBaseline =
        baseline !== undefined && !baseline.preserveCatalogBaseline && targetId === bookId;
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        const previouslyUndownloaded = !book.downloadPath && book.downloadStatus === 'none';
        const nextPages =
          hasExplicitRestore && baseline?.pages != null
            ? baseline.pages
            : syncCatalogBaseline && validBaselinePages !== null
              ? validBaselinePages
              : book.pages;
        const downloadedPages =
          hasExplicitRestore && baseline?.downloadedPages !== undefined
            ? validBaselinePages
            : (validBaselinePages ?? (nextPages > 0 ? nextPages : null));
        const remoteFileSize =
          hasExplicitRestore && baseline?.remoteFileSize !== undefined
            ? baseline.remoteFileSize
            : syncCatalogBaseline
              ? baselineBytes
              : book.remoteFileSize !== undefined
                ? book.remoteFileSize
                : previouslyUndownloaded
                  ? (book.fileSize ?? null)
                  : null;
        return {
          ...book,
          downloadPath: path,
          downloadStatus: effectiveStatus,
          fileSize: effectiveFileSize,
          pages: nextPages,
          remoteFileSize,
          downloadedBytes: baselineBytes,
          downloadedPages,
          downloadOutdated: isBookDownloadOutdated({
            downloadPath: path,
            downloadStatus: effectiveStatus,
            pages: nextPages,
            remoteFileSize,
            downloadedBytes: baselineBytes,
            downloadedPages,
          }),
        };
      });
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const effectiveId = await resolveNativeRemappedBookId(db, bookId);
    if (hasExplicitRestore) {
      await db.run(
        `UPDATE books SET
          download_path=?,
          download_status=?,
          file_size=?,
          remote_file_size=?,
          pages=COALESCE(?, pages),
          downloaded_bytes=?,
          downloaded_pages=?
        WHERE id=?`,
        [
          path,
          effectiveStatus,
          effectiveFileSize,
          baseline?.remoteFileSize !== undefined ? baseline.remoteFileSize : baselineBytes,
          baseline?.pages ?? null,
          baselineBytes,
          validBaselinePages,
          effectiveId,
        ],
      );
      return;
    }
    const syncCatalogBaseline =
      baseline !== undefined && !baseline.preserveCatalogBaseline && effectiveId === bookId;
    if (syncCatalogBaseline) {
      await db.run(
        `UPDATE books SET
          download_path=?,
          download_status='available',
          file_size=?,
          remote_file_size=?,
          pages=COALESCE(?, pages),
          downloaded_bytes=?,
          downloaded_pages=COALESCE(?, CASE WHEN pages>0 THEN pages ELSE NULL END)
        WHERE id=?`,
        [
          path,
          size,
          baselineBytes,
          validBaselinePages,
          baselineBytes,
          validBaselinePages,
          effectiveId,
        ],
      );
      return;
    }
    await db.run(
      `UPDATE books SET
        download_path=?,
        download_status='available',
        file_size=?,
        remote_file_size=COALESCE(
          remote_file_size,
          CASE WHEN download_path IS NULL AND download_status='none' THEN file_size ELSE NULL END
        ),
        downloaded_bytes=?,
        downloaded_pages=COALESCE(?, CASE WHEN pages>0 THEN pages ELSE NULL END)
      WHERE id=?`,
      [path, size, baselineBytes, validBaselinePages, effectiveId],
    );
  });
}

export interface StoredReadingState {
  cfi: string;
  xpath: string | null;
  percentage: number;
  chapterLabel?: string | null;
  localUpdatedAt: string;
  syncedLocalUpdatedAt: string | null;
  localSyncedAt?: string | null;
  serverPageNum?: number | null;
  serverXpath?: string | null;
  serverUpdatedAt: string | null;
  pendingSync: boolean;
  /** Monotonic reading revision, retained after the queue row is acknowledged. */
  syncRevision?: number | null;
}

export interface ConfirmedSyncBaseline {
  pageNum: number | null;
  bookScrollId: string | null;
}

export interface PendingProgressPayload {
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  pageNum: number;
  bookScrollId?: string | null;
}

const readingStateUpsertStatement = `INSERT INTO reading_state
  (book_id,cfi,kavita_xpath,percentage,chapter_label,local_updated_at,pending_sync,sync_revision)
  SELECT ?,?,?,?,?,?,1,1 WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
  kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,
  chapter_label=excluded.chapter_label,
  local_updated_at=excluded.local_updated_at,pending_sync=1,
  sync_revision=reading_state.sync_revision+1`;

const localOnlyReadingStateUpsertStatement = `INSERT INTO reading_state
  (book_id,cfi,kavita_xpath,percentage,chapter_label,local_updated_at,pending_sync,sync_revision)
  SELECT ?,?,?,?,?,?,0,1 WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
  kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,
  chapter_label=excluded.chapter_label,
  local_updated_at=excluded.local_updated_at,pending_sync=0,
  sync_revision=reading_state.sync_revision+1`;

const syncQueueHoldMatchesSql =
  'sync_queue.conflict_hold=1 AND EXISTS (SELECT 1 FROM reading_state rs WHERE rs.book_id=sync_queue.book_id AND rs.server_page_num IS sync_queue.conflict_baseline_page_num AND rs.server_xpath IS sync_queue.conflict_baseline_xpath AND rs.server_updated_at IS sync_queue.conflict_baseline_updated_at)';

const syncQueueUpsertStatement = `INSERT INTO sync_queue
  (book_id,payload_json,created_at,updated_at,revision)
  SELECT ?,?,?,?,COALESCE((SELECT sync_revision FROM reading_state WHERE book_id=?),1)
  WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET payload_json=excluded.payload_json,
  attempt_count=0,last_attempt_at=NULL,last_error=NULL,last_error_key=NULL,last_error_params=NULL,
  updated_at=excluded.updated_at,revision=excluded.revision,
  conflict_hold=CASE WHEN ${syncQueueHoldMatchesSql} THEN 1 ELSE 0 END,
  conflict_remote_json=CASE WHEN ${syncQueueHoldMatchesSql} THEN sync_queue.conflict_remote_json ELSE NULL END,
  conflict_baseline_page_num=CASE WHEN ${syncQueueHoldMatchesSql} THEN sync_queue.conflict_baseline_page_num ELSE NULL END,
  conflict_baseline_xpath=CASE WHEN ${syncQueueHoldMatchesSql} THEN sync_queue.conflict_baseline_xpath ELSE NULL END,
  conflict_baseline_updated_at=CASE WHEN ${syncQueueHoldMatchesSql} THEN sync_queue.conflict_baseline_updated_at ELSE NULL END`;

function normalizeConflictBaselineXpath(xpath: string | null | undefined): string | null {
  const trimmed = typeof xpath === 'string' ? xpath.trim().replace(/\/+$/, '') : '';
  return trimmed ? trimmed : null;
}

function parseConflictRemoteProgress(raw: string | null | undefined): KavitaProgress | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.pageNum !== 'number' || !Number.isFinite(record.pageNum)) return null;
    return parsed as KavitaProgress;
  } catch {
    return null;
  }
}

function conflictHoldMatchesBaseline(
  hold: {
    conflictHold?: boolean | undefined;
    conflictBaselinePageNum?: number | null | undefined;
    conflictBaselineXpath?: string | null | undefined;
    conflictBaselineUpdatedAt?: string | null | undefined;
  },
  baseline:
    | {
        serverPageNum?: number | null | undefined;
        serverXpath?: string | null | undefined;
        serverUpdatedAt?: string | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!hold.conflictHold) return false;
  const currentPageNum =
    typeof baseline?.serverPageNum === 'number' && Number.isFinite(baseline.serverPageNum)
      ? baseline.serverPageNum
      : null;
  const holdPageNum =
    typeof hold.conflictBaselinePageNum === 'number' &&
    Number.isFinite(hold.conflictBaselinePageNum)
      ? hold.conflictBaselinePageNum
      : null;
  if (currentPageNum !== holdPageNum) return false;
  if (
    normalizeConflictBaselineXpath(baseline?.serverXpath) !==
    normalizeConflictBaselineXpath(hold.conflictBaselineXpath)
  ) {
    return false;
  }
  const currentUpdatedAt =
    normalizeKavitaUtcTimestamp(baseline?.serverUpdatedAt) ?? baseline?.serverUpdatedAt ?? null;
  const holdUpdatedAt =
    normalizeKavitaUtcTimestamp(hold.conflictBaselineUpdatedAt) ??
    hold.conflictBaselineUpdatedAt ??
    null;
  return currentUpdatedAt === holdUpdatedAt;
}

function preservedBrowserConflictHold(
  existingQueue: BrowserSyncQueueRow | undefined,
  readingState: StoredReadingState | undefined,
): Pick<
  BrowserSyncQueueRow,
  | 'conflictHold'
  | 'conflictRemoteJson'
  | 'conflictBaselinePageNum'
  | 'conflictBaselineXpath'
  | 'conflictBaselineUpdatedAt'
> {
  if (existingQueue && conflictHoldMatchesBaseline(existingQueue, readingState)) {
    return {
      conflictHold: true,
      conflictRemoteJson: existingQueue.conflictRemoteJson ?? null,
      conflictBaselinePageNum: existingQueue.conflictBaselinePageNum ?? null,
      conflictBaselineXpath: existingQueue.conflictBaselineXpath ?? null,
      conflictBaselineUpdatedAt: existingQueue.conflictBaselineUpdatedAt ?? null,
    };
  }
  return {
    conflictHold: false,
    conflictRemoteJson: null,
    conflictBaselinePageNum: null,
    conflictBaselineXpath: null,
    conflictBaselineUpdatedAt: null,
  };
}

function createReadingStateTask(
  bookId: string,
  cfi: string,
  xpath: string | null,
  percentage: number,
  chapterLabel: string | null,
  updatedAt: string,
  pendingSync = true,
): capTask {
  return {
    statement: pendingSync ? readingStateUpsertStatement : localOnlyReadingStateUpsertStatement,
    values: [bookId, cfi, xpath, percentage, chapterLabel, updatedAt, bookId],
  };
}

function createSyncQueueTask(
  bookId: string,
  payload: PendingProgressPayload,
  updatedAt: string,
): capTask {
  return {
    statement: syncQueueUpsertStatement,
    values: [bookId, JSON.stringify(payload), updatedAt, updatedAt, bookId, bookId],
  };
}

export async function getReadingState(bookId: string): Promise<StoredReadingState | null> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserReadingStateSlice();
    const readingState = state.readingState[bookId];
    if (!readingState) return null;
    return {
      ...readingState,
      chapterLabel: normalizeChapterLabel(readingState.chapterLabel),
      serverPageNum: parseNullableInteger(readingState.serverPageNum),
      serverXpath:
        typeof readingState.serverXpath === 'string' && readingState.serverXpath
          ? readingState.serverXpath
          : null,
      serverUpdatedAt: normalizeKavitaUtcTimestamp(readingState.serverUpdatedAt),
      syncRevision: Math.max(
        Number(readingState.syncRevision ?? 0),
        Number(state.syncQueue[bookId]?.revision ?? 0),
      ),
    };
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(db, 'SELECT * FROM reading_state WHERE book_id=?', [
    bookId,
  ]);
  return parseReadingStateRow(result.values?.[0] as Record<string, unknown> | undefined);
}

export async function getReadingStatesForServer(
  serverId?: string,
): Promise<Map<string, StoredReadingState>> {
  const states = new Map<string, StoredReadingState>();
  if (!Capacitor.isNativePlatform()) {
    const slice = readBrowserReadingStateSlice();
    const prefix = serverId === undefined ? null : `${serverId}:`;
    for (const [bookId, readingState] of Object.entries(slice.readingState)) {
      if (prefix !== null && !bookId.startsWith(prefix)) continue;
      if (!readingState?.cfi?.trim() || !readingState.localUpdatedAt?.trim()) continue;
      states.set(bookId, {
        ...readingState,
        chapterLabel: normalizeChapterLabel(readingState.chapterLabel),
        serverPageNum: parseNullableInteger(readingState.serverPageNum),
        serverXpath:
          typeof readingState.serverXpath === 'string' && readingState.serverXpath
            ? readingState.serverXpath
            : null,
        serverUpdatedAt: normalizeKavitaUtcTimestamp(readingState.serverUpdatedAt),
        syncRevision: Math.max(
          Number(readingState.syncRevision ?? 0),
          Number(slice.syncQueue[bookId]?.revision ?? 0),
        ),
      });
    }
    return states;
  }

  const db = await openDatabase();
  try {
    const result =
      serverId !== undefined
        ? await executeNativeQuery(
            db,
            `SELECT rs.* FROM reading_state rs
             INNER JOIN books b ON b.id = rs.book_id
             WHERE b.server_id = ?`,
            [serverId],
          )
        : await executeNativeQuery(db, 'SELECT * FROM reading_state');
    for (const row of (result.values ?? []) as Record<string, unknown>[]) {
      const bookId = typeof row.book_id === 'string' ? row.book_id : '';
      const parsed = parseReadingStateRow(row);
      if (bookId && parsed && parsed.cfi.trim() && parsed.localUpdatedAt.trim()) {
        states.set(bookId, parsed);
      }
    }
  } catch (error) {
    if (isMissingTableError(error, 'reading_state') || isMissingTableError(error, 'books')) {
      return new Map();
    }
    throw error;
  }
  return states;
}

function updateBrowserBookProgress(
  state: BrowserDatabaseState,
  bookId: string,
  pagesRead: number,
  lastReadAt: string | null,
): void {
  state.books = state.books.map((item) =>
    item.id === bookId ? { ...item, pagesRead, lastReadAt } : item,
  );
}

async function resolveNativeRemappedBookId(
  db: Pick<SQLiteDBConnection, 'query'>,
  bookId: string,
): Promise<string> {
  const candidateId = resolveRemappedBookId(bookId);
  if (candidateId === bookId) return bookId;
  const existingOriginal = await db.query('SELECT 1 FROM books WHERE id=?', [bookId]);
  if (existingOriginal.values?.length) return bookId;
  const existingRemapped = await db.query('SELECT 1 FROM books WHERE id=?', [candidateId]);
  return existingRemapped.values?.length ? candidateId : bookId;
}

async function resolveNativeRemappedTargetBook(
  db: Pick<SQLiteDBConnection, 'query'>,
  book: BookRecord,
): Promise<BookRecord> {
  const candidateId = resolveRemappedBookId(book.id);
  if (candidateId === book.id) return book;
  const existingOriginal = await db.query('SELECT 1 FROM books WHERE id=?', [book.id]);
  if (existingOriginal.values?.length) return book;
  const remappedRow = (
    await db.query(
      `SELECT id, server_id, library_id, series_id, volume_id, chapter_id,
        pages, download_path, download_status, downloaded_pages, sync_progress
      FROM books WHERE id=?`,
      [candidateId],
    )
  ).values?.[0];
  if (!remappedRow) return book;
  const hasRemappedDownload =
    Boolean(remappedRow.download_path) ||
    String(remappedRow.download_status ?? 'none') === 'available';
  return {
    ...book,
    id: String(remappedRow.id),
    serverId: String(remappedRow.server_id),
    libraryId: Number(remappedRow.library_id),
    seriesId: Number(remappedRow.series_id),
    volumeId: Number(remappedRow.volume_id),
    chapterId: Number(remappedRow.chapter_id),
    pages: Number(remappedRow.pages ?? 0) || book.pages,
    downloadPath: remappedRow.download_path ? String(remappedRow.download_path) : null,
    downloadStatus: String(remappedRow.download_status ?? 'none'),
    downloadedPages:
      hasRemappedDownload && remappedRow.downloaded_pages != null
        ? Number(remappedRow.downloaded_pages)
        : null,
    syncProgress: Number(remappedRow.sync_progress ?? 1) !== 0,
  };
}

export async function saveLocalProgress(
  book: BookRecord,
  cfi: string,
  xpath: string | null,
  percentage: number,
  spineIndex?: number,
  chapterLabel?: string | null,
  completed?: boolean,
): Promise<void> {
  const now = new Date().toISOString();
  const normalizedChapterLabel = normalizeChapterLabel(chapterLabel);
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const candidateId = state.books.some((item) => item.id === book.id)
        ? book.id
        : resolveRemappedBookId(book.id);
      const stored = state.books.find((item) => item.id === candidateId);
      if (!stored) return false;
      const effectiveId = stored.id;
      const target = stored;
      const shouldSync = target.syncProgress !== false && book.syncProgress !== false;
      const hasDownload = Boolean(target.downloadPath) || target.downloadStatus === 'available';
      const downloadedPages = hasDownload
        ? (book.downloadedPages ?? stored.downloadedPages ?? null)
        : null;
      const totalPages = target.pages || book.pages;
      const incompatibleSpine =
        downloadedPages != null &&
        downloadedPages > 0 &&
        totalPages > 0 &&
        downloadedPages !== totalPages;
      const pagesRead = toKavitaPageNumber(
        percentage,
        totalPages,
        spineIndex,
        downloadedPages,
        completed,
      );
      const previousReadingState = state.readingState[effectiveId];
      const syncRevision =
        Math.max(
          Number(previousReadingState?.syncRevision ?? 0),
          Number(state.syncQueue[effectiveId]?.revision ?? 0),
        ) + 1;
      state.readingState[effectiveId] = {
        cfi,
        xpath,
        percentage,
        chapterLabel: normalizedChapterLabel,
        localUpdatedAt: now,
        syncedLocalUpdatedAt: previousReadingState?.syncedLocalUpdatedAt ?? null,
        localSyncedAt:
          previousReadingState?.localSyncedAt ?? previousReadingState?.syncedLocalUpdatedAt ?? null,
        serverPageNum: previousReadingState?.serverPageNum ?? null,
        serverXpath: previousReadingState?.serverXpath ?? null,
        serverUpdatedAt: previousReadingState?.serverUpdatedAt ?? null,
        pendingSync: shouldSync,
        syncRevision,
      };
      if (shouldSync) {
        const existingQueue = state.syncQueue[effectiveId];
        state.syncQueue[effectiveId] = {
          bookId: effectiveId,
          payloadJson: JSON.stringify({
            libraryId: target.libraryId,
            seriesId: target.seriesId,
            volumeId: target.volumeId,
            chapterId: target.chapterId,
            pageNum: pagesRead,
            bookScrollId: incompatibleSpine ? null : descopeKavitaXPath(xpath),
            ...(totalPages > 0 ? { pageCount: totalPages } : {}),
          }),
          serverId: target.serverId,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: existingQueue?.createdAt ?? now,
          updatedAt: now,
          revision: syncRevision,
          ...preservedBrowserConflictHold(existingQueue, state.readingState[effectiveId]),
        };
      } else {
        delete state.syncQueue[effectiveId];
      }
      updateBrowserBookProgress(state, effectiveId, pagesRead, now);
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetBook = await resolveNativeRemappedTargetBook(db, book);
    const shouldSync = targetBook.syncProgress !== false && book.syncProgress !== false;
    let totalPages = targetBook.pages;
    let hasDownload = Boolean(targetBook.downloadPath) || targetBook.downloadStatus === 'available';
    let downloadedPages = hasDownload ? (targetBook.downloadedPages ?? null) : null;
    if (targetBook.downloadedPages === undefined && spineIndex !== undefined) {
      const row = (
        await db.query(
          'SELECT pages, download_path, download_status, downloaded_pages FROM books WHERE id=?',
          [targetBook.id],
        )
      ).values?.[0];
      if (row) {
        totalPages = Number(row.pages ?? 0) || targetBook.pages;
        hasDownload =
          Boolean(row.download_path) || String(row.download_status ?? 'none') === 'available';
        downloadedPages =
          hasDownload && row.downloaded_pages != null
            ? parseNullableInteger(row.downloaded_pages)
            : null;
      }
    }
    const incompatibleSpine =
      downloadedPages != null &&
      downloadedPages > 0 &&
      totalPages > 0 &&
      downloadedPages !== totalPages;
    const pagesRead = toKavitaPageNumber(
      percentage,
      totalPages,
      spineIndex,
      downloadedPages,
      completed,
    );
    if (!shouldSync) {
      await runNativeStatementSet(db, [
        createReadingStateTask(
          targetBook.id,
          cfi,
          xpath,
          percentage,
          normalizedChapterLabel,
          now,
          false,
        ),
        {
          statement: 'DELETE FROM sync_queue WHERE book_id=?',
          values: [targetBook.id],
        },
        {
          statement: 'UPDATE books SET pages_read=?, last_read_at=? WHERE id=?',
          values: [pagesRead, now, targetBook.id],
        },
      ]);
      return;
    }
    const payload = {
      libraryId: targetBook.libraryId,
      seriesId: targetBook.seriesId,
      volumeId: targetBook.volumeId,
      chapterId: targetBook.chapterId,
      pageNum: pagesRead,
      bookScrollId: incompatibleSpine ? null : descopeKavitaXPath(xpath),
      ...(totalPages > 0 ? { pageCount: totalPages } : {}),
    };
    await runNativeStatementSet(db, [
      createReadingStateTask(targetBook.id, cfi, xpath, percentage, normalizedChapterLabel, now),
      createSyncQueueTask(targetBook.id, payload, now),
      {
        statement: 'UPDATE books SET pages_read=?, last_read_at=? WHERE id=?',
        values: [pagesRead, now, targetBook.id],
      },
    ]);
  });
}

export async function markBookCompleted(book: BookRecord): Promise<void> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const candidateId = state.books.some((item) => item.id === book.id)
        ? book.id
        : resolveRemappedBookId(book.id);
      const stored = state.books.find((item) => item.id === candidateId);
      if (!stored) return false;
      const effectiveId = stored.id;
      const target = stored;
      const shouldSync = target.syncProgress !== false && book.syncProgress !== false;
      const completedPages = Math.max(book.pages, stored.pages);
      const payload: PendingProgressPayload = {
        libraryId: target.libraryId,
        seriesId: target.seriesId,
        volumeId: target.volumeId,
        chapterId: target.chapterId,
        pageNum: completedPages,
        bookScrollId: null,
      };
      const previousReadingState = state.readingState[effectiveId];
      const syncRevision =
        Math.max(
          Number(previousReadingState?.syncRevision ?? 0),
          Number(state.syncQueue[effectiveId]?.revision ?? 0),
        ) + 1;
      updateBrowserBookProgress(state, effectiveId, completedPages, now);
      state.readingState[effectiveId] = {
        cfi: '',
        xpath: null,
        percentage: 1,
        chapterLabel: null,
        localUpdatedAt: now,
        syncedLocalUpdatedAt: previousReadingState?.syncedLocalUpdatedAt ?? null,
        localSyncedAt:
          previousReadingState?.localSyncedAt ?? previousReadingState?.syncedLocalUpdatedAt ?? null,
        serverPageNum: previousReadingState?.serverPageNum ?? null,
        serverXpath: previousReadingState?.serverXpath ?? null,
        serverUpdatedAt: previousReadingState?.serverUpdatedAt ?? null,
        pendingSync: shouldSync,
        syncRevision,
      };
      if (shouldSync) {
        const existingQueue = state.syncQueue[effectiveId];
        state.syncQueue[effectiveId] = {
          bookId: effectiveId,
          payloadJson: JSON.stringify(payload),
          serverId: target.serverId,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: existingQueue?.createdAt ?? now,
          updatedAt: now,
          revision: syncRevision,
          ...preservedBrowserConflictHold(existingQueue, state.readingState[effectiveId]),
        };
      } else {
        delete state.syncQueue[effectiveId];
      }
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetBook = await resolveNativeRemappedTargetBook(db, book);
    const shouldSync = targetBook.syncProgress !== false && book.syncProgress !== false;
    const payload: PendingProgressPayload = {
      libraryId: targetBook.libraryId,
      seriesId: targetBook.seriesId,
      volumeId: targetBook.volumeId,
      chapterId: targetBook.chapterId,
      pageNum: targetBook.pages,
      bookScrollId: null,
    };
    const tasks: capTask[] = [
      {
        statement: 'UPDATE books SET pages_read=MAX(pages, ?), last_read_at=? WHERE id=?',
        values: [targetBook.pages, now, targetBook.id],
      },
      createReadingStateTask(targetBook.id, '', null, 1, null, now, shouldSync),
    ];
    if (shouldSync) {
      tasks.push(createSyncQueueTask(targetBook.id, payload, now));
    } else {
      tasks.push({
        statement: 'DELETE FROM sync_queue WHERE book_id=?',
        values: [targetBook.id],
      });
    }
    await runNativeStatementSet(db, tasks);
  });
}

export interface PendingSyncItem {
  bookId: string;
  payload: string;
  updatedAt: string;
  revision: number;
  conflictHold?: boolean;
  conflictRemoteJson?: string | null;
  conflictBaselinePageNum?: number | null;
  conflictBaselineXpath?: string | null;
  conflictBaselineUpdatedAt?: string | null;
}

type BookProgressRouting = Pick<BookRecord, 'libraryId' | 'seriesId' | 'volumeId' | 'chapterId'> & {
  pages?: number | undefined;
  pagesRead?: number | undefined;
  downloadedPages?: number | null | undefined;
  downloadPath?: string | null | undefined;
  downloadStatus?: string | undefined;
  percentage?: number | null | undefined;
};

function hasPreservedRemapReadingProgress(
  reading: {
    percentage: number | null;
    xpath?: string | null;
    serverPageNum?: number | null;
  },
  oldPagesRead: number,
): boolean {
  return Boolean(
    (reading.percentage ?? 0) > 0 ||
    reading.xpath?.trim() ||
    (reading.serverPageNum ?? 0) > 0 ||
    oldPagesRead > 0,
  );
}

function synthesizeUnreadRemapPayloadJson(
  oldSource: {
    libraryId: number;
    seriesId: number;
    volumeId: number;
    chapterId: number;
    pages: number;
    pagesRead: number;
  },
  reading: {
    cfi?: string | null;
    xpath?: string | null;
    percentage: number | null;
    serverPageNum?: number | null;
  },
  downloadedPages: number | null,
): string {
  const percentage = typeof reading.percentage === 'number' ? reading.percentage : 0;
  const derivedSpineIndex = deriveLocatorSpineIndex(reading.xpath, reading.cfi);
  const sourcePageNum =
    oldSource.pagesRead > 0
      ? oldSource.pagesRead
      : reading.serverPageNum != null && reading.serverPageNum > 0
        ? reading.serverPageNum
        : toKavitaPageNumber(percentage, oldSource.pages, derivedSpineIndex, downloadedPages);
  return JSON.stringify({
    libraryId: oldSource.libraryId,
    seriesId: oldSource.seriesId,
    volumeId: oldSource.volumeId,
    chapterId: oldSource.chapterId,
    pageNum: sourcePageNum,
    bookScrollId: reading.xpath?.trim() ? reading.xpath : null,
    ...(oldSource.pages > 0 ? { pageCount: oldSource.pages } : {}),
  });
}

function updatePendingProgressRouting(
  payloadJson: string,
  book: BookProgressRouting,
  options?: { sourcePages?: number | undefined; persistBaseline?: boolean },
): string {
  try {
    const payload: unknown = JSON.parse(payloadJson);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payloadJson;
    const record = payload as Record<string, unknown>;
    const totalPages = typeof book.pages === 'number' && book.pages > 0 ? book.pages : 0;
    const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
    const downloadedPages =
      hasDownload && typeof book.downloadedPages === 'number' && book.downloadedPages > 0
        ? book.downloadedPages
        : null;
    const incompatibleSpine =
      downloadedPages !== null && totalPages > 0 && downloadedPages !== totalPages;
    const rawPageNum =
      typeof record.pageNum === 'number' && Number.isFinite(record.pageNum) ? record.pageNum : null;
    const rawScrollId =
      typeof record.bookScrollId === 'string' && record.bookScrollId.length > 0
        ? record.bookScrollId
        : null;
    const recordedPageCount =
      typeof record.pageCount === 'number' &&
      Number.isFinite(record.pageCount) &&
      record.pageCount > 0
        ? record.pageCount
        : null;
    const explicitSourcePages =
      typeof options?.sourcePages === 'number' &&
      Number.isFinite(options.sourcePages) &&
      options.sourcePages > 0
        ? options.sourcePages
        : null;
    const effectiveSourcePages = recordedPageCount ?? explicitSourcePages;

    const completed =
      totalPages > 0 &&
      rawPageNum !== null &&
      rawPageNum > 0 &&
      ((!incompatibleSpine &&
        ((typeof book.pagesRead === 'number' && book.pagesRead >= totalPages) ||
          (typeof book.percentage === 'number' && book.percentage >= 1) ||
          (effectiveSourcePages !== null && rawPageNum >= effectiveSourcePages))) ||
        (rawScrollId === null &&
          ((typeof book.pagesRead === 'number' && book.pagesRead >= totalPages) ||
            (typeof book.percentage === 'number' && book.percentage >= 1) ||
            (effectiveSourcePages !== null && rawPageNum >= effectiveSourcePages) ||
            (incompatibleSpine &&
              downloadedPages !== null &&
              rawPageNum === downloadedPages &&
              (book.percentage == null || book.percentage >= 1) &&
              (book.pagesRead == null ||
                book.pagesRead === downloadedPages ||
                book.pagesRead >= totalPages)))) ||
        (incompatibleSpine &&
          ((typeof book.pagesRead === 'number' && book.pagesRead >= totalPages) ||
            (downloadedPages !== null &&
              rawPageNum === downloadedPages &&
              typeof book.percentage === 'number' &&
              book.percentage >= 1 &&
              (effectiveSourcePages === null || effectiveSourcePages === downloadedPages)))));

    let nextPageNum = rawPageNum;
    if (completed) {
      nextPageNum = totalPages;
    } else if (
      rawPageNum !== null &&
      rawPageNum > 0 &&
      totalPages > 0 &&
      effectiveSourcePages !== null
    ) {
      if (effectiveSourcePages !== totalPages) {
        const parsedXPath =
          incompatibleSpine &&
          downloadedPages !== null &&
          effectiveSourcePages === downloadedPages &&
          rawScrollId
            ? parseKavitaXPath(rawScrollId)
            : null;
        nextPageNum = parsedXPath
          ? toKavitaPageNumber(
              typeof book.percentage === 'number' && Number.isFinite(book.percentage)
                ? book.percentage
                : rawPageNum / downloadedPages!,
              totalPages,
              parsedXPath.spineIndex,
              downloadedPages,
            )
          : scaleInProgressPageNumber(rawPageNum, effectiveSourcePages, totalPages);
      }
    } else if (
      incompatibleSpine &&
      downloadedPages !== null &&
      rawPageNum !== null &&
      rawPageNum > 0
    ) {
      const parsedXPath = rawScrollId ? parseKavitaXPath(rawScrollId) : null;
      if (parsedXPath) {
        nextPageNum = toKavitaPageNumber(
          typeof book.percentage === 'number' && Number.isFinite(book.percentage)
            ? book.percentage
            : rawPageNum / downloadedPages,
          totalPages,
          parsedXPath.spineIndex,
          downloadedPages,
        );
      } else if (rawPageNum < downloadedPages) {
        nextPageNum = scaleInProgressPageNumber(rawPageNum, downloadedPages, totalPages);
      } else {
        nextPageNum = Math.min(Math.max(0, totalPages - 1), rawPageNum);
      }
    }

    const nextRecord: Record<string, unknown> = {
      ...record,
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      ...(nextPageNum !== null ? { pageNum: nextPageNum } : {}),
    };
    const clearScrollIdForPageCountChange =
      completed &&
      (incompatibleSpine ||
        rawScrollId === null ||
        (effectiveSourcePages !== null && totalPages > 0 && effectiveSourcePages !== totalPages));
    if (clearScrollIdForPageCountChange || incompatibleSpine) {
      if (incompatibleSpine || 'bookScrollId' in nextRecord) {
        nextRecord.bookScrollId = null;
      }
    }
    if (options?.persistBaseline && totalPages > 0) {
      nextRecord.pageCount = totalPages;
    } else {
      delete nextRecord.pageCount;
    }
    return JSON.stringify(nextRecord);
  } catch {
    return payloadJson;
  }
}

function getBrowserSyncRows(
  state: BrowserDatabaseState,
  serverId: string,
): Array<{ bookId: string; row: BrowserSyncQueueRow; book: BookRecord }> {
  const booksById = new Map(state.books.map((book) => [book.id, book]));
  return Object.entries(state.syncQueue).flatMap(([bookId, row]) => {
    const book = booksById.get(bookId);
    const readingState = state.readingState[bookId];
    const readingRevision =
      typeof readingState?.syncRevision === 'number' && Number.isFinite(readingState.syncRevision)
        ? readingState.syncRevision
        : null;
    if (
      !book ||
      book.serverId !== serverId ||
      book.remoteAvailable === false ||
      book.syncProgress === false ||
      row.serverId !== book.serverId ||
      !readingState ||
      !readingState.pendingSync ||
      (readingRevision !== null && readingRevision !== row.revision)
    ) {
      return [];
    }
    return [{ bookId, row, book }];
  });
}

export interface HeldSyncConflict {
  bookId: string;
  title: string;
  pages: number;
  localPercentage: number | null;
  remote: KavitaProgress | null;
  updatedAt: string;
}

export interface SyncStatus {
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
  conflicts: HeldSyncConflict[];
  lastError: string | null;
  lastErrorDescriptor?: MessageDescriptor;
  lastUpdatedAt: string | null;
}

function formatBrowserPendingSyncItem(
  state: BrowserDatabaseState,
  { bookId, row, book }: { bookId: string; row: BrowserSyncQueueRow; book: BookRecord },
): PendingSyncItem {
  const formatted = formatBrowserBook(state, book, false);
  return {
    bookId,
    payload: updatePendingProgressRouting(row.payloadJson, {
      libraryId: formatted.libraryId,
      seriesId: formatted.seriesId,
      volumeId: formatted.volumeId,
      chapterId: formatted.chapterId,
      pages: formatted.pages,
      pagesRead: formatted.pagesRead,
      downloadedPages: formatted.downloadedPages,
      downloadPath: formatted.downloadPath,
      downloadStatus: formatted.downloadStatus,
      percentage: state.readingState[bookId]?.percentage ?? null,
    }),
    updatedAt: row.updatedAt,
    revision: row.revision,
    ...(row.conflictHold
      ? {
          conflictHold: true,
          conflictRemoteJson: row.conflictRemoteJson ?? null,
          conflictBaselinePageNum: parseNullableInteger(row.conflictBaselinePageNum),
          conflictBaselineXpath:
            typeof row.conflictBaselineXpath === 'string' && row.conflictBaselineXpath
              ? row.conflictBaselineXpath
              : null,
          conflictBaselineUpdatedAt:
            typeof row.conflictBaselineUpdatedAt === 'string' && row.conflictBaselineUpdatedAt
              ? row.conflictBaselineUpdatedAt
              : null,
        }
      : {}),
  };
}

async function queryNativePendingSyncItems(
  whereClause: string,
  values: unknown[],
  orderByClause = '',
): Promise<PendingSyncItem[]> {
  const db = await openDatabase();
  const suffix = orderByClause ? `\n      ${orderByClause}` : '';
  let result: DBSQLiteValues;
  try {
    result = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        sync_queue.conflict_hold,sync_queue.conflict_remote_json,
        sync_queue.conflict_baseline_page_num,sync_queue.conflict_baseline_xpath,
        sync_queue.conflict_baseline_updated_at,
        books.library_id,books.series_id,books.volume_id,books.chapter_id,
        books.pages,books.pages_read,books.downloaded_pages,books.download_path,books.download_status,
        reading_state.percentage
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      INNER JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        AND reading_state.pending_sync=1
        AND reading_state.sync_revision=sync_queue.revision
      WHERE ${whereClause}${suffix}`,
      values,
    );
  } catch (error) {
    if (!(error instanceof Error) || !/no such column/i.test(error.message)) throw error;
    const fallback = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        books.library_id,books.series_id,books.volume_id,books.chapter_id
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      INNER JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        AND reading_state.pending_sync=1
      WHERE ${whereClause}${suffix}`,
      values,
    );
    return (fallback.values ?? []).map((row) => ({
      bookId: String(row.book_id),
      payload: updatePendingProgressRouting(String(row.payload_json), {
        libraryId: Number(row.library_id),
        seriesId: Number(row.series_id),
        volumeId: Number(row.volume_id),
        chapterId: Number(row.chapter_id),
      }),
      updatedAt: String(row.updated_at),
      revision: Number(row.revision),
    }));
  }
  return (result.values ?? []).map((row) => {
    const pages = Number(row.pages ?? 0);
    const downloadPath = row.download_path ? String(row.download_path) : null;
    const downloadStatus = String(row.download_status ?? 'none');
    const hasDownload = Boolean(downloadPath) || downloadStatus === 'available';
    const rawDownloadedPages = parseNullableInteger(row.downloaded_pages);
    const downloadedPages =
      rawDownloadedPages == null ? (hasDownload && pages > 0 ? pages : null) : rawDownloadedPages;
    const conflictHold = Number(row.conflict_hold ?? 0) === 1;
    return {
      bookId: String(row.book_id),
      payload: updatePendingProgressRouting(String(row.payload_json), {
        libraryId: Number(row.library_id),
        seriesId: Number(row.series_id),
        volumeId: Number(row.volume_id),
        chapterId: Number(row.chapter_id),
        pages,
        pagesRead: Number(row.pages_read ?? 0),
        downloadedPages,
        downloadPath,
        downloadStatus,
        percentage: row.percentage == null ? null : Number(row.percentage),
      }),
      updatedAt: String(row.updated_at),
      revision: Number(row.revision),
      ...(conflictHold
        ? {
            conflictHold: true,
            conflictRemoteJson:
              typeof row.conflict_remote_json === 'string' && row.conflict_remote_json
                ? row.conflict_remote_json
                : null,
            conflictBaselinePageNum: parseNullableInteger(row.conflict_baseline_page_num),
            conflictBaselineXpath:
              typeof row.conflict_baseline_xpath === 'string' && row.conflict_baseline_xpath
                ? row.conflict_baseline_xpath
                : null,
            conflictBaselineUpdatedAt:
              typeof row.conflict_baseline_updated_at === 'string' &&
              row.conflict_baseline_updated_at
                ? row.conflict_baseline_updated_at
                : null,
          }
        : {}),
    };
  });
}

export async function getPendingSync(serverId: string): Promise<PendingSyncItem[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    return getBrowserSyncRows(state, serverId)
      .sort(
        (a, b) =>
          a.row.updatedAt.localeCompare(b.row.updatedAt) || a.bookId.localeCompare(b.bookId),
      )
      .map((entry) => formatBrowserPendingSyncItem(state, entry));
  }
  return queryNativePendingSyncItems(
    'books.server_id=? AND books.remote_available=1 AND books.sync_progress=1',
    [serverId],
    'ORDER BY sync_queue.updated_at, sync_queue.book_id',
  );
}

export async function getActivePendingSyncItem(
  serverId: string,
  bookId: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
): Promise<PendingSyncItem | null> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const match = getBrowserSyncRows(state, serverId).find(
      (entry) =>
        entry.bookId === bookId &&
        entry.row.revision === expectedRevision &&
        entry.row.updatedAt === expectedUpdatedAt,
    );
    return match ? formatBrowserPendingSyncItem(state, match) : null;
  }
  const [item] = await queryNativePendingSyncItems(
    `sync_queue.book_id=? AND sync_queue.revision=? AND sync_queue.updated_at=?
        AND books.server_id=? AND books.remote_available=1 AND books.sync_progress=1`,
    [bookId, expectedRevision, expectedUpdatedAt, serverId],
  );
  return item ?? null;
}

function summarizeSyncRows(
  rows: ReadonlyArray<{
    bookId?: string | null;
    title?: string | null;
    pages?: number | null;
    localPercentage?: number | null;
    updatedAt: string | null;
    lastError: string | null;
    lastErrorKey?: string | null;
    lastErrorParams?: string | null;
    conflictHold?: boolean;
    conflictRemoteJson?: string | null;
  }>,
): SyncStatus {
  const firstFailed = rows.find((row) => Boolean(row.lastError));
  let lastErrorDescriptor: MessageDescriptor | undefined;
  const key = firstFailed?.lastErrorKey;
  if (isMessageKey(key)) {
    if (key !== 'kavita.error.serverStatus') {
      lastErrorDescriptor = { key };
    } else {
      try {
        const params = JSON.parse(firstFailed?.lastErrorParams ?? 'null') as {
          status?: unknown;
        } | null;
        if (typeof params?.status === 'number' && Number.isInteger(params.status)) {
          lastErrorDescriptor = { key, params: { status: params.status } };
        }
      } catch {
        // Keep the generic sync error for invalid legacy detail.
      }
    }
  }
  const conflicts: HeldSyncConflict[] = rows.flatMap((row) => {
    if (!row.conflictHold || !row.bookId) return [];
    return [
      {
        bookId: row.bookId,
        title: row.title ?? '',
        pages: typeof row.pages === 'number' && Number.isFinite(row.pages) ? row.pages : 0,
        localPercentage:
          typeof row.localPercentage === 'number' && Number.isFinite(row.localPercentage)
            ? row.localPercentage
            : null,
        remote: parseConflictRemoteProgress(row.conflictRemoteJson),
        updatedAt: row.updatedAt ?? '',
      },
    ];
  });
  return {
    ...(lastErrorDescriptor ? { lastErrorDescriptor } : {}),
    pendingCount: rows.length,
    failedCount: rows.filter((row) => Boolean(row.lastError)).length,
    conflictCount: conflicts.length,
    conflicts,
    lastError: firstFailed?.lastError ?? null,
    lastUpdatedAt: rows[0]?.updatedAt ?? null,
  };
}

export async function getSyncStatus(serverId: string): Promise<SyncStatus> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    return summarizeSyncRows(
      getBrowserSyncRows(state, serverId)
        .sort((a, b) => b.row.updatedAt.localeCompare(a.row.updatedAt))
        .map(({ bookId, row, book }) => {
          const readingState = state.readingState[bookId];
          const activeConflict = conflictHoldMatchesBaseline(row, readingState);
          return {
            bookId,
            title: book.title,
            pages: book.pages,
            localPercentage:
              typeof readingState?.percentage === 'number' &&
              Number.isFinite(readingState.percentage)
                ? readingState.percentage
                : null,
            updatedAt: row.updatedAt,
            lastError: row.lastError || null,
            lastErrorKey: row.lastErrorKey ?? null,
            lastErrorParams: row.lastErrorParams ?? null,
            conflictHold: activeConflict,
            conflictRemoteJson: activeConflict ? (row.conflictRemoteJson ?? null) : null,
          };
        }),
    );
  }
  const db = await openDatabase();
  let result: DBSQLiteValues;
  try {
    result = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.updated_at,sync_queue.last_error,
        sync_queue.last_error_key,sync_queue.last_error_params,
        sync_queue.conflict_hold,sync_queue.conflict_remote_json,
        sync_queue.conflict_baseline_page_num,sync_queue.conflict_baseline_xpath,
        sync_queue.conflict_baseline_updated_at,
        books.title,books.pages,
        reading_state.percentage,reading_state.server_page_num,
        reading_state.server_xpath,reading_state.server_updated_at
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      INNER JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        AND reading_state.pending_sync=1
        AND reading_state.sync_revision=sync_queue.revision
      WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress=1
      ORDER BY sync_queue.updated_at DESC`,
      [serverId],
    );
  } catch (error) {
    if (!(error instanceof Error) || !/no such column/i.test(error.message)) throw error;
    const fallback = await executeNativeQuery(
      db,
      `SELECT sync_queue.updated_at,sync_queue.last_error,sync_queue.last_error_key,sync_queue.last_error_params
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      INNER JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        AND reading_state.pending_sync=1
      WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress=1
      ORDER BY sync_queue.updated_at DESC`,
      [serverId],
    );
    return summarizeSyncRows(
      (fallback.values ?? []).map((row) => ({
        updatedAt: row.updated_at ? String(row.updated_at) : null,
        lastError: row.last_error ? String(row.last_error) : null,
        lastErrorKey: typeof row.last_error_key === 'string' ? row.last_error_key : null,
        lastErrorParams: typeof row.last_error_params === 'string' ? row.last_error_params : null,
      })),
    );
  }
  return summarizeSyncRows(
    (result.values ?? []).map((row) => {
      const activeConflict = conflictHoldMatchesBaseline(
        {
          conflictHold: Number(row.conflict_hold ?? 0) === 1,
          conflictBaselinePageNum: parseNullableInteger(row.conflict_baseline_page_num),
          conflictBaselineXpath:
            typeof row.conflict_baseline_xpath === 'string' && row.conflict_baseline_xpath
              ? row.conflict_baseline_xpath
              : null,
          conflictBaselineUpdatedAt:
            typeof row.conflict_baseline_updated_at === 'string' && row.conflict_baseline_updated_at
              ? row.conflict_baseline_updated_at
              : null,
        },
        {
          serverPageNum: parseNullableInteger(row.server_page_num),
          serverXpath:
            typeof row.server_xpath === 'string' && row.server_xpath ? row.server_xpath : null,
          serverUpdatedAt:
            typeof row.server_updated_at === 'string' && row.server_updated_at
              ? row.server_updated_at
              : null,
        },
      );
      return {
        bookId: row.book_id ? String(row.book_id) : null,
        title: typeof row.title === 'string' ? row.title : null,
        pages: row.pages == null ? 0 : Number(row.pages),
        localPercentage: row.percentage == null ? null : Number(row.percentage),
        updatedAt: row.updated_at ? String(row.updated_at) : null,
        lastError: row.last_error ? String(row.last_error) : null,
        lastErrorKey: typeof row.last_error_key === 'string' ? row.last_error_key : null,
        lastErrorParams: typeof row.last_error_params === 'string' ? row.last_error_params : null,
        conflictHold: activeConflict,
        conflictRemoteJson:
          activeConflict && typeof row.conflict_remote_json === 'string' && row.conflict_remote_json
            ? row.conflict_remote_json
            : null,
      };
    }),
  );
}

interface NormalizedRemoteProgress {
  now: string;
  serverUpdatedAt: string;
  lastReadAt: string | null;
  pagesRead: number;
  percentage: number;
  xpath: string | null;
  readingState: StoredReadingState;
}

function normalizeRemoteProgress(
  book: BookRecord,
  remote: KavitaProgress,
  syncRevision: number,
  stripXpathForOutdated = false,
): NormalizedRemoteProgress {
  const now = new Date().toISOString();
  const remoteUpdatedAt = normalizeKavitaUtcTimestamp(remote.lastModifiedUtc);
  const serverUpdatedAt = remoteUpdatedAt ?? now;
  const pagesRead = Math.max(0, Math.min(book.pages, remote.pageNum));
  const percentage = book.pages > 0 ? Math.min(0.999, pagesRead / book.pages) : 0;
  const rawXpath = remote.bookScrollId ?? null;
  const hasRemoteProgress = remote.pageNum > 0 || Boolean(rawXpath);
  const xpath = stripXpathForOutdated || hasOutdatedLocalDownload(book) ? null : rawXpath;
  const lastReadAt = remoteUpdatedAt ?? (hasRemoteProgress ? now : null);
  return {
    now,
    serverUpdatedAt,
    lastReadAt,
    pagesRead,
    percentage,
    xpath,
    readingState: {
      cfi: '',
      xpath,
      percentage,
      chapterLabel: null,
      localUpdatedAt: now,
      syncedLocalUpdatedAt: now,
      localSyncedAt: now,
      serverPageNum: remote.pageNum,
      serverXpath: rawXpath,
      serverUpdatedAt,
      pendingSync: false,
      syncRevision,
    },
  };
}

function applyBrowserRemoteProgress(
  state: BrowserDatabaseState,
  bookId: string,
  normalized: NormalizedRemoteProgress,
): void {
  state.readingState[bookId] = normalized.readingState;
  updateBrowserBookProgress(state, bookId, normalized.pagesRead, normalized.lastReadAt);
}

const OUTDATED_LOCAL_DOWNLOAD_SQL = `((books.download_path IS NOT NULL OR books.download_status='available') AND (
  (books.downloaded_pages IS NOT NULL AND books.downloaded_pages>0 AND books.pages>0 AND books.downloaded_pages<>books.pages)
  OR (books.downloaded_bytes IS NOT NULL AND books.downloaded_bytes>0 AND books.remote_file_size IS NOT NULL AND books.remote_file_size>0 AND books.downloaded_bytes<>books.remote_file_size)
))`;

export async function saveRemoteProgress(
  book: BookRecord,
  remote: KavitaProgress,
  expected: StoredReadingState | null,
  resolvedCfi = '',
): Promise<boolean> {
  const matches = (current: StoredReadingState | null) =>
    !expected?.pendingSync &&
    !current?.pendingSync &&
    current?.localUpdatedAt === expected?.localUpdatedAt &&
    (current?.syncRevision ?? 0) === (expected?.syncRevision ?? 0);

  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      const storedBook = state.books.find((item) => item.id === book.id);
      if (state.syncQueue[book.id] || !storedBook || !matches(state.readingState[book.id] ?? null))
        return false;
      const formattedStored = formatBrowserBook(state, storedBook, false);
      const normalized = normalizeRemoteProgress(
        book,
        remote,
        (expected?.syncRevision ?? 0) + 1,
        hasOutdatedLocalDownload(formattedStored),
      );
      normalized.readingState.cfi = resolvedCfi;
      applyBrowserRemoteProgress(state, book.id, normalized);
    });
  }

  return withNativeWrite(false, async (db) => {
    if (!matches(await queryNativeReadingState(db, book.id))) return false;
    const queue = await db.query('SELECT 1 FROM sync_queue WHERE book_id=?', [book.id]);
    if (queue.values?.length) return false;
    const normalized = normalizeRemoteProgress(book, remote, (expected?.syncRevision ?? 0) + 1);
    normalized.readingState.cfi = resolvedCfi;
    const changes = await runNativeStatementSet(db, [
      {
        statement: `INSERT INTO reading_state
          (book_id,cfi,kavita_xpath,percentage,chapter_label,local_updated_at,synced_local_updated_at,local_synced_at,
          server_page_num,server_xpath,server_updated_at,pending_sync,sync_revision)
          SELECT books.id,?,
            CASE WHEN ${OUTDATED_LOCAL_DOWNLOAD_SQL} THEN NULL ELSE ? END,
            ?,NULL,?,?,?,?,
            ?,
            ?,0,?
          FROM books WHERE books.id=?
          ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
          kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,chapter_label=NULL,
          local_updated_at=excluded.local_updated_at,synced_local_updated_at=excluded.synced_local_updated_at,
          local_synced_at=excluded.local_synced_at,
          server_page_num=excluded.server_page_num,server_xpath=excluded.server_xpath,
          server_updated_at=excluded.server_updated_at,pending_sync=0,sync_revision=excluded.sync_revision`,
        values: [
          normalized.readingState.cfi,
          normalized.xpath,
          normalized.percentage,
          normalized.now,
          normalized.now,
          normalized.now,
          remote.pageNum,
          normalized.readingState.serverXpath,
          normalized.serverUpdatedAt,
          normalized.readingState.syncRevision,
          book.id,
        ],
      },
      {
        statement: 'UPDATE books SET pages_read=?,last_read_at=? WHERE id=?',
        values: [normalized.pagesRead, normalized.lastReadAt, book.id],
      },
    ]);
    return changes > 0;
  });
}

export async function bootstrapReadingBaseline(
  book: BookRecord,
  remote: KavitaProgress,
  expected: StoredReadingState,
): Promise<boolean> {
  if (book.syncProgress === false || expected.pendingSync || expected.serverPageNum != null) {
    return false;
  }
  const serverXpath = remote.bookScrollId?.trim() || null;
  const serverUpdatedAt = normalizeKavitaUtcTimestamp(remote.lastModifiedUtc);

  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      const current = state.readingState[book.id];
      const storedBook = state.books.find((item) => item.id === book.id);
      if (
        !current ||
        current.pendingSync ||
        current.serverPageNum != null ||
        state.syncQueue[book.id] ||
        !storedBook ||
        storedBook.syncProgress === false ||
        current.localUpdatedAt !== expected.localUpdatedAt ||
        Number(current.syncRevision ?? 0) !== Number(expected.syncRevision ?? 0)
      ) {
        return false;
      }
      state.readingState[book.id] = {
        ...current,
        serverPageNum: remote.pageNum,
        serverXpath,
        serverUpdatedAt: serverUpdatedAt ?? current.serverUpdatedAt ?? null,
      };
    });
  }

  return withNativeWrite(false, async (db) => {
    const result = await db.run(
      `UPDATE reading_state
        SET server_page_num=?, server_xpath=?, server_updated_at=COALESCE(?, server_updated_at)
        WHERE book_id=?
          AND pending_sync=0
          AND server_page_num IS NULL
          AND local_updated_at=?
          AND sync_revision=?
          AND EXISTS (SELECT 1 FROM books WHERE id=? AND sync_progress=1)
          AND NOT EXISTS (SELECT 1 FROM sync_queue WHERE book_id=?)`,
      [
        remote.pageNum,
        serverXpath,
        serverUpdatedAt,
        book.id,
        expected.localUpdatedAt,
        expected.syncRevision ?? 0,
        book.id,
        book.id,
      ],
    );
    return (result.changes?.changes ?? 0) > 0;
  });
}

/**
 * Record the conflicting remote location as the acknowledged server baseline
 * when the reader chooses to keep the pending local reading position, without
 * clearing `pending_sync` or removing the queued upload revision.
 */
export async function acknowledgeConflictBaseline(
  book: BookRecord,
  remote: KavitaProgress,
  expected: StoredReadingState,
): Promise<boolean> {
  if (book.syncProgress === false || !expected.pendingSync) {
    return false;
  }
  const serverXpath = remote.bookScrollId?.trim() || null;
  const serverUpdatedAt =
    normalizeKavitaUtcTimestamp(remote.lastModifiedUtc) ?? new Date().toISOString();
  const expectedRevision =
    typeof expected.syncRevision === 'number' && Number.isFinite(expected.syncRevision)
      ? expected.syncRevision
      : null;

  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      const candidateId = state.books.some((item) => item.id === book.id)
        ? book.id
        : resolveRemappedBookId(book.id);
      const storedBook = state.books.find((item) => item.id === candidateId);
      const current = state.readingState[candidateId];
      const queue = state.syncQueue[candidateId];
      if (
        !storedBook ||
        storedBook.syncProgress === false ||
        !current ||
        !current.pendingSync ||
        !queue ||
        current.localUpdatedAt !== expected.localUpdatedAt ||
        queue.updatedAt !== expected.localUpdatedAt
      ) {
        return false;
      }
      if (
        expectedRevision !== null &&
        (Math.max(Number(current.syncRevision ?? 0), queue.revision) !== expectedRevision ||
          queue.revision !== expectedRevision)
      ) {
        return false;
      }
      state.readingState[candidateId] = {
        ...current,
        serverPageNum: remote.pageNum,
        serverXpath,
        serverUpdatedAt,
      };
      state.syncQueue[candidateId] = {
        ...queue,
        conflictHold: false,
        conflictRemoteJson: null,
        conflictBaselinePageNum: null,
        conflictBaselineXpath: null,
        conflictBaselineUpdatedAt: null,
      };
    });
  }

  return withNativeWrite(false, async (db) => {
    const targetBook = await resolveNativeRemappedTargetBook(db, book);
    if (targetBook.syncProgress === false) return false;
    const changes = await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state
          SET server_page_num=?, server_xpath=?, server_updated_at=?
          WHERE book_id=?
            AND pending_sync=1
            AND local_updated_at=?
            AND (? IS NULL OR sync_revision=?)
            AND EXISTS (SELECT 1 FROM books WHERE id=? AND sync_progress=1)
            AND EXISTS (
              SELECT 1 FROM sync_queue
              WHERE book_id=? AND updated_at=? AND (? IS NULL OR revision=?)
            )`,
        values: [
          remote.pageNum,
          serverXpath,
          serverUpdatedAt,
          targetBook.id,
          expected.localUpdatedAt,
          expectedRevision,
          expectedRevision,
          targetBook.id,
          targetBook.id,
          expected.localUpdatedAt,
          expectedRevision,
          expectedRevision,
        ],
      },
      {
        statement: `UPDATE sync_queue
          SET conflict_hold=0, conflict_remote_json=NULL,
            conflict_baseline_page_num=NULL, conflict_baseline_xpath=NULL,
            conflict_baseline_updated_at=NULL
          WHERE book_id=?
            AND updated_at=?
            AND (? IS NULL OR revision=?)
            AND EXISTS (
              SELECT 1 FROM reading_state
              WHERE book_id=?
                AND pending_sync=1
                AND local_updated_at=?
                AND (? IS NULL OR sync_revision=?)
                AND server_page_num IS ?
                AND server_xpath IS ?
                AND server_updated_at IS ?
            )`,
        values: [
          targetBook.id,
          expected.localUpdatedAt,
          expectedRevision,
          expectedRevision,
          targetBook.id,
          expected.localUpdatedAt,
          expectedRevision,
          expectedRevision,
          remote.pageNum,
          serverXpath,
          serverUpdatedAt,
        ],
      },
    ]);
    return changes > 0;
  });
}

/**
 * Accept the server side of an open-progress conflict, but only if the exact
 * local queue revision shown to the user is still pending.
 */
export async function acceptRemoteProgress(
  book: BookRecord,
  remote: KavitaProgress,
  expectedRevision: number,
  expectedUpdatedAt: string,
  resolvedCfi = '',
): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) {
    const adopted = updateBrowserState((state) => {
      const queue = state.syncQueue[book.id];
      const reading = state.readingState[book.id];
      if (
        !queue ||
        !reading ||
        !reading.pendingSync ||
        Math.max(Number(reading.syncRevision ?? 0), queue.revision) !== expectedRevision ||
        queue.revision !== expectedRevision ||
        queue.updatedAt !== expectedUpdatedAt ||
        reading.localUpdatedAt !== expectedUpdatedAt
      ) {
        return false;
      }
      const storedBook = state.books.find((item) => item.id === book.id);
      const stripXpath = storedBook
        ? hasOutdatedLocalDownload(formatBrowserBook(state, storedBook, false))
        : false;
      const normalized = normalizeRemoteProgress(book, remote, expectedRevision, stripXpath);
      normalized.readingState.cfi = resolvedCfi;
      delete state.syncQueue[book.id];
      applyBrowserRemoteProgress(state, book.id, normalized);
    });
    if (adopted) await deleteUnconfirmedUpload(book.serverId, book.id);
    return adopted;
  }

  const adoptedNative = await withNativeWrite(false, async (db) => {
    const normalized = normalizeRemoteProgress(book, remote, expectedRevision);
    normalized.readingState.cfi = resolvedCfi;
    await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state SET cfi=?,
          kavita_xpath=CASE WHEN EXISTS (SELECT 1 FROM books WHERE books.id=reading_state.book_id AND ${OUTDATED_LOCAL_DOWNLOAD_SQL}) THEN NULL ELSE ? END,
          percentage=?,chapter_label=NULL,local_updated_at=?,synced_local_updated_at=?,local_synced_at=?,server_page_num=?,
          server_xpath=?,
          server_updated_at=?,pending_sync=0
          WHERE book_id=? AND pending_sync=1 AND local_updated_at=? AND sync_revision=?
          AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND revision=? AND updated_at=?)`,
        values: [
          normalized.readingState.cfi,
          normalized.xpath,
          normalized.percentage,
          normalized.now,
          normalized.now,
          normalized.now,
          remote.pageNum,
          normalized.readingState.serverXpath,
          normalized.serverUpdatedAt,
          book.id,
          expectedUpdatedAt,
          expectedRevision,
          book.id,
          expectedRevision,
          expectedUpdatedAt,
        ],
      },
      {
        statement: `DELETE FROM sync_queue WHERE book_id=? AND revision=? AND updated_at=?
          AND EXISTS (SELECT 1 FROM reading_state WHERE book_id=? AND pending_sync=0
            AND cfi=? AND local_updated_at=?)`,
        values: [
          book.id,
          expectedRevision,
          expectedUpdatedAt,
          book.id,
          normalized.readingState.cfi,
          normalized.now,
        ],
      },
      {
        statement: `UPDATE books SET pages_read=?,last_read_at=?
          WHERE id=? AND EXISTS (
            SELECT 1 FROM reading_state WHERE book_id=? AND cfi=?
            AND local_updated_at=? AND pending_sync=0
          )`,
        values: [
          normalized.pagesRead,
          normalized.lastReadAt,
          book.id,
          book.id,
          normalized.readingState.cfi,
          normalized.now,
        ],
      },
    ]);

    const adopted = (
      await db.query(
        'SELECT cfi,local_updated_at,pending_sync,server_updated_at FROM reading_state WHERE book_id=?',
        [book.id],
      )
    ).values?.[0];
    return Boolean(
      adopted &&
      String(adopted.cfi) === normalized.readingState.cfi &&
      String(adopted.local_updated_at) === normalized.now &&
      Number(adopted.pending_sync) === 0 &&
      String(adopted.server_updated_at) === normalized.serverUpdatedAt,
    );
  });
  if (adoptedNative) await deleteUnconfirmedUpload(book.serverId, book.id);
  return adoptedNative;
}

function parseSyncPayloadBaseline(payloadJson: string | null | undefined): ConfirmedSyncBaseline {
  if (!payloadJson) return { pageNum: null, bookScrollId: null };
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { pageNum: null, bookScrollId: null };
    }
    const record = parsed as Record<string, unknown>;
    const rawScrollId = typeof record.bookScrollId === 'string' ? record.bookScrollId.trim() : '';
    return {
      pageNum: parseNullableInteger(record.pageNum),
      bookScrollId: rawScrollId ? rawScrollId : null,
    };
  } catch {
    return { pageNum: null, bookScrollId: null };
  }
}

export async function confirmSync(
  bookId: string,
  serverUpdatedAt: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
  expectedEpoch?: { serverId: string; epoch: SyncStorageEpoch },
  uploadedBaseline?: ConfirmedSyncBaseline,
): Promise<void> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
    return;
  }
  const localSyncedAt = new Date().toISOString();
  const normalizedServerUpdatedAt = normalizeKavitaUtcTimestamp(serverUpdatedAt) ?? localSyncedAt;
  if (!Capacitor.isNativePlatform()) {
    updateBrowserReadingStateSlice((state) => {
      const queued = state.syncQueue[bookId];
      if (queued?.revision !== expectedRevision || queued?.updatedAt !== expectedUpdatedAt) {
        return false;
      }
      const baseline = uploadedBaseline ?? parseSyncPayloadBaseline(queued.payloadJson);
      delete state.syncQueue[bookId];
      const current = state.readingState[bookId];
      if (current) {
        const currentRevision =
          typeof current.syncRevision === 'number' && Number.isFinite(current.syncRevision)
            ? current.syncRevision
            : null;
        if (
          current.pendingSync &&
          current.localUpdatedAt === expectedUpdatedAt &&
          (currentRevision === null || currentRevision === expectedRevision)
        ) {
          const hasBaselineUpdate = baseline.pageNum !== null || baseline.bookScrollId !== null;
          state.readingState[bookId] = {
            ...current,
            pendingSync: false,
            syncedLocalUpdatedAt: expectedUpdatedAt,
            localSyncedAt,
            serverPageNum: hasBaselineUpdate ? baseline.pageNum : (current.serverPageNum ?? null),
            serverXpath: hasBaselineUpdate ? baseline.bookScrollId : (current.serverXpath ?? null),
            serverUpdatedAt: normalizedServerUpdatedAt,
            syncRevision: Math.max(currentRevision ?? 0, expectedRevision),
          };
        }
      }
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
      return;
    }
    let baseline = uploadedBaseline;
    if (!baseline) {
      const queueRow = (
        await db.query(
          'SELECT payload_json FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=?',
          [bookId, expectedUpdatedAt, expectedRevision],
        )
      ).values?.[0];
      baseline = parseSyncPayloadBaseline(
        queueRow?.payload_json ? String(queueRow.payload_json) : null,
      );
    }
    const hasBaselineUpdate = baseline.pageNum !== null || baseline.bookScrollId !== null;
    await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state SET pending_sync=0,synced_local_updated_at=?,local_synced_at=?,
          server_page_num=CASE WHEN ? THEN ? ELSE server_page_num END,
          server_xpath=CASE WHEN ? THEN ? ELSE server_xpath END,
          server_updated_at=? WHERE book_id=? AND pending_sync=1 AND sync_revision=? AND local_updated_at=?
          AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=?)`,
        values: [
          expectedUpdatedAt,
          localSyncedAt,
          hasBaselineUpdate ? 1 : 0,
          baseline.pageNum,
          hasBaselineUpdate ? 1 : 0,
          baseline.bookScrollId,
          normalizedServerUpdatedAt,
          bookId,
          expectedRevision,
          expectedUpdatedAt,
          bookId,
          expectedUpdatedAt,
          expectedRevision,
        ],
      },
      {
        statement: 'DELETE FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=?',
        values: [bookId, expectedUpdatedAt, expectedRevision],
      },
    ]);
  });
}

export interface SyncConflictHoldInput {
  remote: KavitaProgress;
  baselinePageNum: number | null;
  baselineXpath: string | null;
  baselineUpdatedAt: string | null;
}

export async function markSyncConflictHold(
  bookId: string,
  hold: SyncConflictHoldInput,
  expectedRevision: number,
  expectedUpdatedAt: string,
  expectedEpoch?: { serverId: string; epoch: SyncStorageEpoch },
): Promise<boolean> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
    return false;
  }
  const remoteJson = JSON.stringify(hold.remote);
  if (!Capacitor.isNativePlatform()) {
    return updateBrowserReadingStateSlice((state) => {
      const row = state.syncQueue[bookId];
      if (!row || row.revision !== expectedRevision || row.updatedAt !== expectedUpdatedAt) {
        return false;
      }
      row.conflictHold = true;
      row.conflictRemoteJson = remoteJson;
      row.conflictBaselinePageNum = hold.baselinePageNum;
      row.conflictBaselineXpath = hold.baselineXpath;
      row.conflictBaselineUpdatedAt = hold.baselineUpdatedAt;
      row.lastError = null;
      row.lastErrorKey = null;
      row.lastErrorParams = null;
    });
  }
  return withNativeWrite(false, async (db) => {
    if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
      return false;
    }
    const result = await db.run(
      `UPDATE sync_queue
        SET conflict_hold=1, conflict_remote_json=?,
          conflict_baseline_page_num=?, conflict_baseline_xpath=?, conflict_baseline_updated_at=?,
          last_error=NULL, last_error_key=NULL, last_error_params=NULL
        WHERE book_id=? AND updated_at=? AND revision=?`,
      [
        remoteJson,
        hold.baselinePageNum,
        hold.baselineXpath,
        hold.baselineUpdatedAt,
        bookId,
        expectedUpdatedAt,
        expectedRevision,
      ],
    );
    return (result.changes?.changes ?? 0) > 0;
  });
}

export async function clearSyncConflictHold(
  bookId: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
  expectedEpoch?: { serverId: string; epoch: SyncStorageEpoch },
): Promise<boolean> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
    return false;
  }
  if (!Capacitor.isNativePlatform()) {
    return updateBrowserReadingStateSlice((state) => {
      const row = state.syncQueue[bookId];
      if (!row || row.revision !== expectedRevision || row.updatedAt !== expectedUpdatedAt) {
        return false;
      }
      row.conflictHold = false;
      row.conflictRemoteJson = null;
      row.conflictBaselinePageNum = null;
      row.conflictBaselineXpath = null;
      row.conflictBaselineUpdatedAt = null;
    });
  }
  return withNativeWrite(false, async (db) => {
    if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
      return false;
    }
    const result = await db.run(
      `UPDATE sync_queue
        SET conflict_hold=0, conflict_remote_json=NULL,
          conflict_baseline_page_num=NULL, conflict_baseline_xpath=NULL,
          conflict_baseline_updated_at=NULL
        WHERE book_id=? AND updated_at=? AND revision=?`,
      [bookId, expectedUpdatedAt, expectedRevision],
    );
    return (result.changes?.changes ?? 0) > 0;
  });
}

export async function markSyncFailure(
  bookId: string,
  error: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
  expectedEpoch?: { serverId: string; epoch: SyncStorageEpoch },
  descriptor?: MessageDescriptor,
): Promise<void> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch)) {
    return;
  }
  const errorKey = descriptor?.key ?? null;
  const errorParams = descriptor?.params ? JSON.stringify(descriptor.params) : null;
  if (!Capacitor.isNativePlatform()) {
    updateBrowserReadingStateSlice((state) => {
      const row = state.syncQueue[bookId];
      if (row?.revision !== expectedRevision || row.updatedAt !== expectedUpdatedAt) return false;
      row.attemptCount += 1;
      row.lastAttemptAt = new Date().toISOString();
      row.lastError = error.slice(0, 240);
      row.lastErrorKey = errorKey;
      row.lastErrorParams = errorParams;
    });
    return;
  }
  await runNativeWriteStatement(
    `UPDATE sync_queue SET attempt_count=attempt_count+1,last_attempt_at=?,last_error=?,last_error_key=?,last_error_params=?
    WHERE book_id=? AND updated_at=? AND revision=?`,
    [
      new Date().toISOString(),
      error.slice(0, 240),
      errorKey,
      errorParams,
      bookId,
      expectedUpdatedAt,
      expectedRevision,
    ],
    () => !expectedEpoch || isSyncStorageEpochCurrent(expectedEpoch.serverId, expectedEpoch.epoch),
  );
}

export async function removeDownloads(bookIds: readonly string[]): Promise<void> {
  if (bookIds.length === 0) return;
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetIds = new Set(
        bookIds.map((bookId) =>
          state.books.some((item) => item.id === bookId) ? bookId : resolveRemappedBookId(bookId),
        ),
      );
      state.books = state.books.flatMap((book) => {
        if (!targetIds.has(book.id)) return [book];
        const updated: BookRecord = {
          ...book,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: book.remoteFileSize ?? null,
          downloadedBytes: null,
          downloadedPages: null,
          downloadOutdated: false,
        };
        if (updated.remoteAvailable === false && !hasBrowserLocalData(state, updated)) {
          for (const prefix of READER_PREFERENCE_PREFIXES) {
            delete state.preferences[`${prefix}${updated.id}`];
          }
          return [];
        }
        return [{ ...updated, hasLocalData: hasBrowserLocalData(state, updated) }];
      });
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const effectiveIds = new Set<string>();
    for (const bookId of bookIds) {
      effectiveIds.add(await resolveNativeRemappedBookId(db, bookId));
    }
    const schema = await queryIdentityMigrationSchema(db);
    const effectiveRetainedCondition = buildRetainedBookCondition(schema);
    const tasks: capTask[] = [];
    for (const effectiveId of effectiveIds) {
      tasks.push(
        {
          statement: `UPDATE books SET
            download_path=NULL,
            download_status='none',
            file_size=remote_file_size,
            downloaded_bytes=NULL,
            downloaded_pages=NULL
          WHERE id=?`,
          values: [effectiveId],
        },
        {
          statement: `DELETE FROM preferences WHERE key IN (
            'readerBookmarks:' || ?,
            'readerAnnotations:' || ?,
            'readerHistory:' || ?,
            'readerReturnStack:' || ?
          ) AND EXISTS (
            SELECT 1 FROM books WHERE id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          )`,
          values: [effectiveId, effectiveId, effectiveId, effectiveId, effectiveId],
        },
        {
          statement: `DELETE FROM books WHERE id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}`,
          values: [effectiveId],
        },
      );
    }
    if (tasks.length > 0) await runNativeStatementSet(db, tasks);
  });
}

export async function removeDownload(bookId: string): Promise<void> {
  return removeDownloads([bookId]);
}

function isTransientSqliteLockError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const errcode = (error as { errcode?: unknown }).errcode;
    if (errcode === 5 || errcode === 6 || errcode === 261 || errcode === 262) return true;
  }
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /sqlite_busy|sqlite_locked|sqlite\s+busy|database(?:\s+table)?\s+is\s+locked/i.test(text);
}

function resolvePreferenceWaitersThrough(generation: number, maxRevision: number): void {
  for (let index = preferenceWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = preferenceWaiters[index]!;
    if (waiter.generation === generation && waiter.revision <= maxRevision) {
      preferenceWaiters.splice(index, 1);
      waiter.resolve();
    }
  }
}

function rejectPreferenceWaitersForEntries(
  generation: number,
  failedEntries: readonly Pick<PendingPreferenceEntry, 'minRevision' | 'revision'>[],
  error: unknown,
): void {
  if (failedEntries.length === 0) return;
  for (let index = preferenceWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = preferenceWaiters[index]!;
    if (waiter.generation !== generation) continue;
    const overlapsFailedEntry = failedEntries.some(
      (entry) => waiter.minRevision <= entry.revision && waiter.revision >= entry.minRevision,
    );
    if (overlapsFailedEntry) {
      preferenceWaiters.splice(index, 1);
      waiter.reject(error);
    }
  }
}

function failPreferenceBatch(
  generation: number,
  snapshot: ReadonlyMap<string, PendingPreferenceEntry>,
  error: unknown,
): void {
  const failedEntries: Array<Pick<PendingPreferenceEntry, 'minRevision' | 'revision'>> = [];
  for (const [key, entry] of snapshot) {
    failedEntries.push({ minRevision: entry.minRevision, revision: entry.revision });
    if (pendingNativePreferences.get(key)?.revision === entry.revision) {
      pendingNativePreferences.delete(key);
    }
  }
  rejectPreferenceWaitersForEntries(generation, failedEntries, error);
  if (pendingNativePreferences.size > 0) {
    scheduleNativePreferenceFlush(generation);
  }
}

function handlePreferenceBatchFailure(
  generation: number,
  snapshot: ReadonlyMap<string, PendingPreferenceEntry>,
  error: unknown,
): void {
  if (generation !== databaseResetGeneration) return;
  if (!isTransientSqliteLockError(error)) {
    failPreferenceBatch(generation, snapshot, error);
    return;
  }

  let minRetryIndex = Infinity;
  const exhaustedEntries: Array<Pick<PendingPreferenceEntry, 'minRevision' | 'revision'>> = [];
  for (const [key, entry] of snapshot) {
    const nextRetryIndex = entry.retryCount;
    const current = pendingNativePreferences.get(key);
    if (PREFERENCE_RETRY_DELAYS_MS[nextRetryIndex] === undefined) {
      exhaustedEntries.push({ minRevision: entry.minRevision, revision: entry.revision });
      if (current?.revision === entry.revision) {
        pendingNativePreferences.delete(key);
      }
      continue;
    }
    if (current?.revision === entry.revision) {
      current.retryCount = nextRetryIndex + 1;
      if (nextRetryIndex < minRetryIndex) {
        minRetryIndex = nextRetryIndex;
      }
    }
  }

  rejectPreferenceWaitersForEntries(generation, exhaustedEntries, error);

  if (pendingNativePreferences.size === 0 || scheduledPreferenceFlushGeneration === generation) {
    return;
  }

  for (const [key, entry] of pendingNativePreferences) {
    if (snapshot.get(key)?.revision !== entry.revision) {
      scheduleNativePreferenceFlush(generation);
      return;
    }
  }

  if (!Number.isFinite(minRetryIndex)) {
    scheduleNativePreferenceFlush(generation);
    return;
  }

  const delayMs = PREFERENCE_RETRY_DELAYS_MS[minRetryIndex]!;
  if (preferenceRetryTimer !== null) {
    clearTimeout(preferenceRetryTimer);
  }
  preferenceRetryTimer = setTimeout(() => {
    preferenceRetryTimer = null;
    if (generation !== databaseResetGeneration || pendingNativePreferences.size === 0) return;
    scheduleNativePreferenceFlush(generation);
  }, delayMs);
}

function matchReaderPreferenceKey(
  key: string,
): { prefix: ReaderPreferencePrefix; bookId: string } | null {
  for (const prefix of READER_PREFERENCE_PREFIXES) {
    if (key.startsWith(prefix)) {
      const bookId = key.slice(prefix.length);
      if (bookId) return { prefix, bookId };
    }
  }
  return null;
}

function matchStudyPreferenceKey(key: string) {
  const match = matchReaderPreferenceKey(key);
  return match && match.prefix !== 'readerReturnStack:'
    ? { prefix: match.prefix, bookId: match.bookId }
    : null;
}

function enqueuePreferenceFlushOnConnection(db: SQLiteDBConnection, generation: number): void {
  void enqueueNativeWrite(async () => {
    if (scheduledPreferenceFlushGeneration === generation) {
      scheduledPreferenceFlushGeneration = null;
    }
    if (generation !== databaseResetGeneration || pendingNativePreferences.size === 0) {
      return;
    }
    if (
      resetting ||
      retiredConnections.has(db) ||
      connection !== db ||
      connectionGeneration !== generation
    ) {
      scheduleNativePreferenceFlush(generation);
      return;
    }
    const snapshot = new Map<string, PendingPreferenceEntry>();
    for (const [key, entry] of pendingNativePreferences) {
      snapshot.set(key, { ...entry });
    }
    let batchMaxRevision = preferenceFlushedRevision;
    for (const entry of snapshot.values()) {
      if (entry.revision > batchMaxRevision) batchMaxRevision = entry.revision;
    }
    const now = new Date().toISOString();
    try {
      const batchValues = new Map<string, string>();
      const previousValues = new Map<string, string | undefined>();
      const hasStudyPreference = [...snapshot.keys()].some((key) => matchStudyPreferenceKey(key));
      const studyStorageEnabled =
        hasStudyPreference &&
        ((await db.getVersion()).version ?? 0) >= STUDY_STORAGE_MIGRATION_VERSION;
      for (const [key, entry] of snapshot) {
        const parsed = recentLineageRemaps.size > 0 ? matchAnyReaderBookPreferenceKey(key) : null;
        let resolvedKey = key;
        if (parsed && resolveRemappedBookId(parsed.bookId) !== parsed.bookId) {
          const effectiveId = await resolveNativeRemappedBookId(db, parsed.bookId);
          if (effectiveId !== parsed.bookId) {
            const targetKey = `${parsed.prefix}${effectiveId}`;
            if (!previousValues.has(targetKey)) {
              const targetRows = await db.query('SELECT value FROM preferences WHERE key=?', [
                targetKey,
              ]);
              const storedValue = targetRows.values?.[0]?.value;
              previousValues.set(
                targetKey,
                typeof storedValue === 'string' ? storedValue : undefined,
              );
            }
            resolvedKey = targetKey;
            const existingTarget = batchValues.get(targetKey) ?? previousValues.get(targetKey);
            const merged =
              mergeAnyReaderPreferenceValue(parsed.prefix, existingTarget, entry.value) ??
              entry.value;
            batchValues.set(targetKey, merged);
            continue;
          }
        }
        if (
          studyStorageEnabled &&
          matchStudyPreferenceKey(resolvedKey) &&
          !previousValues.has(resolvedKey)
        ) {
          const existingRows = await db.query('SELECT value FROM preferences WHERE key=?', [
            resolvedKey,
          ]);
          const storedValue = existingRows.values?.[0]?.value;
          previousValues.set(
            resolvedKey,
            typeof storedValue === 'string' ? storedValue : undefined,
          );
        }
        const existing = batchValues.get(key);
        if (existing !== undefined && parsed) {
          batchValues.set(
            resolvedKey,
            mergeAnyReaderPreferenceValue(parsed.prefix, existing, entry.value) ?? entry.value,
          );
        } else {
          batchValues.set(resolvedKey, entry.value);
        }
      }
      if (hasStudyPreference) {
        await backfillMissingNativeNoteMeta(db, batchValues);
      }
      if (generation !== databaseResetGeneration) {
        return;
      }
      if (
        resetting ||
        retiredConnections.has(db) ||
        connection !== db ||
        connectionGeneration !== generation
      ) {
        if (pendingNativePreferences.size > 0) {
          scheduleNativePreferenceFlush(generation);
        }
        return;
      }
      const preferenceTask: capTask = {
        statement: `INSERT INTO preferences (key,value,updated_at)
          VALUES ${Array.from(batchValues, () => '(?,?,?)').join(', ')}
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        values: Array.from(batchValues, ([key, value]) => [key, value, now]).flat(),
      };
      if (studyStorageEnabled) {
        const studyUpdates = await filterExistingBookStudyUpdates(db, batchValues);
        if (generation !== databaseResetGeneration) {
          return;
        }
        if (
          resetting ||
          retiredConnections.has(db) ||
          connection !== db ||
          connectionGeneration !== generation
        ) {
          if (pendingNativePreferences.size > 0) {
            scheduleNativePreferenceFlush(generation);
          }
          return;
        }
        const studyTasks =
          studyUpdates.size > 0
            ? buildReaderStudyPreferenceTasks(studyUpdates, previousValues, now)
            : [];
        await runNativeStatementSet(db, [preferenceTask, ...studyTasks]);
      } else {
        await db.run(preferenceTask.statement, preferenceTask.values);
      }
      if (
        resetting ||
        retiredConnections.has(db) ||
        connection !== db ||
        connectionGeneration !== generation ||
        generation !== databaseResetGeneration
      ) {
        return;
      }
      for (const [key, entry] of snapshot) {
        if (pendingNativePreferences.get(key)?.revision === entry.revision) {
          pendingNativePreferences.delete(key);
        }
      }
      preferenceFlushedRevision = Math.max(preferenceFlushedRevision, batchMaxRevision);
      mirrorBootThemePreferences(batchValues);
      resolvePreferenceWaitersThrough(generation, preferenceFlushedRevision);
    } catch (error) {
      handlePreferenceBatchFailure(generation, snapshot, error);
    }
  });
}

function snapshotPendingPreferences(): Map<string, PendingPreferenceEntry> {
  const snapshot = new Map<string, PendingPreferenceEntry>();
  for (const [key, entry] of pendingNativePreferences) {
    snapshot.set(key, { ...entry });
  }
  return snapshot;
}

function scheduleNativePreferenceFlush(generation: number): void {
  if (
    generation !== databaseResetGeneration ||
    scheduledPreferenceFlushGeneration === generation ||
    pendingNativePreferences.size === 0
  ) {
    return;
  }
  scheduledPreferenceFlushGeneration = generation;
  if (!resetting && connection && connectionGeneration === generation) {
    enqueuePreferenceFlushOnConnection(connection, generation);
    return;
  }
  void (async () => {
    let snapshot = snapshotPendingPreferences();
    try {
      while (true) {
        if (generation !== databaseResetGeneration) return;
        if (resetting) {
          await resetting;
          continue;
        }
        if (connection && connectionGeneration === generation) {
          enqueuePreferenceFlushOnConnection(connection, generation);
          return;
        }
        snapshot = snapshotPendingPreferences();
        const db = await startOpeningDatabase();
        if (generation !== databaseResetGeneration) return;
        if (!resetting && db && connection === db && connectionGeneration === generation) {
          enqueuePreferenceFlushOnConnection(db, generation);
          return;
        }
      }
    } catch (error: unknown) {
      if (generation !== databaseResetGeneration) return;
      if (scheduledPreferenceFlushGeneration === generation) {
        scheduledPreferenceFlushGeneration = null;
      }
      handlePreferenceBatchFailure(generation, snapshot, error);
    }
  })();
}

export async function getPreferences(keys: readonly string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  if (!Capacitor.isNativePlatform()) {
    const { preferences } = readBrowserReadingStateSlice();
    const values = new Map<string, string>();
    for (const key of keys) {
      const value = preferences[key];
      if (typeof value === 'string') values.set(key, value);
    }
    return values;
  }
  const db = await openDatabase();
  const readGeneration = connectionGeneration;
  const result = await executeNativeQuery(
    db,
    `SELECT key, value FROM preferences WHERE key IN (${keys.map(() => '?').join(', ')})`,
    [...keys],
  );
  const values = new Map((result.values ?? []).map((row) => [String(row.key), String(row.value)]));
  await mergeNativeStudyPreferences(db, values, keys);
  if (
    !resetting &&
    connection === db &&
    connectionGeneration === readGeneration &&
    databaseResetGeneration === readGeneration
  ) {
    for (const key of keys) {
      const pending = pendingNativePreferences.get(key);
      if (pending !== undefined) {
        values.set(key, pending.value);
      }
    }
  }
  return values;
}

function nextPrefixUpperBound(prefix: string): string | null {
  const codePoints = Array.from(prefix, (char) => char.codePointAt(0)!);
  while (codePoints.length > 0) {
    const last = codePoints.pop()!;
    if (last >= 0x10ffff) continue;
    const next = last === 0xd7ff ? 0xe000 : last + 1;
    codePoints.push(next);
    return String.fromCodePoint(...codePoints);
  }
  return null;
}

function normalizePrefixes(prefixes: readonly string[]): string[] {
  const unique: string[] = [];
  for (const prefix of prefixes) {
    if (!unique.includes(prefix)) unique.push(prefix);
  }
  return unique.filter(
    (prefix, index) =>
      !unique.some((other, otherIndex) => otherIndex !== index && prefix.startsWith(other)),
  );
}

function buildPrefixRangeFilter(
  column: 'key' | 'book_id',
  rawPrefixes: readonly string[],
): { clause: string | null; params: string[] } {
  const prefixes = normalizePrefixes(rawPrefixes);
  if (prefixes.length === 0 || prefixes.includes('')) {
    return { clause: null, params: [] };
  }
  const parts: string[] = [];
  const params: string[] = [];
  for (const prefix of prefixes) {
    const upper = nextPrefixUpperBound(prefix);
    if (upper === null) {
      parts.push(`(${column} >= ?)`);
      params.push(prefix);
    } else {
      parts.push(`(${column} >= ? AND ${column} < ?)`);
      params.push(prefix, upper);
    }
  }
  const clause = parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`;
  return { clause, params };
}

function collectStudyBookIdPrefixes(
  target: 'readerAnnotations:' | 'readerBookmarks:',
  prefixes: readonly string[],
): string[] {
  const matched: string[] = [];
  for (const prefix of prefixes) {
    if (target.startsWith(prefix)) {
      matched.push('');
    } else if (prefix.startsWith(target)) {
      matched.push(prefix.slice(target.length));
    }
  }
  return matched;
}

async function mergeStudyTableFallbackByPrefix(
  db: Pick<SQLiteDBConnection, 'getVersion'>,
  values: Map<string, string>,
  prefixes: readonly string[],
  query: (statement: string, values?: unknown[]) => Promise<DBSQLiteValues>,
): Promise<void> {
  let dbVersion: number;
  try {
    dbVersion = (await db.getVersion()).version ?? 0;
    if (dbVersion < STUDY_STORAGE_MIGRATION_VERSION) return;
  } catch {
    return;
  }
  const hasV17Columns = dbVersion >= V17_MIGRATION_VERSION;
  const queries: Array<{
    prefix: 'readerAnnotations:' | 'readerBookmarks:';
    table: 'annotations' | 'bookmarks';
    statement: string;
    params: string[];
  }> = [];
  const annotationBookPrefixes = collectStudyBookIdPrefixes('readerAnnotations:', prefixes);
  if (annotationBookPrefixes.length > 0) {
    const { clause, params } = buildPrefixRangeFilter('book_id', annotationBookPrefixes);
    const whereParts = [
      ...(clause ? [clause] : []),
      "sync_state != 'pending_delete'",
      "NOT EXISTS (SELECT 1 FROM preferences WHERE preferences.key = 'readerAnnotations:' || annotations.book_id)",
    ];
    queries.push({
      prefix: 'readerAnnotations:',
      table: 'annotations',
      statement: `SELECT id, book_id, cfi, href, percentage, excerpt, note, created_at, updated_at,
        chapter_title FROM annotations WHERE ${whereParts.join(' AND ')} ORDER BY rowid`,
      params,
    });
  }
  const bookmarkBookPrefixes = collectStudyBookIdPrefixes('readerBookmarks:', prefixes);
  if (bookmarkBookPrefixes.length > 0) {
    const { clause, params } = buildPrefixRangeFilter('book_id', bookmarkBookPrefixes);
    const whereParts = [
      ...(clause ? [clause] : []),
      "sync_state != 'pending_delete'",
      "NOT EXISTS (SELECT 1 FROM preferences WHERE preferences.key = 'readerBookmarks:' || bookmarks.book_id)",
    ];
    queries.push({
      prefix: 'readerBookmarks:',
      table: 'bookmarks',
      statement: hasV17Columns
        ? `SELECT id, book_id, cfi, href, percentage, label, chapter_title, excerpt, saved_at,
            updated_at FROM bookmarks WHERE ${whereParts.join(' AND ')} ORDER BY rowid`
        : `SELECT id, book_id, cfi, href, percentage, label, excerpt, saved_at, updated_at
            FROM bookmarks WHERE ${whereParts.join(' AND ')} ORDER BY rowid`,
      params,
    });
  }
  if (queries.length === 0) return;

  const results = await Promise.all(
    queries.map(async ({ prefix, table, statement, params }) => {
      try {
        const result = params.length > 0 ? await query(statement, params) : await query(statement);
        return { prefix, rows: (result.values ?? []) as Record<string, unknown>[] };
      } catch (error) {
        if (isMissingTableError(error, table) || isMissingTableError(error, 'preferences')) {
          return { prefix, rows: [] };
        }
        throw error;
      }
    }),
  );
  for (const { prefix, rows } of results) {
    const groupedByBookId = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const bookId = String(row.book_id);
      const key = `${prefix}${bookId}`;
      if (values.has(key) || !prefixes.some((candidate) => key.startsWith(candidate))) continue;
      const bucket = groupedByBookId.get(bookId) ?? [];
      bucket.push(row);
      groupedByBookId.set(bookId, bucket);
    }
    for (const [bookId, rowsForBook] of groupedByBookId) {
      const key = `${prefix}${bookId}`;
      if (!values.has(key)) {
        const rawValue = preferenceRowsToRawValue(prefix, bookId, rowsForBook);
        if (rawValue !== undefined) values.set(key, rawValue);
      }
    }
  }
}

export async function queryPreferencesByPrefixOnConnection(
  db: Pick<SQLiteDBConnection, 'getVersion' | 'query'>,
  prefixes: readonly string[],
  useQueue = false,
): Promise<Map<string, string>> {
  if (prefixes.length === 0) return new Map();
  const query = (statement: string, values?: unknown[]) =>
    useQueue
      ? executeNativeQuery(db as SQLiteDBConnection, statement, values)
      : values === undefined
        ? db.query(statement)
        : db.query(statement, values);
  const normalized = normalizePrefixes(prefixes);
  const values = new Map<string, string>();
  if (normalized.includes('')) {
    const result = await query('SELECT key, value FROM preferences');
    for (const row of result.values ?? []) {
      values.set(String(row.key), String(row.value));
    }
  } else {
    for (const chunk of chunkValues(normalized, 200)) {
      const { clause, params } = buildPrefixRangeFilter('key', chunk);
      const result = clause
        ? await query(`SELECT key, value FROM preferences WHERE ${clause}`, params)
        : await query('SELECT key, value FROM preferences');
      for (const row of result.values ?? []) {
        values.set(String(row.key), String(row.value));
      }
    }
  }
  await mergeStudyTableFallbackByPrefix(db, values, normalized, query);
  return values;
}

export async function getPreferencesByPrefix(
  prefixes: readonly string[],
): Promise<Map<string, string>> {
  if (prefixes.length === 0) return new Map();
  if (!Capacitor.isNativePlatform()) {
    const { preferences } = readBrowserReadingStateSlice();
    return new Map(
      Object.entries(preferences).filter(
        ([key, value]) =>
          typeof value === 'string' && prefixes.some((prefix) => key.startsWith(prefix)),
      ),
    );
  }
  const db = await openDatabase();
  const readGeneration = connectionGeneration;
  const values = await queryPreferencesByPrefixOnConnection(db, prefixes, true);
  if (
    resetting ||
    connection !== db ||
    connectionGeneration !== readGeneration ||
    databaseResetGeneration !== readGeneration
  ) {
    return new Map();
  }
  for (const [key, pending] of pendingNativePreferences) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) values.set(key, pending.value);
  }
  return values;
}

export interface RestoredBackupBookSummary {
  bookId: string;
  title: string;
  author: string | null;
  series: string | null;
  fileName?: string | null;
  noteCount: number;
  readingPercentage?: number | null;
  chapterLabel?: string | null;
  restoredPosition: boolean;
  staged: boolean;
}

export interface RestoreReadingNotesBackupResult {
  matchedBookCount: number;
  stagedBookCount: number;
  skippedBookCount: number;
  restoredPositionCount?: number;
  restoredBooks?: RestoredBackupBookSummary[];
}

export interface RestoreReadingNotesBackupOptions extends RemapReadingNotesBackupOptions {
  includeSummary?: boolean;
}

let notesBackupModulePromise: Promise<typeof NotesBackupModule> | null = null;

function loadNotesBackupModule(): Promise<typeof NotesBackupModule> {
  if (!notesBackupModulePromise) {
    const loading = import('../reader/notes-backup').catch((error: unknown) => {
      if (notesBackupModulePromise === loading) notesBackupModulePromise = null;
      throw error;
    });
    notesBackupModulePromise = loading;
  }
  return notesBackupModulePromise;
}

export interface RestoreReadingNotesBackupOptions extends RemapReadingNotesBackupOptions {
  catalogBooks?: readonly CatalogNotesBook[] | undefined;
  onMatchedBookIds?: ((bookIds: readonly string[]) => void) | undefined;
  includeSummary?: boolean;
}

function partitionRestoredNotesBooks(
  remappedBackup: ReadingNotesBackup,
  existingPreferences: ReadonlyMap<string, string>,
  activeBookIds: ReadonlySet<string>,
  hasSavedNotes: typeof NotesBackupModule.hasSavedNotesInPreferences,
  restoredPositionBookIds: ReadonlySet<string>,
): {
  matchedBookCount: number;
  stagedBookCount: number;
  matchedBookIds: string[];
  restoredBooks: RestoredBackupBookSummary[];
} {
  let matchedBookCount = 0;
  let stagedBookCount = 0;
  const matchedBookIds: string[] = [];
  const restoredBooks: RestoredBackupBookSummary[] = [];
  for (const book of remappedBackup.books) {
    const isActive = activeBookIds.has(book.bookId);
    const hasNotes =
      book.bookmarks.length > 0 ||
      book.annotations.length > 0 ||
      hasSavedNotes(existingPreferences, book.bookId);
    const hasActiveReadingState = isActive && book.readingState !== undefined;
    if (!hasNotes && !hasActiveReadingState) {
      continue;
    }
    const restoredPosition = restoredPositionBookIds.has(book.bookId);
    if (isActive) {
      matchedBookCount += 1;
      matchedBookIds.push(book.bookId);
    } else {
      stagedBookCount += 1;
    }
    restoredBooks.push({
      bookId: book.bookId,
      title: book.title,
      author: book.author,
      series: book.series,
      ...(book.fileName ? { fileName: book.fileName } : {}),
      noteCount: book.bookmarks.length + book.annotations.length,
      ...(restoredPosition && book.readingState
        ? {
            readingPercentage: book.readingState.percentage,
            chapterLabel: book.readingState.chapterLabel ?? null,
          }
        : {}),
      restoredPosition,
      staged: !isActive,
    });
  }
  return { matchedBookCount, stagedBookCount, matchedBookIds, restoredBooks };
}

async function backfillMissingNativeNoteMeta(
  db: Pick<SQLiteDBConnection, 'query'>,
  batchValues: Map<string, string>,
): Promise<void> {
  const candidateBookIds = new Set<string>();
  for (const [key, value] of batchValues) {
    if (!hasNonEmptyReaderPreferenceValue(value)) continue;
    if (key.startsWith('readerBookmarks:')) {
      const bookId = key.slice('readerBookmarks:'.length);
      if (bookId && !batchValues.has(`${NOTE_META_PREFERENCE_PREFIX}${bookId}`)) {
        candidateBookIds.add(bookId);
      }
    } else if (key.startsWith('readerAnnotations:')) {
      const bookId = key.slice('readerAnnotations:'.length);
      if (bookId && !batchValues.has(`${NOTE_META_PREFERENCE_PREFIX}${bookId}`)) {
        candidateBookIds.add(bookId);
      }
    }
  }
  if (candidateBookIds.size === 0) return;

  const missingBookIds: string[] = [];
  const existingNoteMetaByBookId = new Map<string, string>();
  const bookIds = [...candidateBookIds];
  for (let offset = 0; offset < bookIds.length; offset += 500) {
    const chunk = bookIds.slice(offset, offset + 500);
    const metaKeys = chunk.map((bookId) => `${NOTE_META_PREFERENCE_PREFIX}${bookId}`);
    try {
      const prefRows = await db.query(
        `SELECT key, value FROM preferences WHERE key IN (${metaKeys.map(() => '?').join(', ')})`,
        metaKeys,
      );
      for (const row of (prefRows.values ?? []) as Record<string, unknown>[]) {
        const key = typeof row.key === 'string' ? row.key : '';
        const value = typeof row.value === 'string' ? row.value : '';
        if (key.startsWith(NOTE_META_PREFERENCE_PREFIX) && value) {
          existingNoteMetaByBookId.set(key.slice(NOTE_META_PREFERENCE_PREFIX.length), value);
        }
      }
    } catch {
      return;
    }
    for (const bookId of chunk) {
      if (!existingNoteMetaByBookId.has(bookId)) {
        missingBookIds.push(bookId);
      }
    }
  }
  if (missingBookIds.length === 0) return;

  for (let offset = 0; offset < missingBookIds.length; offset += 500) {
    const chunk = missingBookIds.slice(offset, offset + 500);
    try {
      const result = await db.query(
        `SELECT id, title, author, series, chapter_key, library_id, series_id, chapter_id, file_id FROM books WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      );
      for (const row of (result.values ?? []) as Record<string, unknown>[]) {
        const id = typeof row.id === 'string' ? row.id : '';
        const title = typeof row.title === 'string' ? row.title.trim() : '';
        if (!id || !title) continue;
        const incoming = serializeCatalogBookNoteMeta({
          title,
          author: typeof row.author === 'string' && row.author.trim() ? row.author.trim() : null,
          series: typeof row.series === 'string' && row.series.trim() ? row.series.trim() : null,
          chapterKey:
            typeof row.chapter_key === 'string' && row.chapter_key.trim()
              ? row.chapter_key.trim()
              : null,
          libraryId: typeof row.library_id === 'number' ? row.library_id : Number(row.library_id),
          seriesId: typeof row.series_id === 'number' ? row.series_id : Number(row.series_id),
          chapterId: typeof row.chapter_id === 'number' ? row.chapter_id : Number(row.chapter_id),
          fileId:
            row.file_id == null
              ? null
              : typeof row.file_id === 'number'
                ? row.file_id
                : Number(row.file_id),
        });
        const merged = mergeNoteMetaPreferenceValue(existingNoteMetaByBookId.get(id), incoming);
        if (merged) {
          batchValues.set(`${NOTE_META_PREFERENCE_PREFIX}${id}`, merged);
        }
      }
    } catch (error) {
      if (isMissingTableError(error, 'books')) return;
      throw error;
    }
  }
}

async function filterExistingBookStudyUpdates(
  db: Pick<SQLiteDBConnection, 'query'>,
  updates: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const candidateBookIds = new Set<string>();
  for (const key of updates.keys()) {
    const matched = matchStudyPreferenceKey(key);
    if (matched) candidateBookIds.add(matched.bookId);
  }
  if (candidateBookIds.size === 0) return new Map();

  const existingBookIds = new Set<string>();
  const bookIds = [...candidateBookIds];
  for (let offset = 0; offset < bookIds.length; offset += 500) {
    const chunk = bookIds.slice(offset, offset + 500);
    try {
      const result = await db.query(
        `SELECT id FROM books WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      );
      for (const row of (result.values ?? []) as Record<string, unknown>[]) {
        existingBookIds.add(String(row.id));
      }
    } catch (error) {
      if (isMissingTableError(error, 'books')) return new Map();
      throw error;
    }
  }
  if (existingBookIds.size === 0) return new Map();

  const studyUpdates = new Map<string, string>();
  for (const [key, value] of updates) {
    const matched = matchStudyPreferenceKey(key);
    if (matched && existingBookIds.has(matched.bookId)) {
      studyUpdates.set(key, value);
    }
  }
  return studyUpdates;
}

function collectBrowserPreferencesByPrefix(
  preferences: Readonly<Record<string, unknown>>,
  prefixes: readonly string[],
): Map<string, string> {
  const existing = new Map<string, string>();
  for (const [key, value] of Object.entries(preferences)) {
    if (typeof value === 'string' && prefixes.some((prefix) => key.startsWith(prefix))) {
      existing.set(key, value);
    }
  }
  return existing;
}

type NativeNotesBackupPrepareResult<TResult, TContext> =
  { kind: 'earlyReturn'; result: TResult } | { kind: 'ready'; context: TContext };

interface NativeNotesBackupPlan<TResult> {
  updates: Map<string, string>;
  extraTasks?: NativeStatementUnit[];
  result: TResult;
  afterCommit?: () => void;
}

interface NativeNotesBackupRestoreHooks<TResult, TContext> {
  abortedResult: TResult;
  serverPrefixes: readonly string[];
  shouldCommit: () => boolean;
  prepareContext?: (
    db: SQLiteDBConnection,
    isEpochActive: () => boolean,
  ) =>
    | Promise<NativeNotesBackupPrepareResult<TResult, TContext>>
    | NativeNotesBackupPrepareResult<TResult, TContext>;
  buildPlan: (
    db: SQLiteDBConnection,
    existing: Map<string, string>,
    context: TContext,
    isEpochActive: () => boolean,
  ) => Promise<NativeNotesBackupPlan<TResult> | null> | NativeNotesBackupPlan<TResult> | null;
  buildStudyTasks: (
    db: SQLiteDBConnection,
    updates: ReadonlyMap<string, string>,
    previousStoredValues: ReadonlyMap<string, string>,
    now: string,
    context: TContext,
  ) => Promise<capTask[]> | capTask[];
}

async function restoreReadingNotesBackupNative<TResult, TContext = undefined>(
  hooks: NativeNotesBackupRestoreHooks<TResult, TContext>,
): Promise<TResult> {
  const {
    abortedResult,
    serverPrefixes,
    shouldCommit,
    prepareContext,
    buildPlan,
    buildStudyTasks,
  } = hooks;

  return withNativeWrite(abortedResult, async (db, targetEpoch) => {
    const isEpochActive = () =>
      shouldCommit() &&
      !resetting &&
      !retiredConnections.has(db) &&
      databaseResetGeneration === targetEpoch &&
      connection === db &&
      connectionGeneration === targetEpoch;
    if (!isEpochActive()) return abortedResult;

    let context = undefined as TContext;
    if (prepareContext) {
      const prepared = await prepareContext(db, isEpochActive);
      if (!isEpochActive()) return abortedResult;
      if (prepared.kind === 'earlyReturn') return prepared.result;
      context = prepared.context;
    }

    const existing = await queryPreferencesByPrefixOnConnection(db, serverPrefixes, false);
    if (!isEpochActive()) return abortedResult;

    const previousStoredValues = new Map(existing);
    const pendingSnapshot = new Map<string, number>();
    for (const [key, entry] of pendingNativePreferences) {
      if (!serverPrefixes.some((prefix) => key.startsWith(prefix))) continue;
      const matched = matchAnyReaderBookPreferenceKey(key);
      const storedValue = existing.get(key);
      existing.set(
        key,
        matched && storedValue !== undefined
          ? (mergeAnyReaderPreferenceValue(matched.prefix, storedValue, entry.value) ?? entry.value)
          : entry.value,
      );
      pendingSnapshot.set(key, entry.revision);
    }

    const plan = await buildPlan(db, existing, context, isEpochActive);
    if (!plan || !isEpochActive()) return abortedResult;
    const { updates, extraTasks = [], result, afterCommit } = plan;
    if (updates.size === 0 && extraTasks.length === 0) {
      afterCommit?.();
      return result;
    }

    const now = new Date().toISOString();
    const preferenceTasks: capTask[] = [];
    const updateEntries = [...updates];
    for (let offset = 0; offset < updateEntries.length; offset += 200) {
      const chunk = updateEntries.slice(offset, offset + 200);
      preferenceTasks.push({
        statement: `INSERT INTO preferences (key,value,updated_at)
          VALUES ${chunk.map(() => '(?,?,?)').join(', ')}
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        values: chunk.map(([key, value]) => [key, value, now]).flat(),
      });
    }

    const studyStorageEnabled =
      ((await db.getVersion()).version ?? 0) >= STUDY_STORAGE_MIGRATION_VERSION;
    if (!isEpochActive()) return abortedResult;
    const studyTasks =
      studyStorageEnabled && updates.size > 0
        ? await buildStudyTasks(db, updates, previousStoredValues, now, context)
        : [];
    if (!isEpochActive()) return abortedResult;

    if (
      !(await runChunkedNativeStatementSet(
        db,
        [...preferenceTasks, ...studyTasks, ...extraTasks],
        isEpochActive,
      ))
    ) {
      return abortedResult;
    }

    for (const [key, updatedValue] of updates) {
      const snapshotRevision = pendingSnapshot.get(key);
      const currentPending = pendingNativePreferences.get(key);
      if (
        snapshotRevision !== undefined &&
        currentPending &&
        currentPending.revision === snapshotRevision
      ) {
        currentPending.value = updatedValue;
      }
    }
    afterCommit?.();
    return result;
  });
}

export async function restoreReadingNotesBackup(
  backup: ReadingNotesBackup,
  serverId: string,
  shouldCommit: () => boolean = () => true,
): Promise<number> {
  if (backup.books.length === 0 || !shouldCommit()) return 0;
  const { buildRestorePreferencesUpdate, filterReadingNotesBackupForServer } =
    await loadNotesBackupModule();
  const serverBackup = filterReadingNotesBackupForServer(backup, serverId);
  if (serverBackup.books.length === 0 || !shouldCommit()) return 0;
  const serverPrefixes = readingNotePreferencePrefixesForServer(serverId);
  if (!Capacitor.isNativePlatform()) {
    let restoredBookCount = 0;
    let activeSession = false;
    updateBrowserReadingStateSlice((state) => {
      if (!shouldCommit()) return false;
      activeSession = true;
      const existing = collectBrowserPreferencesByPrefix(state.preferences, serverPrefixes);
      const result = buildRestorePreferencesUpdate(serverBackup, existing);
      restoredBookCount = result.restoredBookCount;
      if (result.updates.size === 0) return false;
      for (const [key, value] of result.updates) state.preferences[key] = value;
    });
    return activeSession ? restoredBookCount : 0;
  }

  return restoreReadingNotesBackupNative<number>({
    abortedResult: 0,
    serverPrefixes,
    shouldCommit,
    buildPlan: (_db, existing) => {
      const { updates, restoredBookCount } = buildRestorePreferencesUpdate(serverBackup, existing);
      return { updates, result: restoredBookCount };
    },
    buildStudyTasks: async (db, updates, previousStoredValues, now) => {
      const studyUpdates = await filterExistingBookStudyUpdates(db, updates);
      return studyUpdates.size > 0
        ? buildReaderStudyPreferenceTasks(studyUpdates, previousStoredValues, now)
        : [];
    },
  });
}

export async function getStagedReadingNotes(serverId: string): Promise<StagedReadingNoteRecord[]> {
  if (!Capacitor.isNativePlatform()) {
    return Object.values(readBrowserState().stagedReadingNotes)
      .filter((row) => row.serverId === serverId)
      .sort(
        (a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.stagedId.localeCompare(b.stagedId),
      );
  }
  const db = await openDatabase();
  if (!db) return [];
  const { queryStagedReadingNotesOnConnection } = await loadStagedReadingNotesModule();
  return queryStagedReadingNotesOnConnection(
    (statement, values) => executeNativeQuery(db, statement, values),
    serverId,
    { parseStagedReadingNoteRecord, isMissingTableError },
  );
}

export async function restoreReadingNotesBackupForCatalog(
  backup: ReadingNotesBackup,
  serverId: string,
  shouldCommit: () => boolean = () => true,
  options?: RestoreReadingNotesBackupOptions,
): Promise<RestoreReadingNotesBackupResult> {
  const includeSummary = options?.includeSummary === true;
  const formatOutcome = (
    matchedBookCount: number,
    stagedBookCount: number,
    skippedBookCount: number,
    restoredPositionCount = 0,
    restoredBooks: RestoredBackupBookSummary[] = [],
  ): RestoreReadingNotesBackupResult => ({
    matchedBookCount,
    stagedBookCount,
    skippedBookCount,
    ...(includeSummary || restoredPositionCount > 0
      ? { restoredPositionCount, restoredBooks }
      : {}),
  });
  const emptyResult = formatOutcome(0, 0, 0);
  if (backup.books.length === 0 || !shouldCommit()) return emptyResult;
  const [notesBackupModule, stagedReadingNotesModule] = await Promise.all([
    loadNotesBackupModule(),
    loadStagedReadingNotesModule(),
  ]);
  const {
    buildRestorePreferencesUpdate,
    hasSavedNotesInPreferences,
    isStrictlyNewerTimestamp,
    remapReadingNotesBackupForCatalog,
  } = notesBackupModule;
  if (!shouldCommit()) return emptyResult;
  const serverPrefixes = readingNotePreferencePrefixesForServer(serverId);
  const bookIdPrefix = `${serverId}:`;
  const providedCatalogBooks =
    options?.catalogBooks && options.catalogBooks.length > 0 ? options.catalogBooks : null;
  if (!Capacitor.isNativePlatform()) {
    let outcome: RestoreReadingNotesBackupResult = emptyResult;
    let activeSession = false;
    let matchedBookIds: string[] = [];
    const hasSplitBooksStorage =
      typeof window !== 'undefined' &&
      window.localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY) !== null;
    const applyBrowserRestore = (
      state: Pick<
        BrowserDatabaseState,
        'preferences' | 'readingState' | 'syncQueue' | 'stagedReadingNotes'
      >,
      activeBooks: readonly CatalogNotesBook[],
    ): { readingChanged: boolean; stagedChanged: boolean } => {
      const activeBookIds = new Set(
        activeBooks
          .filter((book) => !book.id.includes(':') || book.id.startsWith(bookIdPrefix))
          .map((book) => book.id),
      );
      const remapped = remapReadingNotesBackupForCatalog(backup, serverId, activeBooks, options);
      activeSession = true;
      const matchedBooks = remapped.backup.books.filter((book) => activeBookIds.has(book.bookId));
      const stagedEntries =
        remapped.stagedBooks ??
        remapped.backup.books.filter((book) => !activeBookIds.has(book.bookId));
      outcome = formatOutcome(0, 0, remapped.skippedBookCount);
      if (matchedBooks.length === 0 && stagedEntries.length === 0) {
        return { readingChanged: false, stagedChanged: false };
      }
      const existing = collectBrowserPreferencesByPrefix(state.preferences, serverPrefixes);
      const matchedBackup: ReadingNotesBackup = { ...remapped.backup, books: matchedBooks };
      const result = buildRestorePreferencesUpdate(matchedBackup, existing);
      const readingStateUpdates: Array<{
        bookId: string;
        readingState: NonNullable<ReadingNotesBackup['books'][number]['readingState']>;
      }> = [];
      const restoredPositionBookIds = new Set<string>();
      for (const book of matchedBooks) {
        if (!book.readingState) continue;
        const currentReading = state.readingState[book.bookId];
        if (
          !currentReading ||
          !currentReading.localUpdatedAt ||
          isStrictlyNewerTimestamp(book.readingState.localUpdatedAt, currentReading.localUpdatedAt)
        ) {
          readingStateUpdates.push({ bookId: book.bookId, readingState: book.readingState });
          restoredPositionBookIds.add(book.bookId);
        }
      }
      const counts = partitionRestoredNotesBooks(
        matchedBackup,
        existing,
        activeBookIds,
        hasSavedNotesInPreferences,
        restoredPositionBookIds,
      );
      matchedBookIds = counts.matchedBookIds;
      const now = new Date().toISOString();
      const existingStagedRows = Object.values(state.stagedReadingNotes).filter(
        (row) => row.serverId === serverId,
      );
      const stagedOutcome = stagedReadingNotesModule.mergeStagedReadingNotesWithBackup(
        existingStagedRows,
        stagedEntries,
        serverId,
        now,
        notesBackupModule,
        {
          createStagedReadingNoteId,
          hasNonEmptyReaderPreferenceValue,
          parseBookIdCoordinates,
        },
      );
      outcome = formatOutcome(
        counts.matchedBookCount,
        stagedOutcome.stagedBookCount,
        remapped.skippedBookCount,
        restoredPositionBookIds.size + stagedOutcome.stagedPositionCount,
        [...counts.restoredBooks, ...stagedOutcome.restoredBooks],
      );
      const readingChanged = result.updates.size > 0 || readingStateUpdates.length > 0;
      const stagedChanged = stagedOutcome.changedRows.length > 0;
      if (!readingChanged && !stagedChanged) {
        return { readingChanged: false, stagedChanged: false };
      }
      for (const [key, value] of result.updates) state.preferences[key] = value;
      for (const row of stagedOutcome.changedRows) {
        state.stagedReadingNotes[row.stagedId] = row;
      }
      for (const { bookId, readingState: rs } of readingStateUpdates) {
        const previous = state.readingState[bookId];
        state.readingState[bookId] = {
          cfi: rs.cfi,
          xpath: rs.xpath,
          percentage: rs.percentage,
          chapterLabel: normalizeChapterLabel(rs.chapterLabel),
          localUpdatedAt: rs.localUpdatedAt,
          syncedLocalUpdatedAt: previous?.syncedLocalUpdatedAt ?? null,
          localSyncedAt: previous?.localSyncedAt ?? previous?.syncedLocalUpdatedAt ?? null,
          serverPageNum: previous?.serverPageNum ?? null,
          serverXpath: previous?.serverXpath ?? null,
          serverUpdatedAt: previous?.serverUpdatedAt ?? null,
          pendingSync: false,
          syncRevision:
            Math.max(
              Number(previous?.syncRevision ?? 0),
              Number(state.syncQueue[bookId]?.revision ?? 0),
            ) + 1,
        };
        delete state.syncQueue[bookId];
      }
      return { readingChanged, stagedChanged };
    };

    if (hasSplitBooksStorage) {
      const activeBooks: readonly CatalogNotesBook[] =
        providedCatalogBooks ??
        readBrowserBooksSlice(null).filter((book) => book.serverId === serverId);
      if (shouldCommit()) {
        const slice = readBrowserReadingStateSlice();
        const stagedReadingNotes = readBrowserStagedNotesSlice();
        const { readingChanged, stagedChanged } = applyBrowserRestore(
          {
            preferences: slice.preferences,
            readingState: slice.readingState,
            syncQueue: slice.syncQueue,
            stagedReadingNotes,
          },
          activeBooks,
        );
        const entriesToCommit: Array<readonly [string, string | null]> = [];
        if (readingChanged) {
          entriesToCommit.push([
            BROWSER_READING_STATE_STORAGE_KEY,
            serializeBrowserReadingStatePayload(slice),
          ]);
        }
        if (stagedChanged) {
          entriesToCommit.push([
            BROWSER_STAGED_NOTES_STORAGE_KEY,
            serializeBrowserStagedNotesPayload(stagedReadingNotes),
          ]);
        }
        if (entriesToCommit.length > 0) {
          commitBrowserStorageEntries(entriesToCommit);
        }
      }
    } else {
      updateBrowserState((state) => {
        if (!shouldCommit()) return false;
        const activeBooks: readonly CatalogNotesBook[] =
          providedCatalogBooks ?? state.books.filter((book) => book.serverId === serverId);
        const { readingChanged, stagedChanged } = applyBrowserRestore(state, activeBooks);
        return readingChanged || stagedChanged;
      });
    }
    if (!activeSession || !shouldCommit()) return emptyResult;
    if (matchedBookIds.length > 0) {
      options?.onMatchedBookIds?.(matchedBookIds);
    }
    return outcome;
  }

  return restoreReadingNotesBackupNative<
    RestoreReadingNotesBackupResult,
    {
      activeBookIds: Set<string>;
      remapped: ReturnType<typeof remapReadingNotesBackupForCatalog>;
      matchedBooks: ReadingNotesBackup['books'];
      stagedEntries: ReadingNotesBackup['books'];
    }
  >({
    abortedResult: emptyResult,
    serverPrefixes,
    shouldCommit,
    prepareContext: async (db, isEpochActive) => {
      let remapped: ReturnType<typeof remapReadingNotesBackupForCatalog>;
      let activeBookIds: Set<string>;
      let concurrentlyDeletedBooks: ReadingNotesBackup['books'] = [];
      if (providedCatalogBooks) {
        const providedCatalogIds = new Set(
          providedCatalogBooks
            .filter((book) => !book.id.includes(':') || book.id.startsWith(bookIdPrefix))
            .map((book) => book.id),
        );
        remapped = remapReadingNotesBackupForCatalog(
          backup,
          serverId,
          providedCatalogBooks,
          options,
        );
        const initialStagedEntries =
          remapped.stagedBooks ??
          remapped.backup.books.filter((book) => !providedCatalogIds.has(book.bookId));
        const candidateMatchedIds = remapped.backup.books
          .map((book) => book.bookId)
          .filter((id) => providedCatalogIds.has(id));
        if (candidateMatchedIds.length === 0 && initialStagedEntries.length === 0) {
          return {
            kind: 'earlyReturn',
            result: formatOutcome(0, 0, remapped.skippedBookCount),
          };
        }
        activeBookIds = new Set<string>();
        for (const chunk of chunkValues(candidateMatchedIds, SQLITE_PARAMETER_CHUNK_SIZE - 1)) {
          const confirmedRows = await db.query(
            `SELECT id FROM books WHERE server_id = ? AND id IN (${placeholders(chunk.length)})`,
            [serverId, ...chunk],
          );
          if (!isEpochActive()) return { kind: 'earlyReturn', result: emptyResult };
          for (const row of (confirmedRows.values ?? []) as Record<string, unknown>[]) {
            activeBookIds.add(String(row.id));
          }
        }
        if (options?.stageUnmatchedBooks !== false) {
          concurrentlyDeletedBooks = remapped.backup.books.filter(
            (book) => providedCatalogIds.has(book.bookId) && !activeBookIds.has(book.bookId),
          );
        }
      } else {
        const bookRowsResult = await db.query(
          `SELECT id, library_id, series_id, chapter_id, file_id, file_name, title, author, series, chapter_key
           FROM books WHERE server_id = ?`,
          [serverId],
        );
        if (!isEpochActive()) return { kind: 'earlyReturn', result: emptyResult };
        const activeBooks: CatalogNotesBook[] = (bookRowsResult.values ?? []).map((row) => ({
          id: String(row.id),
          libraryId: row.library_id == null ? null : Number(row.library_id),
          seriesId: Number(row.series_id),
          chapterId: Number(row.chapter_id),
          fileId: row.file_id == null ? null : Number(row.file_id),
          fileName: sanitizeEpubFileName(row.file_name),
          title: String(row.title ?? ''),
          author: row.author == null ? null : String(row.author),
          series: row.series == null ? null : String(row.series),
          chapterKey: row.chapter_key == null ? null : String(row.chapter_key),
        }));
        activeBookIds = new Set(activeBooks.map((book) => book.id));
        remapped = remapReadingNotesBackupForCatalog(backup, serverId, activeBooks, options);
      }
      const matchedBooks = remapped.backup.books.filter((book) => activeBookIds.has(book.bookId));
      const baseStagedEntries =
        remapped.stagedBooks ??
        remapped.backup.books.filter((book) => !activeBookIds.has(book.bookId));
      const stagedEntries =
        remapped.stagedBooks && concurrentlyDeletedBooks.length > 0
          ? [...baseStagedEntries, ...concurrentlyDeletedBooks]
          : baseStagedEntries;
      if (matchedBooks.length === 0 && stagedEntries.length === 0) {
        return {
          kind: 'earlyReturn',
          result: formatOutcome(0, 0, remapped.skippedBookCount),
        };
      }
      return { kind: 'ready', context: { activeBookIds, remapped, matchedBooks, stagedEntries } };
    },
    buildPlan: async (
      db,
      existing,
      { activeBookIds, remapped, matchedBooks, stagedEntries },
      isEpochActive,
    ) => {
      const matchedBackup: ReadingNotesBackup = { ...remapped.backup, books: matchedBooks };
      const { updates } = buildRestorePreferencesUpdate(matchedBackup, existing);

      const readingStateCandidateIds = matchedBooks
        .filter((book) => book.readingState !== undefined)
        .map((book) => book.bookId);
      const existingReadingUpdatedAt = new Map<string, string>();
      for (const chunk of chunkValues(readingStateCandidateIds)) {
        const stateResult = await db.query(
          `SELECT book_id, local_updated_at FROM reading_state WHERE book_id IN (${placeholders(chunk.length)})`,
          chunk,
        );
        for (const row of (stateResult.values ?? []) as Record<string, unknown>[]) {
          const bookId = typeof row.book_id === 'string' ? row.book_id : '';
          const localUpdatedAt =
            typeof row.local_updated_at === 'string' ? row.local_updated_at : '';
          if (bookId && localUpdatedAt) {
            existingReadingUpdatedAt.set(bookId, localUpdatedAt);
          }
        }
      }
      if (!isEpochActive()) return null;

      const readingStateTasks: NativeStatementUnit[] = [];
      const restoredPositionBookIds = new Set<string>();
      for (const book of matchedBooks) {
        if (!book.readingState) continue;
        const currentUpdatedAt = existingReadingUpdatedAt.get(book.bookId);
        if (
          !currentUpdatedAt ||
          isStrictlyNewerTimestamp(book.readingState.localUpdatedAt, currentUpdatedAt)
        ) {
          readingStateTasks.push([
            createReadingStateTask(
              book.bookId,
              book.readingState.cfi,
              book.readingState.xpath,
              book.readingState.percentage,
              normalizeChapterLabel(book.readingState.chapterLabel),
              book.readingState.localUpdatedAt,
              false,
            ),
            {
              statement: 'DELETE FROM sync_queue WHERE book_id=?',
              values: [book.bookId],
            },
          ]);
          restoredPositionBookIds.add(book.bookId);
        }
      }

      const existingStagedRows =
        stagedEntries.length > 0
          ? await stagedReadingNotesModule.queryStagedReadingNotesOnConnection(
              (statement, values) => db.query(statement, values),
              serverId,
              { parseStagedReadingNoteRecord, isMissingTableError },
            )
          : [];
      if (!isEpochActive()) return null;

      const now = new Date().toISOString();
      const counts = partitionRestoredNotesBooks(
        matchedBackup,
        existing,
        activeBookIds,
        hasSavedNotesInPreferences,
        restoredPositionBookIds,
      );
      const stagedOutcome = stagedReadingNotesModule.mergeStagedReadingNotesWithBackup(
        existingStagedRows,
        stagedEntries,
        serverId,
        now,
        notesBackupModule,
        {
          createStagedReadingNoteId,
          hasNonEmptyReaderPreferenceValue,
          parseBookIdCoordinates,
        },
      );
      const stagedTasks = stagedOutcome.changedRows.map((row) =>
        stagedReadingNotesModule.upsertStagedReadingNoteTask(row),
      );
      return {
        updates,
        extraTasks: [...stagedTasks, ...readingStateTasks],
        result: formatOutcome(
          counts.matchedBookCount,
          stagedOutcome.stagedBookCount,
          remapped.skippedBookCount,
          restoredPositionBookIds.size + stagedOutcome.stagedPositionCount,
          [...counts.restoredBooks, ...stagedOutcome.restoredBooks],
        ),
        afterCommit: () => {
          if (counts.matchedBookIds.length > 0) {
            options?.onMatchedBookIds?.(counts.matchedBookIds);
          }
        },
      };
    },
    buildStudyTasks: (_db, updates, previousStoredValues, now, { activeBookIds }) =>
      buildReaderStudyPreferenceTasks(updates, previousStoredValues, now, activeBookIds),
  });
}

export async function setPreference(key: string, value: string): Promise<void> {
  await setPreferences(new Map([[key, value]]));
}

export async function setPreferences(preferences: ReadonlyMap<string, string>): Promise<void> {
  if (preferences.size === 0) return;
  if (!Capacitor.isNativePlatform()) {
    let nextTheme: string | undefined;
    let nextMode: string | undefined;
    if (recentLineageRemaps.size === 0) {
      updateBrowserReadingStateSlice((state) => {
        for (const [key, value] of preferences) {
          state.preferences[key] = value;
        }
        nextTheme = state.preferences.uiTheme;
        nextMode = state.preferences.uiMode;
      });
    } else {
      updateBrowserState((state) => {
        for (const [key, value] of preferences) {
          const parsed = matchAnyReaderBookPreferenceKey(key);
          if (parsed && !state.books.some((item) => item.id === parsed.bookId)) {
            const candidateId = resolveRemappedBookId(parsed.bookId);
            if (
              candidateId !== parsed.bookId &&
              state.books.some((item) => item.id === candidateId)
            ) {
              const targetKey = `${parsed.prefix}${candidateId}`;
              state.preferences[targetKey] =
                mergeAnyReaderPreferenceValue(parsed.prefix, state.preferences[targetKey], value) ??
                value;
              delete state.preferences[key];
              continue;
            }
          }
          state.preferences[key] = value;
        }
        nextTheme = state.preferences.uiTheme;
        nextMode = state.preferences.uiMode;
      });
    }
    mirrorBootThemePreferences(preferences, {
      theme: nextTheme,
      mode: nextMode,
    });
    return;
  }
  const generation = databaseResetGeneration;
  const minRevision = preferenceWriteRevision + 1;
  let targetRevision = preferenceWriteRevision;
  for (const [key, value] of preferences) {
    targetRevision = ++preferenceWriteRevision;
    const existing = pendingNativePreferences.get(key);
    pendingNativePreferences.set(key, {
      value,
      minRevision: existing ? existing.minRevision : targetRevision,
      revision: targetRevision,
      retryCount: 0,
    });
  }
  if (preferenceRetryTimer !== null) {
    clearTimeout(preferenceRetryTimer);
    preferenceRetryTimer = null;
  }
  const completion = new Promise<void>((resolve, reject) => {
    preferenceWaiters.push({ generation, minRevision, revision: targetRevision, resolve, reject });
  });
  scheduleNativePreferenceFlush(generation);
  await completion;
}

export function readBrowserShelfData(serverId: string): {
  libraries: BrowserStoredLibraryRow[];
  shelves: BrowserStoredShelfRow[];
} {
  const slice = readBrowserShelvesSlice();
  return {
    libraries: slice.serverLibraries[serverId] ?? [],
    shelves: slice.shelves[serverId] ?? [],
  };
}

export function updateBrowserShelfData(
  serverId: string,
  mutate: (current: { libraries: BrowserStoredLibraryRow[]; shelves: BrowserStoredShelfRow[] }) => {
    libraries?: BrowserStoredLibraryRow[];
    shelves?: BrowserStoredShelfRow[];
  } | void,
): boolean {
  const { serverConfig } = readBrowserReadingStateSlice();
  if (serverConfig?.id !== serverId) return false;
  const slice = readBrowserShelvesSlice();
  const next = mutate({
    libraries: slice.serverLibraries[serverId] ?? [],
    shelves: slice.shelves[serverId] ?? [],
  });
  if (!next || (next.libraries === undefined && next.shelves === undefined)) return false;
  const nextServerLibraries = { ...slice.serverLibraries };
  const nextShelves = { ...slice.shelves };
  if (next.libraries !== undefined) nextServerLibraries[serverId] = next.libraries;
  if (next.shelves !== undefined) nextShelves[serverId] = next.shelves;
  const payload = serializeBrowserShelvesPayload(nextServerLibraries, nextShelves);
  return commitBrowserStorageEntries([[BROWSER_SHELVES_STORAGE_KEY, payload]]);
}

export async function runNativeShelfTransaction(tasks: capTask[]): Promise<void> {
  if (tasks.length === 0) return;
  await withNativeWrite(undefined, async (db) => {
    await runNativeStatementSet(db, tasks);
  });
}

export async function runNativeShelfQuery(
  statement: string,
  values?: unknown[],
): Promise<Record<string, unknown>[]> {
  const db = await openDatabase();
  const result = await executeNativeQuery(db, statement, values);
  return (result.values ?? []) as Record<string, unknown>[];
}
