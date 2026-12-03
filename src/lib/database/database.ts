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
import { toKavitaPageNumber } from '../sync/conflict';
import { normalizeKavitaUtcTimestamp } from '../kavita/normalization';
import type { KavitaAnnotation, KavitaPersonalTocItem, KavitaProgress } from '../kavita/types';
import {
  hasNonEmptyReaderPreferenceValue,
  MAX_BOOKMARKS,
  mergeReaderPreferenceValue,
  READER_PREFERENCE_PREFIXES,
  recordLocation,
  type ReaderPreferencePrefix,
  type StoredReaderLocation,
} from '../reader/bookmarks';
import { MAX_ANNOTATIONS, type StoredAnnotation, type StudySyncState } from '../reader/annotations';
import { clearBootThemeCache, mirrorBootThemePreferences } from '../themes/themes';
import {
  BOOKS_SERVER_FILE_INDEX_SQL,
  migrations,
  STUDY_STORAGE_MIGRATION_VERSION,
  V8_BOOK_COLUMNS,
  V9_BOOK_COLUMNS,
  V10_BOOK_COLUMNS,
} from './schema';
import {
  ANNOTATION_CREATE_ATTEMPT_PREFIX,
  annotationCreateAttemptBookPrefix,
  annotationCreateAttemptPreferenceKey,
  cfiFallbackLocator,
  disambiguateBookmarkLabel,
  isLegacyStudyPreferenceKey,
  isServerAnnotationCreateAttemptKey,
  mapAnnotationRow,
  mapBookmarkRow,
  migrateLegacyPreferenceEntries,
  parseAmbiguousAnnotationCreateAttempt,
  reconcileAnnotationRecords,
  reconcileBookmarkRecords,
  toStoredAnnotation,
  toStoredBookmark,
  type AmbiguousAnnotationCreateAttempt,
  type StoredAnnotationRecord,
  type StoredBookmarkRecord,
} from './study-records';

export function createServerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `server_${crypto.randomUUID()}`;
  }
  return `server_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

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
  title: string;
  author: string | null;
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
  downloadedBytes?: number | null;
  downloadedPages?: number | null;
  downloadOutdated?: boolean;
  hasLocalData?: boolean;
  chapterKey?: string | null;
  /** False keeps progress local when Kavita shares chapter progress with another primary file. */
  syncProgress?: boolean;
  /** False means Kavita no longer advertises the book; local retention may keep it. */
  remoteAvailable?: boolean;
  /** False means Kavita omitted usable progress fields from this metadata snapshot. */
  remoteProgressKnown?: boolean;
  /** False means Kavita omitted a usable last-read date from this metadata snapshot. */
  remoteReadDateKnown?: boolean;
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

interface LineageCandidate {
  id: string;
  seriesId: number;
  chapterId: number;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  syncProgress?: boolean;
}

function normalizeLineageText(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function semanticLineageTitle(book: Pick<LineageCandidate, 'title' | 'chapterId'>): string {
  const trimmed = book.title.trim();
  if (!trimmed || trimmed === `Book ${book.chapterId}`) return '';
  return normalizeLineageText(trimmed);
}

function normalizedChapterMarker(book: Pick<LineageCandidate, 'chapterKey'>): string | null {
  const raw = book.chapterKey?.trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('isbn:')) {
    const isbn = raw.slice('isbn:'.length).replace(/[\s-]+/g, '');
    return isbn ? `isbn:${isbn}` : null;
  }
  return raw;
}

function extractNormalizedIsbn(book: Pick<LineageCandidate, 'chapterKey'>): string | null {
  const marker = normalizedChapterMarker(book);
  return marker?.startsWith('isbn:') ? marker.slice('isbn:'.length) : null;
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
    return marker ? `series-marker|${book.seriesId}|${marker}` : null;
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

function matchBookLineage(
  existing: readonly LineageCandidate[],
  incoming: readonly LineageCandidate[],
): Map<string, string> {
  const existingIds = new Set(existing.map((book) => book.id));
  const incomingIds = new Set(incoming.map((book) => book.id));
  const matchedOld = new Set<string>();
  const matchedNew = new Set<string>();
  for (const id of existingIds) {
    if (incomingIds.has(id)) {
      matchedOld.add(id);
      matchedNew.add(id);
    }
  }
  const remapped = new Map<string, string>();
  if (matchedOld.size === existing.length || matchedNew.size === incoming.length) {
    return remapped;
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
      if (oldBook.syncProgress === false || newBook.syncProgress === false) continue;
      if (hasConflictingChapterIdentity(oldBook, newBook)) continue;
      matchedOld.add(oldBook.id);
      matchedNew.add(newBook.id);
      remapped.set(oldBook.id, newBook.id);
    }
  }
  return remapped;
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
    (state.annotations[book.id] ?? []).some((item) => item.syncState !== 'pending_delete') ||
    (state.bookmarks[book.id] ?? []).some((item) => item.syncState !== 'pending_delete') ||
    hasBrowserReaderPreferences(state.preferences, book.id)
  );
}

function mergeRemappedAnnotationRecords(
  newBookId: string,
  oldRecords: readonly StoredAnnotationRecord[],
  newRecords: readonly StoredAnnotationRecord[],
): StoredAnnotationRecord[] {
  if (oldRecords.length === 0) {
    return newRecords.map((record) => ({ ...record, bookId: newBookId }));
  }
  if (newRecords.length === 0) {
    return oldRecords.map((record) => ({ ...record, bookId: newBookId }));
  }

  const byIdentity = new Map<string, StoredAnnotationRecord>();
  const usedIds = new Set<string>();
  const identityFor = (record: StoredAnnotationRecord): string => {
    if (record.remoteId !== null) return `remote:${record.remoteId}`;
    const trimmedCfi = record.cfi.trim();
    if (trimmedCfi) return `cfi:${trimmedCfi}`;
    return `id:${record.id}`;
  };

  for (const source of [...newRecords, ...oldRecords]) {
    const candidate: StoredAnnotationRecord = { ...source, bookId: newBookId };
    const key = identityFor(candidate);
    const existing = byIdentity.get(key);
    if (!existing) {
      if (usedIds.has(candidate.id)) {
        candidate.id = `${newBookId}:${candidate.id}`;
      }
      usedIds.add(candidate.id);
      byIdentity.set(key, candidate);
      continue;
    }
    const preferCandidate = candidate.updatedAt > existing.updatedAt;
    const primary = preferCandidate ? candidate : existing;
    const secondary = preferCandidate ? existing : candidate;
    byIdentity.set(key, {
      ...primary,
      id: existing.id,
      bookId: newBookId,
      remoteId: primary.remoteId ?? secondary.remoteId,
      note: primary.note || secondary.note,
    });
  }

  const merged = [...byIdentity.values()];
  const active = merged
    .filter((record) => record.syncState !== 'pending_delete')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, MAX_ANNOTATIONS);
  const tombstones = merged.filter((record) => record.syncState === 'pending_delete');
  return [...active, ...tombstones];
}

function mergeRemappedBookmarkRecords(
  newBookId: string,
  oldRecords: readonly StoredBookmarkRecord[],
  newRecords: readonly StoredBookmarkRecord[],
): StoredBookmarkRecord[] {
  if (oldRecords.length === 0) {
    return newRecords.map((record) => ({ ...record, bookId: newBookId }));
  }
  if (newRecords.length === 0) {
    return oldRecords.map((record) => ({ ...record, bookId: newBookId }));
  }

  const byIdentity = new Map<string, StoredBookmarkRecord>();
  const usedIds = new Set<string>();
  const identityFor = (record: StoredBookmarkRecord): string => {
    if (record.remoteId !== null) return `remote:${record.remoteId}`;
    const trimmedCfi = record.cfi.trim();
    if (trimmedCfi) return `cfi:${trimmedCfi}|${record.href}`;
    return `id:${record.id}`;
  };

  for (const source of [...newRecords, ...oldRecords]) {
    const candidate: StoredBookmarkRecord = { ...source, bookId: newBookId };
    const key = identityFor(candidate);
    const existing = byIdentity.get(key);
    if (!existing) {
      if (usedIds.has(candidate.id)) {
        candidate.id = `${newBookId}:${candidate.id}`;
      }
      usedIds.add(candidate.id);
      byIdentity.set(key, candidate);
      continue;
    }
    const preferCandidate = candidate.updatedAt > existing.updatedAt;
    const primary = preferCandidate ? candidate : existing;
    const secondary = preferCandidate ? existing : candidate;
    byIdentity.set(key, {
      ...primary,
      id: existing.id,
      bookId: newBookId,
      remoteId: primary.remoteId ?? secondary.remoteId,
    });
  }

  const merged = [...byIdentity.values()];
  const activeChronological = merged
    .filter((record) => record.syncState !== 'pending_delete')
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id))
    .slice(0, MAX_BOOKMARKS)
    .reverse();
  const disambiguated: StoredBookmarkRecord[] = [];
  for (const record of activeChronological) {
    const label = disambiguateBookmarkLabel(disambiguated, record.pageNumber, record.label);
    disambiguated.push(label === record.label ? record : { ...record, label });
  }
  disambiguated.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id));
  const tombstones = merged.filter((record) => record.syncState === 'pending_delete');
  return [...disambiguated, ...tombstones];
}

function mergeRemappedHistoryEntries(
  oldEntries: readonly StoredReaderLocation[],
  newEntries: readonly StoredReaderLocation[],
): StoredReaderLocation[] {
  const byId = new Map<string, StoredReaderLocation>();
  for (const entry of [...newEntries, ...oldEntries]) {
    const existing = byId.get(entry.id);
    if (!existing || entry.savedAt > existing.savedAt) {
      byId.set(entry.id, { ...entry });
    }
  }
  return [...byId.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt)).slice(0, 15);
}

function withoutRemoteProgressMarkers(book: BookRecord): BookRecord {
  const record = { ...book };
  delete record.remoteProgressKnown;
  delete record.remoteReadDateKnown;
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
): void {
  for (const book of incomingBooks) {
    recentLineageRemaps.delete(book.id);
  }
  for (const [oldId, newId] of remapped) {
    if (oldId !== newId) {
      recentLineageRemaps.set(oldId, newId);
    }
  }
  const prefix = `${serverId}:`;
  for (const [oldId, targetId] of recentLineageRemaps) {
    if (!oldId.startsWith(prefix)) continue;
    let current = targetId;
    const seen = new Set([oldId]);
    while (recentLineageRemaps.has(current) && !seen.has(current)) {
      seen.add(current);
      current = recentLineageRemaps.get(current)!;
    }
    if (current !== targetId) recentLineageRemaps.set(oldId, current);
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
  let current = bookId;
  const seen = new Set<string>();
  while (recentLineageRemaps.has(current) && !seen.has(current)) {
    seen.add(current);
    current = recentLineageRemaps.get(current)!;
  }
  return current;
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

interface BrowserDatabaseState {
  serverConfig: ServerConfig | null;
  books: BookRecord[];
  readingState: Record<string, StoredReadingState>;
  syncQueue: Record<string, BrowserSyncQueueRow>;
  annotations: Record<string, StoredAnnotationRecord[]>;
  bookmarks: Record<string, StoredBookmarkRecord[]>;
  readingHistory: Record<string, StoredReaderLocation[]>;
  preferences: Record<string, string>;
}

interface BrowserSyncQueueRow {
  bookId: string;
  serverId: string;
  payloadJson: string;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';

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

async function runNativeStatementSet(
  db: Pick<SQLiteDBConnection, 'executeSet'>,
  tasks: readonly capTask[],
): Promise<number> {
  const result = await db.executeSet(toNativeStatementSet(tasks));
  return Number(result.changes?.changes ?? 0);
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

function parseReadingStateRow(row: Record<string, unknown> | undefined): StoredReadingState | null {
  if (!row) return null;
  return {
    cfi: String(row.cfi),
    xpath: row.kavita_xpath ? String(row.kavita_xpath) : null,
    percentage: Number(row.percentage),
    localUpdatedAt: String(row.local_updated_at),
    syncedLocalUpdatedAt: row.synced_local_updated_at ? String(row.synced_local_updated_at) : null,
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

function createBrowserState(): BrowserDatabaseState {
  return {
    serverConfig: null,
    books: [],
    readingState: {},
    syncQueue: {},
    annotations: {},
    bookmarks: {},
    readingHistory: {},
    preferences: {},
  };
}

function readBrowserState(): BrowserDatabaseState {
  if (typeof window === 'undefined') return createBrowserState();
  const raw = window.localStorage.getItem(BROWSER_STORAGE_KEY);
  if (!raw) return createBrowserState();
  try {
    const parsed = JSON.parse(raw) as Partial<BrowserDatabaseState>;
    const serverConfig = parsed.serverConfig ?? null;
    const books = Array.isArray(parsed.books)
      ? (parsed.books as BookRecord[]).map((book) => ({
          ...book,
          ...(book.syncProgress !== undefined ? { syncProgress: book.syncProgress !== false } : {}),
          lastReadAt: normalizeKavitaUtcTimestamp(book.lastReadAt),
          remoteAvailable: book.remoteAvailable !== false,
        }))
      : [];
    const booksById = new Map(books.map((book) => [book.id, book]));
    const readingState = Object.fromEntries(
      Object.entries(parsed.readingState ?? {}).flatMap(([bookId, row]) =>
        row
          ? [
              [
                bookId,
                {
                  ...row,
                  serverUpdatedAt: normalizeKavitaUtcTimestamp(row.serverUpdatedAt),
                },
              ] as const,
            ]
          : [],
      ),
    );
    const annotations: Record<string, StoredAnnotationRecord[]> = {};
    for (const [bookId, list] of Object.entries(parsed.annotations ?? {})) {
      if (Array.isArray(list)) {
        annotations[bookId] = list.map((item) => ({
          ...item,
          ambiguousCreate: parseAmbiguousAnnotationCreateAttempt(item.ambiguousCreate),
        }));
      }
    }
    const bookmarks: Record<string, StoredBookmarkRecord[]> = {};
    for (const [bookId, list] of Object.entries(parsed.bookmarks ?? {})) {
      if (Array.isArray(list)) bookmarks[bookId] = list.map((item) => ({ ...item }));
    }
    const readingHistory: Record<string, StoredReaderLocation[]> = {};
    for (const [bookId, list] of Object.entries(parsed.readingHistory ?? {})) {
      if (Array.isArray(list)) readingHistory[bookId] = list.map((item) => ({ ...item }));
    }
    const preferences: Record<string, string> = { ...(parsed.preferences ?? {}) };
    const state: BrowserDatabaseState = {
      serverConfig,
      books,
      readingState,
      syncQueue: Object.fromEntries(
        Object.entries(parsed.syncQueue ?? {}).map(([bookId, row]) => [
          bookId,
          {
            ...row,
            serverId: row.serverId ?? booksById.get(bookId)?.serverId ?? '',
            revision: Number(row.revision ?? 0),
          },
        ]),
      ),
      annotations,
      bookmarks,
      readingHistory,
      preferences,
    };

    if (Object.keys(preferences).some(isLegacyStudyPreferenceKey)) {
      const activeServerBooks = serverConfig
        ? books.filter((book) => book.serverId === serverConfig.id)
        : [];
      const activeBookIds = new Set(activeServerBooks.map((book) => book.id));
      const localOnlyBookIds = new Set(
        activeServerBooks.filter((book) => book.syncProgress === false).map((book) => book.id),
      );
      const migrated = migrateLegacyPreferenceEntries(
        Object.entries(preferences),
        activeBookIds,
        localOnlyBookIds,
      );
      if (migrated.keysToRemove.length > 0) {
        const nextAnnotations: Record<string, StoredAnnotationRecord[]> = Object.fromEntries(
          Object.entries(state.annotations).map(([bookId, list]) => [
            bookId,
            list.map((item) => ({ ...item })),
          ]),
        );
        const nextBookmarks: Record<string, StoredBookmarkRecord[]> = Object.fromEntries(
          Object.entries(state.bookmarks).map(([bookId, list]) => [
            bookId,
            list.map((item) => ({ ...item })),
          ]),
        );
        const nextHistory: Record<string, StoredReaderLocation[]> = Object.fromEntries(
          Object.entries(state.readingHistory).map(([bookId, list]) => [
            bookId,
            list.map((item) => ({ ...item })),
          ]),
        );
        const nextPreferences: Record<string, string> = { ...state.preferences };

        for (const record of migrated.annotations) {
          const list = nextAnnotations[record.bookId] ?? [];
          if (!list.some((existing) => existing.id === record.id)) {
            list.push(record);
            nextAnnotations[record.bookId] = list;
          }
        }
        for (const record of migrated.bookmarks) {
          const list = nextBookmarks[record.bookId] ?? [];
          if (!list.some((existing) => existing.id === record.id)) {
            list.push(record);
            nextBookmarks[record.bookId] = list;
          }
        }
        for (const { bookId, entry } of migrated.history) {
          const list = nextHistory[bookId] ?? [];
          if (!list.some((existing) => existing.id === entry.id)) {
            list.push(entry);
            list.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id));
            nextHistory[bookId] = list.slice(0, 15);
          }
        }
        for (const key of migrated.keysToRemove) {
          delete nextPreferences[key];
        }
        const migratedState: BrowserDatabaseState = {
          ...state,
          annotations: nextAnnotations,
          bookmarks: nextBookmarks,
          readingHistory: nextHistory,
          preferences: nextPreferences,
        };
        try {
          writeBrowserState(migratedState);
          return migratedState;
        } catch {
          // Leave both persisted and returned state unmigrated so retries start from intact preferences.
          return state;
        }
      }
    }

    return state;
  } catch {
    return createBrowserState();
  }
}

function writeBrowserState(state: BrowserDatabaseState): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(state));
}

/**
 * Browser preview commits the complete local snapshot in one storage write.
 * Keeping the read/modify/write boundary here mirrors a native transaction:
 * if setItem fails, the previous serialized snapshot remains available for a
 * retry instead of leaving progress and its queue row out of sync.
 */
function updateBrowserState(mutate: (state: BrowserDatabaseState) => boolean | void): boolean {
  const state = readBrowserState();
  if (mutate(state) === false) return false;
  writeBrowserState(state);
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

async function runNativeWriteTransaction(tasks: readonly capTask[]): Promise<void> {
  await withNativeWrite(undefined, (db) => runNativeStatementSet(db, tasks).then(() => undefined));
}

async function runNativeWriteStatement(statement: string, values: unknown[] = []): Promise<void> {
  await withNativeWrite(undefined, (db) => db.run(statement, values).then(() => undefined));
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
  clearPendingPreferenceState();
  if (!Capacitor.isNativePlatform()) {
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

const COORDINATED_BOOK_COLUMNS = [
  ...V8_BOOK_COLUMNS,
  ...V9_BOOK_COLUMNS,
  ...V10_BOOK_COLUMNS,
] as const;

const ALTER_ADD_COLUMN_PATTERN =
  /^ALTER\s+TABLE\s+["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\s+ADD\s+(?:COLUMN\s+)?["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\b/i;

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
      if (trimmed) statements.push(`${trimmed};`);
      current = '';
      continue;
    }
    current += char;
  }
  const trailing = current.trim();
  if (trailing) statements.push(`${trailing};`);
  return statements;
}

async function queryExistingTableColumns(
  db: Pick<SQLiteDBConnection, 'query'>,
  table: string,
): Promise<Set<string>> {
  const result = await db.query(`PRAGMA table_info('${table}');`);
  const columns = new Set<string>();
  for (const row of result.values ?? []) {
    if (typeof row.name === 'string' && row.name) {
      columns.add(row.name.toLowerCase());
    }
  }
  return columns;
}

async function buildIdempotentMigrationSql(
  db: Partial<Pick<SQLiteDBConnection, 'query'>>,
  sql: string,
  columnsByTable: Map<string, Set<string>>,
): Promise<string> {
  if (typeof db.query !== 'function') return sql.trim();
  const parsed = splitSqlStatements(sql).map((statement) => {
    const match = statement.match(ALTER_ADD_COLUMN_PATTERN);
    return match
      ? { statement, table: match[1]!, column: match[2]!.toLowerCase() }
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

  let skippedAnyColumn = false;
  const keptStatements: string[] = [];
  for (const item of parsed) {
    if (item.table && item.column) {
      const existing = columnsByTable.get(item.table);
      if (existing?.has(item.column)) {
        skippedAnyColumn = true;
        continue;
      }
      existing?.add(item.column);
    }
    keptStatements.push(item.statement);
  }

  if (!skippedAnyColumn) {
    return sql.trim();
  }
  return keptStatements.join('\n');
}

function isMissingTableError(error: unknown, tableName: string): boolean {
  return String(error).toLowerCase().includes(`no such table: ${tableName.toLowerCase()}`);
}

function buildDeleteLegacyPreferencesTasks(keysToRemove: readonly string[]): capTask[] {
  const tasks: capTask[] = [];
  for (let offset = 0; offset < keysToRemove.length; offset += 450) {
    const chunk = keysToRemove.slice(offset, offset + 450);
    tasks.push({
      statement: `DELETE FROM preferences WHERE key IN (${chunk.map(() => '?').join(', ')});`,
      values: [...chunk],
    });
  }
  return tasks;
}

async function buildLegacyStudyMigrationTasks(
  db: Pick<SQLiteDBConnection, 'query'>,
  hasSyncProgressColumn = false,
): Promise<{ insertTasks: capTask[]; deleteTasks: capTask[] }> {
  let preferencesRows: Record<string, unknown>[];
  try {
    preferencesRows =
      (
        await db.query(
          `SELECT key, value FROM preferences
           WHERE key LIKE 'readerAnnotations:%'
              OR key LIKE 'readerBookmarks:%'
              OR key LIKE 'readerHistory:%'`,
        )
      ).values ?? [];
  } catch (error) {
    if (isMissingTableError(error, 'preferences')) return { insertTasks: [], deleteTasks: [] };
    throw error;
  }
  if (preferencesRows.length === 0) return { insertTasks: [], deleteTasks: [] };

  let bookRows: Record<string, unknown>[];
  try {
    bookRows =
      (
        await db.query(
          `SELECT books.id FROM books
           WHERE books.server_id = (
             SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1
           )`,
        )
      ).values ?? [];
  } catch (error) {
    if (isMissingTableError(error, 'server_config') || isMissingTableError(error, 'books')) {
      return { insertTasks: [], deleteTasks: [] };
    }
    throw error;
  }
  const activeBookIds = new Set(bookRows.map((row) => String(row.id)));
  if (activeBookIds.size === 0) return { insertTasks: [], deleteTasks: [] };
  let localOnlyBookIds: ReadonlySet<string> | undefined;
  if (hasSyncProgressColumn) {
    const localOnlyRows =
      (
        await db.query(
          `SELECT books.id FROM books
           WHERE books.sync_progress = 0 AND books.server_id = (
             SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1
           )`,
        )
      ).values ?? [];
    localOnlyBookIds = new Set(localOnlyRows.map((row) => String(row.id)));
  }

  const entries = preferencesRows.map((row) => [String(row.key), row.value] as [string, unknown]);
  const migrated = migrateLegacyPreferenceEntries(entries, activeBookIds, localOnlyBookIds);
  if (migrated.keysToRemove.length === 0) return { insertTasks: [], deleteTasks: [] };

  const insertTasks: capTask[] = [];
  for (const record of migrated.annotations) {
    insertTasks.push(insertAnnotationRecordTask(record, 'abort'));
  }
  for (const record of migrated.bookmarks) {
    insertTasks.push(insertBookmarkRecordTask(record, 'abort'));
  }
  for (const { bookId, entry } of migrated.history) {
    insertTasks.push({
      statement: `INSERT INTO reading_history
        (book_id, id, cfi, href, percentage, label, saved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      values: [
        bookId,
        entry.id,
        entry.cfi,
        entry.href,
        entry.percentage,
        entry.label,
        entry.savedAt,
      ],
    });
  }
  return {
    insertTasks,
    deleteTasks: buildDeleteLegacyPreferencesTasks(migrated.keysToRemove),
  };
}

export async function migrateDatabase(
  db: Pick<SQLiteDBConnection, 'execute' | 'getVersion'> &
    Partial<Pick<SQLiteDBConnection, 'executeSet' | 'query'>>,
): Promise<void> {
  const current = await db.getVersion();
  const currentVersion = current.version ?? 0;
  const columnsByTable = new Map<string, Set<string>>();

  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;

    if (
      currentVersion > 0 &&
      migration.version === STUDY_STORAGE_MIGRATION_VERSION &&
      typeof db.executeSet === 'function'
    ) {
      const queryDb = typeof db.query === 'function' ? { query: db.query.bind(db) } : null;
      const bookInfoRows = queryDb
        ? ((await queryDb.query("PRAGMA table_info('books');")).values ?? [])
        : [];
      let missingBookColumns: Array<{ name: string; definition: string }> = [];
      let missingBooksServerFileIndex = false;
      let hasSyncProgressColumn = false;
      if (bookInfoRows.length > 0 && queryDb) {
        const existingBookColumns = new Set(
          bookInfoRows.map((row) => String(row.name).toLowerCase()),
        );
        hasSyncProgressColumn = existingBookColumns.has('sync_progress');
        missingBookColumns = COORDINATED_BOOK_COLUMNS.filter(
          (column) => !existingBookColumns.has(column.name.toLowerCase()),
        );
        const bookIndexRows = (await queryDb.query("PRAGMA index_list('books');")).values ?? [];
        const existingBookIndexes = new Set(bookIndexRows.map((row) => String(row.name)));
        missingBooksServerFileIndex = !existingBookIndexes.has('books_server_file_idx');
      }
      const legacyMigration =
        currentVersion >= 3 && queryDb
          ? await buildLegacyStudyMigrationTasks(queryDb, hasSyncProgressColumn)
          : { insertTasks: [], deleteTasks: [] };
      await runNativeStatementSet({ executeSet: db.executeSet.bind(db) }, [
        ...missingBookColumns.map((column) => ({
          statement: `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
        })),
        ...(missingBooksServerFileIndex
          ? splitSqlStatements(BOOKS_SERVER_FILE_INDEX_SQL).map((statement) => ({ statement }))
          : []),
        ...splitSqlStatements(migration.statements).map((statement) => ({ statement })),
        ...legacyMigration.insertTasks,
        ...legacyMigration.deleteTasks,
        { statement: `PRAGMA user_version = ${migration.version};` },
      ]);
      continue;
    }

    const migrationSql = await buildIdempotentMigrationSql(
      db,
      migration.statements,
      columnsByTable,
    );
    const fullSql = migrationSql
      ? `${migrationSql}\nPRAGMA user_version = ${migration.version};`
      : `PRAGMA user_version = ${migration.version};`;
    await db.execute(fullSql, true);
  }
}

export class ServerCasMismatchError extends Error {
  constructor() {
    super('Concurrent server update superseded saveServer.');
    this.name = 'ServerCasMismatchError';
  }
}

function isServerLegacyStudyPreferenceKey(
  key: string,
  serverId: string,
  removedBookIds?: ReadonlySet<string>,
): boolean {
  if (!isLegacyStudyPreferenceKey(key)) return false;
  const separator = key.indexOf(':');
  if (separator < 0) return false;
  const bookId = key.slice(separator + 1);
  return bookId.startsWith(`${serverId}:`) || Boolean(removedBookIds?.has(bookId));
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

function serverScopedPreferencePrefixes(serverId: string): [string, string, string] {
  return [
    `${READER_PREFERENCE_PREFIXES[0]}${serverId}:`,
    `${READER_PREFERENCE_PREFIXES[1]}${serverId}:`,
    `${READER_PREFERENCE_PREFIXES[2]}${serverId}:`,
  ];
}

function purgePendingNativeServerPreferences(
  serverId: string,
  clearFilterPrefs: boolean,
  clearIdentityState: boolean,
): void {
  const [bookmarksPrefix, annotationsPrefix, historyPrefix] =
    serverScopedPreferencePrefixes(serverId);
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
    if (
      key.startsWith(bookmarksPrefix) ||
      key.startsWith(annotationsPrefix) ||
      key.startsWith(historyPrefix) ||
      isServerAnnotationCreateAttemptKey(key, serverId)
    ) {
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
  const matchesActiveServer = clearActiveServer && state.serverConfig?.id === serverId;
  const canClearFilterPrefs = !state.serverConfig || state.serverConfig.id === serverId;
  const serverPrefix = `${serverId}:`;
  const matchingBookIds = new Set(
    state.books.filter((book) => book.serverId === serverId).map((book) => book.id),
  );
  const hasMatchingQueue = Object.values(state.syncQueue).some(
    (row) => row.serverId === serverId || matchingBookIds.has(row.bookId),
  );
  const hasPrefixedRecords =
    Object.keys(state.annotations).some((id) => id.startsWith(serverPrefix)) ||
    Object.keys(state.bookmarks).some((id) => id.startsWith(serverPrefix)) ||
    Object.keys(state.readingHistory).some((id) => id.startsWith(serverPrefix)) ||
    Object.keys(state.readingState).some((id) => id.startsWith(serverPrefix)) ||
    Object.keys(state.syncQueue).some((id) => id.startsWith(serverPrefix));
  const hasMatchingPrefs =
    (canClearFilterPrefs &&
      SERVER_SCOPED_PREFERENCE_KEYS.some((key) => Object.hasOwn(state.preferences, key))) ||
    Object.keys(state.preferences).some(
      (key) =>
        isServerLegacyStudyPreferenceKey(key, serverId, matchingBookIds) ||
        isServerAnnotationCreateAttemptKey(key, serverId, matchingBookIds),
    );
  const shouldClearIdentity =
    clearActiveServer && (matchesActiveServer || state.serverConfig === null);
  const hadIdentityState =
    shouldClearIdentity &&
    ('serverIdentityBinding' in state.preferences ||
      'pendingServerIdentityGate' in state.preferences);
  if (
    !matchesActiveServer &&
    matchingBookIds.size === 0 &&
    !hasMatchingQueue &&
    !hasPrefixedRecords &&
    !hasMatchingPrefs &&
    !hadIdentityState
  ) {
    return false;
  }

  if (matchesActiveServer) {
    state.serverConfig = null;
  }
  state.books = state.books.filter((book) => book.serverId !== serverId);
  const remainingBookIds = new Set(state.books.map((book) => book.id));
  for (const bookId of Object.keys(state.readingState)) {
    if (
      matchingBookIds.has(bookId) ||
      bookId.startsWith(serverPrefix) ||
      (matchesActiveServer && !remainingBookIds.has(bookId))
    ) {
      delete state.readingState[bookId];
    }
  }
  for (const [bookId, row] of Object.entries(state.syncQueue)) {
    if (
      matchingBookIds.has(bookId) ||
      row.serverId === serverId ||
      bookId.startsWith(serverPrefix) ||
      (matchesActiveServer && !remainingBookIds.has(bookId))
    ) {
      delete state.syncQueue[bookId];
    }
  }
  for (const bookId of Object.keys(state.annotations)) {
    if (
      matchingBookIds.has(bookId) ||
      bookId.startsWith(serverPrefix) ||
      (matchesActiveServer && !remainingBookIds.has(bookId))
    ) {
      delete state.annotations[bookId];
    }
  }
  for (const bookId of Object.keys(state.bookmarks)) {
    if (
      matchingBookIds.has(bookId) ||
      bookId.startsWith(serverPrefix) ||
      (matchesActiveServer && !remainingBookIds.has(bookId))
    ) {
      delete state.bookmarks[bookId];
    }
  }
  for (const bookId of Object.keys(state.readingHistory)) {
    if (
      matchingBookIds.has(bookId) ||
      bookId.startsWith(serverPrefix) ||
      (matchesActiveServer && !remainingBookIds.has(bookId))
    ) {
      delete state.readingHistory[bookId];
    }
  }
  if (canClearFilterPrefs) {
    for (const key of SERVER_SCOPED_PREFERENCE_KEYS) {
      delete state.preferences[key];
    }
  }
  for (const key of Object.keys(state.preferences)) {
    if (
      isServerLegacyStudyPreferenceKey(key, serverId, matchingBookIds) ||
      isServerAnnotationCreateAttemptKey(key, serverId, matchingBookIds)
    ) {
      delete state.preferences[key];
    }
  }
  if (shouldClearIdentity) {
    delete state.preferences.serverIdentityBinding;
    delete state.preferences.pendingServerIdentityGate;
  }
  return true;
}

function removeServerTasks(serverId: string, clearIdentityPreferences = false): capTask[] {
  const [bookmarksPrefix, annotationsPrefix, historyPrefix] =
    serverScopedPreferencePrefixes(serverId);
  const attemptServerPrefix = `${ANNOTATION_CREATE_ATTEMPT_PREFIX}${serverId}:`;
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
          OR substr(key, 1, length(?)) = ?
          OR substr(key, 1, length(?)) = ?
          OR substr(key, 1, length(?)) = ?
          OR substr(key, 1, length(?)) = ?
          OR key IN (
            SELECT 'readerBookmarks:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerAnnotations:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerHistory:' || id FROM books WHERE server_id=?
          )
          OR EXISTS (
            SELECT 1 FROM books
            WHERE books.server_id=?
              AND substr(preferences.key, 1, length(? || books.id || ?)) = (? || books.id || ?)
          )${
            clearIdentityPreferences
              ? `\n          OR (
            key IN (?, ?)
            AND (
              ? = (SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1)
              OR NOT EXISTS (SELECT 1 FROM server_config WHERE id != ?)
            )
          )`
              : ''
          }`,
      values: [
        SERVER_SCOPED_PREFERENCE_KEYS[0],
        SERVER_SCOPED_PREFERENCE_KEYS[1],
        serverId,
        bookmarksPrefix,
        bookmarksPrefix,
        annotationsPrefix,
        annotationsPrefix,
        historyPrefix,
        historyPrefix,
        attemptServerPrefix,
        attemptServerPrefix,
        serverId,
        serverId,
        serverId,
        serverId,
        ANNOTATION_CREATE_ATTEMPT_PREFIX,
        '\t',
        ANNOTATION_CREATE_ATTEMPT_PREFIX,
        '\t',
        ...(clearIdentityPreferences
          ? ['serverIdentityBinding', 'pendingServerIdentityGate', serverId, serverId]
          : []),
      ],
    },
    { statement: 'DELETE FROM books WHERE server_id=?', values: [serverId] },
    { statement: 'DELETE FROM server_config WHERE id=?', values: [serverId] },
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
}

export async function removeServer(serverId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => purgeBrowserServerData(state, serverId, true));
    clearServerLineageRemaps(serverId);
    return;
  }
  await withNativeWrite(undefined, async (db, targetEpoch) => {
    const activeServerResult = await db.query(
      'SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1',
    );
    const activeServerId = activeServerResult.values?.[0]?.id;
    const clearFilterPrefs = activeServerId === undefined || String(activeServerId) === serverId;
    await runNativeStatementSet(db, removeServerTasks(serverId, true));
    if (
      !resetting &&
      databaseResetGeneration === targetEpoch &&
      connection === db &&
      connectionGeneration === targetEpoch
    ) {
      purgePendingNativeServerPreferences(serverId, clearFilterPrefs, clearFilterPrefs);
      clearServerLineageRemaps(serverId);
    }
  });
}

export async function getServer(): Promise<ServerConfig | null> {
  if (!Capacitor.isNativePlatform()) {
    return readBrowserState().serverConfig;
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

/**
 * Reconcile a successful Kavita metadata snapshot. Complete snapshots remove
 * books that are gone remotely unless local state retains them; partial
 * snapshots set `preserveMissing` to leave unmatched rows untouched.
 */
export async function reconcileBooks(
  serverId: string,
  books: BookRecord[],
  options: { preserveMissing?: boolean; snapshotStartedAt?: string } = {},
): Promise<Map<string, string>> {
  const preserveMissing = options.preserveMissing === true;
  const snapshotStartedAt = normalizeKavitaUtcTimestamp(options.snapshotStartedAt);
  if (!Capacitor.isNativePlatform()) {
    let remapped = new Map<string, string>();
    updateBrowserState((state) => {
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
            lastReadAt: normalizeKavitaUtcTimestamp(book.lastReadAt),
            serverId,
          },
        ]),
      );
      const existing = state.books.filter((book) => book.serverId === serverId);
      const existingById = new Map(existing.map((book) => [book.id, book]));
      remapped = preserveMissing
        ? new Map<string, string>()
        : matchBookLineage(existing, [...incoming.values()]);
      const remappedFromNewId = new Map<string, string>();
      for (const [oldId, newId] of remapped) remappedFromNewId.set(newId, oldId);

      for (const [oldId, newId] of remapped) {
        const newBook = incoming.get(newId);
        const oldBook = existingById.get(oldId);
        if (!newBook || !oldBook) continue;
        if (state.readingState[oldId]) {
          state.readingState[newId] =
            newBook.syncProgress === false
              ? { ...state.readingState[oldId], pendingSync: false }
              : state.readingState[oldId];
          delete state.readingState[oldId];
        }
        const oldQueue = state.syncQueue[oldId];
        if (oldQueue && newBook.syncProgress !== false) {
          const oldCompleted = oldBook.pages > 0 && oldBook.pagesRead >= oldBook.pages;
          const nextPagesRead =
            oldCompleted && newBook.pages > oldBook.pages ? newBook.pages : oldBook.pagesRead;
          state.syncQueue[newId] = {
            ...oldQueue,
            bookId: newId,
            serverId,
            payloadJson: updatePendingProgressRouting(oldQueue.payloadJson, {
              libraryId: newBook.libraryId,
              seriesId: newBook.seriesId,
              volumeId: newBook.volumeId,
              chapterId: newBook.chapterId,
              pages: newBook.pages,
              pagesRead: nextPagesRead,
            }),
            attemptCount: 0,
            lastAttemptAt: null,
            lastError: null,
          };
          delete state.syncQueue[oldId];
        } else {
          if (newBook.syncProgress === false) {
            delete state.syncQueue[newId];
          }
          delete state.syncQueue[oldId];
        }
        for (const prefix of READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${oldId}`;
          const newKey = `${prefix}${newId}`;
          const mergedPref = mergeReaderPreferenceValue(
            prefix,
            state.preferences[oldKey],
            state.preferences[newKey],
          );
          if (mergedPref !== undefined) state.preferences[newKey] = mergedPref;
          delete state.preferences[oldKey];
        }
        const oldAnnotations = state.annotations[oldId];
        if (oldAnnotations && oldAnnotations.length > 0) {
          state.annotations[newId] = mergeRemappedAnnotationRecords(
            newId,
            oldAnnotations,
            state.annotations[newId] ?? [],
          );
          delete state.annotations[oldId];
        }
        const oldBookmarks = state.bookmarks[oldId];
        if (oldBookmarks && oldBookmarks.length > 0) {
          state.bookmarks[newId] = mergeRemappedBookmarkRecords(
            newId,
            oldBookmarks,
            state.bookmarks[newId] ?? [],
          );
          delete state.bookmarks[oldId];
        }
        const oldHistory = state.readingHistory[oldId];
        if (oldHistory && oldHistory.length > 0) {
          state.readingHistory[newId] = mergeRemappedHistoryEntries(
            oldHistory,
            state.readingHistory[newId] ?? [],
          );
          delete state.readingHistory[oldId];
        }
      }

      const unmatched = existing.filter((book) => !incoming.has(book.id) && !remapped.has(book.id));
      const retained = preserveMissing
        ? unmatched
        : unmatched
            .filter((book) => hasBrowserLocalData(state, book))
            .map((book) => ({ ...withoutRemoteProgressMarkers(book), remoteAvailable: false }));
      if (!preserveMissing) {
        const retainedIds = new Set(retained.map((book) => book.id));
        for (const book of unmatched) {
          if (retainedIds.has(book.id)) continue;
          delete state.annotations[book.id];
          delete state.bookmarks[book.id];
          delete state.readingHistory[book.id];
          for (const prefix of READER_PREFERENCE_PREFIXES) {
            delete state.preferences[`${prefix}${book.id}`];
          }
        }
      }

      const began = snapshotStartedAt ? Date.parse(snapshotStartedAt) : Infinity;
      const merged = [...incoming.values()].map((book) => {
        const sourceOldId = remappedFromNewId.get(book.id);
        const previous = existingById.get(sourceOldId ?? book.id);
        const incomingRemoteSize = book.remoteFileSize ?? book.fileSize;
        if (!previous) {
          const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
          return {
            ...book,
            ...(book.syncProgress !== undefined
              ? { syncProgress: book.syncProgress !== false }
              : {}),
            remoteAvailable: true,
            remoteFileSize: incomingRemoteSize,
            ...(hasDownload
              ? {
                  downloadedBytes: book.downloadedBytes ?? book.fileSize,
                  downloadedPages: book.downloadedPages ?? (book.pages > 0 ? book.pages : null),
                }
              : {}),
          };
        }
        const reading = state.readingState[book.id];
        const pending = Boolean(state.syncQueue[book.id]) || reading?.pendingSync === true;
        const localUpdatedAt = normalizeKavitaUtcTimestamp(reading?.localUpdatedAt);
        const serverUpdatedAt = normalizeKavitaUtcTimestamp(reading?.serverUpdatedAt);
        const changedDuringRefresh =
          Boolean(reading) &&
          ((localUpdatedAt !== null && Date.parse(localUpdatedAt) >= began) ||
            (serverUpdatedAt !== null && Date.parse(serverUpdatedAt) >= began));
        const remappedWithLocalProgress =
          Boolean(sourceOldId) &&
          book.pagesRead === 0 &&
          !book.lastReadAt &&
          (previous.pagesRead > 0 || Boolean(reading));
        const localOnlyProgress = book.syncProgress === false || previous.syncProgress === false;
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
        const preservedPagesRead =
          previous.pages > 0 && previous.pagesRead >= previous.pages && book.pages > previous.pages
            ? book.pages
            : previous.pagesRead;
        return {
          ...withoutRemoteProgressMarkers(previous),
          ...book,
          serverId,
          ...(book.syncProgress !== undefined
            ? { syncProgress: book.syncProgress !== false }
            : previous.syncProgress !== undefined
              ? { syncProgress: previous.syncProgress !== false }
              : {}),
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
          pagesRead: preserveProgress ? preservedPagesRead : book.pagesRead,
          lastReadAt: preserveReadDate ? previous.lastReadAt : book.lastReadAt,
        };
      });
      state.books = [
        ...state.books.filter((book) => book.serverId !== serverId),
        ...merged,
        ...retained,
      ];
    });
    recordLineageRemaps(serverId, books, remapped);
    return remapped;
  }
  if (preserveMissing && books.length === 0) return new Map();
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
    targetEpoch,
  );
}

// An upload can finish while the catalog is in flight and clear pending_sync.
const preserveReadingProgress = `EXISTS (
  SELECT 1 FROM reading_state WHERE book_id=excluded.id AND (
    pending_sync=1 OR julianday(local_updated_at)>=julianday(?) OR
    julianday(server_updated_at)>=julianday(?)
  )
) OR EXISTS (SELECT 1 FROM sync_queue WHERE book_id=excluded.id)`;

const replaceBookStatement = `INSERT INTO books
  (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
   description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
   pages, pages_read, created_at, last_read_at, remote_available,
   remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, sync_progress, cover_path)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
   library_id=excluded.library_id, series_id=excluded.series_id,
   volume_id=excluded.volume_id, chapter_id=excluded.chapter_id,
   title=excluded.title, author=excluded.author, series=excluded.series,
   description_html=excluded.description_html, format=excluded.format,
   metadata_refreshed_at=excluded.metadata_refreshed_at,
   file_size=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available'
       THEN COALESCE(books.downloaded_bytes, books.file_size)
     ELSE COALESCE(excluded.remote_file_size, books.file_size)
   END,
   remote_file_size=COALESCE(excluded.remote_file_size, books.remote_file_size),
   downloaded_bytes=COALESCE(
     books.downloaded_bytes,
     CASE WHEN books.download_path IS NOT NULL OR books.download_status='available' THEN books.file_size ELSE NULL END
   ),
   downloaded_pages=COALESCE(
     books.downloaded_pages,
     CASE WHEN (books.download_path IS NOT NULL OR books.download_status='available') AND books.pages>0 THEN books.pages ELSE NULL END
   ),
   chapter_key=COALESCE(excluded.chapter_key, books.chapter_key),
   pages=excluded.pages,
   pages_read=CASE
     WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ${preserveReadingProgress} THEN
       CASE
         WHEN books.pages>0 AND books.pages_read>=books.pages AND excluded.pages>books.pages THEN excluded.pages
         ELSE books.pages_read
       END
     ELSE excluded.pages_read
   END,
   created_at=excluded.created_at,
   last_read_at=CASE WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ?=0 OR ${preserveReadingProgress} THEN books.last_read_at ELSE excluded.last_read_at END,
   remote_available=excluded.remote_available,
   sync_progress=excluded.sync_progress,
   cover_path=excluded.cover_path`;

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
      book.syncProgress === false ? 0 : 1,
      book.coverKey ?? null,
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
  db: Pick<SQLiteDBConnection, 'executeSet'>,
  serverId: string,
  books: BookRecord[],
  refreshedAt = new Date().toISOString(),
): Promise<void> {
  if (books.length === 0) return;
  await executeNativeTransaction(
    db,
    books.map((book) => replaceBookTask(serverId, book, refreshedAt)),
  );
}

const retainedBookCondition = `(download_path IS NOT NULL OR download_status='available'
  OR EXISTS (SELECT 1 FROM reading_state WHERE reading_state.book_id=books.id)
  OR EXISTS (SELECT 1 FROM sync_queue WHERE sync_queue.book_id=books.id)
  OR EXISTS (SELECT 1 FROM annotations WHERE annotations.book_id=books.id AND annotations.sync_state!='pending_delete')
  OR EXISTS (SELECT 1 FROM bookmarks WHERE bookmarks.book_id=books.id AND bookmarks.sync_state!='pending_delete')
  OR EXISTS (
    SELECT 1 FROM preferences
    WHERE preferences.key IN (
      'readerBookmarks:' || books.id,
      'readerAnnotations:' || books.id,
      'readerHistory:' || books.id
    )
    AND TRIM(preferences.value) NOT IN ('', '[]')
  ))`;

interface ExistingBookSnapshot extends LineageCandidate {
  libraryId: number;
  volumeId: number;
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
}

/** Apply metadata and optional removal reconciliation atomically on native SQLite. */
export async function reconcileBooksInTransaction(
  db: Pick<SQLiteDBConnection, 'executeSet'> & Partial<Pick<SQLiteDBConnection, 'query'>>,
  serverId: string,
  books: BookRecord[],
  refreshedAt = new Date().toISOString(),
  preserveMissing = false,
  snapshotStartedAt: string | null = null,
  targetEpoch?: number,
): Promise<Map<string, string>> {
  if (preserveMissing && books.length === 0) return new Map();
  const reconcileGeneration = targetEpoch ?? databaseResetGeneration;
  const normalizedSnapshotStartedAt = normalizeKavitaUtcTimestamp(snapshotStartedAt);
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
    let remapped = new Map<string, string>();
    const existingById = new Map<string, ExistingBookSnapshot>();
    const readingByBookId = new Map<
      string,
      { localUpdatedAt: string; serverUpdatedAt: string | null; pendingSync: boolean }
    >();
    const syncPayloadByBookId = new Map<string, string>();
    const readerPreferences = new Map<string, string>();
    const annotationsByBookId = new Map<string, StoredAnnotationRecord[]>();
    const bookmarksByBookId = new Map<string, StoredBookmarkRecord[]>();
    const historyByBookId = new Map<string, StoredReaderLocation[]>();

    if (!preserveMissing && typeof db.query === 'function') {
      const existingRows =
        (
          await db.query(
            `SELECT id, library_id, series_id, volume_id, chapter_id, title, author, series,
              pages, pages_read, created_at, last_read_at, download_path, download_status,
              file_size, remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, sync_progress
            FROM books WHERE server_id=?`,
            [serverId],
          )
        ).values ?? [];
      for (const row of existingRows) {
        const snapshot: ExistingBookSnapshot = {
          id: String(row.id),
          libraryId: Number(row.library_id),
          seriesId: Number(row.series_id),
          volumeId: Number(row.volume_id),
          chapterId: Number(row.chapter_id),
          title: String(row.title),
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
          fileSize: row.file_size == null ? null : Number(row.file_size),
          remoteFileSize: row.remote_file_size == null ? null : Number(row.remote_file_size),
          downloadedBytes: row.downloaded_bytes == null ? null : Number(row.downloaded_bytes),
          downloadedPages: row.downloaded_pages == null ? null : Number(row.downloaded_pages),
          chapterKey: row.chapter_key ? String(row.chapter_key) : null,
          syncProgress: Number(row.sync_progress ?? 1) !== 0,
        };
        existingById.set(snapshot.id, snapshot);
      }
      remapped = matchBookLineage([...existingById.values()], books);

      if (remapped.size > 0) {
        const prefKeysToLoad: string[] = [];
        for (const [oldId, newId] of remapped) {
          for (const prefix of READER_PREFERENCE_PREFIXES) {
            prefKeysToLoad.push(`${prefix}${oldId}`, `${prefix}${newId}`);
          }
        }
        const prefChunks: Promise<DBSQLiteValues>[] = [];
        for (let offset = 0; offset < prefKeysToLoad.length; offset += 450) {
          const chunk = prefKeysToLoad.slice(offset, offset + 450);
          prefChunks.push(
            db.query(
              `SELECT key, value FROM preferences WHERE key IN (${chunk.map(() => '?').join(', ')})`,
              chunk,
            ),
          );
        }
        const remappedBookIds = [...new Set([...remapped.keys(), ...remapped.values()])];
        const queryStudyTable = async (
          tableName: string,
          orderBy: string,
        ): Promise<Record<string, unknown>[]> => {
          const rows: Record<string, unknown>[] = [];
          for (let offset = 0; offset < remappedBookIds.length; offset += 450) {
            const chunk = remappedBookIds.slice(offset, offset + 450);
            try {
              const result = await db.query!(
                `SELECT * FROM ${tableName} WHERE book_id IN (${chunk.map(() => '?').join(', ')}) ${orderBy}`,
                chunk,
              );
              for (const row of result.values ?? []) {
                rows.push(row as Record<string, unknown>);
              }
            } catch (error) {
              if (isMissingTableError(error, tableName)) return [];
              throw error;
            }
          }
          return rows;
        };
        const [readingRows, queueRows, annotationRows, bookmarkRows, historyRows, ...prefResults] =
          await Promise.all([
            db.query(
              `SELECT book_id, local_updated_at, server_updated_at, pending_sync
            FROM reading_state WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
              [serverId],
            ),
            db.query(
              `SELECT book_id, payload_json
            FROM sync_queue WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
              [serverId],
            ),
            queryStudyTable('annotations', 'ORDER BY created_at ASC, id ASC'),
            queryStudyTable('bookmarks', 'ORDER BY saved_at DESC, id ASC'),
            queryStudyTable('reading_history', 'ORDER BY saved_at DESC, id ASC'),
            ...prefChunks,
          ]);
        for (const row of readingRows.values ?? []) {
          readingByBookId.set(String(row.book_id), {
            localUpdatedAt: String(row.local_updated_at),
            serverUpdatedAt: row.server_updated_at
              ? normalizeKavitaUtcTimestamp(String(row.server_updated_at))
              : null,
            pendingSync: Number(row.pending_sync) === 1,
          });
        }
        for (const row of queueRows.values ?? []) {
          syncPayloadByBookId.set(String(row.book_id), String(row.payload_json));
        }
        for (const row of annotationRows) {
          const record = mapAnnotationRow(row);
          const list = annotationsByBookId.get(record.bookId) ?? [];
          list.push(record);
          annotationsByBookId.set(record.bookId, list);
        }
        for (const row of bookmarkRows) {
          const record = mapBookmarkRow(row);
          const list = bookmarksByBookId.get(record.bookId) ?? [];
          list.push(record);
          bookmarksByBookId.set(record.bookId, list);
        }
        for (const row of historyRows) {
          const bookId = String(row.book_id);
          const list = historyByBookId.get(bookId) ?? [];
          list.push({
            id: String(row.id),
            cfi: String(row.cfi),
            href: String(row.href),
            percentage: Number(row.percentage ?? 0),
            label: String(row.label),
            savedAt: String(row.saved_at),
          });
          historyByBookId.set(bookId, list);
        }
        for (const prefRows of prefResults) {
          for (const row of prefRows.values ?? []) {
            readerPreferences.set(String(row.key), String(row.value));
          }
        }
        if (!resetting && reconcileGeneration === databaseResetGeneration) {
          for (const key of prefKeysToLoad) {
            const pending = pendingNativePreferences.get(key);
            if (pending === undefined) continue;
            const parsed = matchReaderPreferenceKey(key);
            const existing = readerPreferences.get(key);
            readerPreferences.set(
              key,
              parsed && existing !== undefined
                ? (mergeReaderPreferenceValue(parsed.prefix, existing, pending.value) ??
                    pending.value)
                : pending.value,
            );
          }
        }
      }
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

    const remappedFromNewId = new Map<string, string>();
    for (const [oldId, newId] of remapped) remappedFromNewId.set(newId, oldId);
    const incomingById = new Map<string, BookRecord>();
    const began = normalizedSnapshotStartedAt ? Date.parse(normalizedSnapshotStartedAt) : Infinity;

    const tasks: capTask[] = [];
    if (!preserveMissing) {
      tasks.push({
        statement: 'UPDATE books SET remote_available=0 WHERE server_id=? AND remote_available=1',
        values: [serverId],
      });
    }

    const mergedPagesReadByNewId = new Map<string, number>();
    for (const book of books) {
      const normalizedBookLastReadAt = normalizeKavitaUtcTimestamp(book.lastReadAt);
      incomingById.set(book.id, book);
      const oldId = remappedFromNewId.get(book.id);
      const oldRow = oldId ? existingById.get(oldId) : undefined;
      if (!oldRow || !oldId) {
        tasks.push(
          replaceBookTask(
            serverId,
            { ...book, lastReadAt: normalizedBookLastReadAt, remoteAvailable: true },
            refreshedAt,
            normalizedSnapshotStartedAt,
          ),
        );
        continue;
      }
      const oldReading = readingByBookId.get(oldId);
      const pending = syncPayloadByBookId.has(oldId) || oldReading?.pendingSync === true;
      const localUpdatedAt = normalizeKavitaUtcTimestamp(oldReading?.localUpdatedAt);
      const serverUpdatedAt = normalizeKavitaUtcTimestamp(oldReading?.serverUpdatedAt);
      const changedDuringRefresh =
        Boolean(oldReading) &&
        ((localUpdatedAt !== null && Date.parse(localUpdatedAt) >= began) ||
          (serverUpdatedAt !== null && Date.parse(serverUpdatedAt) >= began));
      const remappedWithLocalProgress =
        book.pagesRead === 0 &&
        !normalizedBookLastReadAt &&
        (oldRow.pagesRead > 0 || Boolean(oldReading));
      const localOnlyProgress = book.syncProgress === false || oldRow.syncProgress === false;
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
      const scaledOldPagesRead =
        oldRow.pages > 0 && oldRow.pagesRead >= oldRow.pages && book.pages > oldRow.pages
          ? book.pages
          : oldRow.pagesRead;
      const nextPagesRead = preserveProgress ? scaledOldPagesRead : book.pagesRead;
      mergedPagesReadByNewId.set(book.id, nextPagesRead);
      tasks.push(
        replaceBookTask(
          serverId,
          {
            ...book,
            ...(book.syncProgress !== undefined
              ? { syncProgress: book.syncProgress !== false }
              : oldRow.syncProgress === false
                ? { syncProgress: false }
                : {}),
            remoteAvailable: true,
            downloadPath: book.downloadPath ?? oldRow.downloadPath,
            downloadStatus: oldHasDownload ? 'available' : book.downloadStatus,
            fileSize: oldHasDownload ? (downloadedBytes ?? oldRow.fileSize) : remoteFileSize,
            remoteFileSize,
            downloadedBytes,
            downloadedPages,
            chapterKey: book.chapterKey ?? oldRow.chapterKey ?? null,
            pagesRead: nextPagesRead,
            lastReadAt: preserveReadDate ? oldRow.lastReadAt : normalizedBookLastReadAt,
          },
          refreshedAt,
          normalizedSnapshotStartedAt,
        ),
      );
    }

    for (const [oldId, newId] of remapped) {
      const newBook = incomingById.get(newId);
      if (!newBook) continue;
      if (readingByBookId.has(oldId)) {
        tasks.push(
          newBook.syncProgress === false
            ? {
                statement:
                  'UPDATE OR REPLACE reading_state SET book_id=?, pending_sync=0 WHERE book_id=?',
                values: [newId, oldId],
              }
            : {
                statement: 'UPDATE OR REPLACE reading_state SET book_id=? WHERE book_id=?',
                values: [newId, oldId],
              },
        );
      }
      const oldPayloadJson = syncPayloadByBookId.get(oldId);
      if (oldPayloadJson !== undefined && newBook.syncProgress !== false) {
        const rewrittenPayload = updatePendingProgressRouting(oldPayloadJson, {
          libraryId: newBook.libraryId,
          seriesId: newBook.seriesId,
          volumeId: newBook.volumeId,
          chapterId: newBook.chapterId,
          pages: newBook.pages,
          pagesRead: mergedPagesReadByNewId.get(newId) ?? newBook.pagesRead,
        });
        tasks.push({
          statement: `UPDATE OR REPLACE sync_queue
            SET book_id=?, payload_json=?, attempt_count=0, last_attempt_at=NULL, last_error=NULL
            WHERE book_id=?`,
          values: [newId, rewrittenPayload, oldId],
        });
      } else if (newBook.syncProgress === false) {
        tasks.push({
          statement: 'DELETE FROM sync_queue WHERE book_id IN (?, ?)',
          values: [oldId, newId],
        });
      }
      let hadOldPreference = false;
      for (const prefix of READER_PREFERENCE_PREFIXES) {
        const oldKey = `${prefix}${oldId}`;
        const newKey = `${prefix}${newId}`;
        if (readerPreferences.has(oldKey)) hadOldPreference = true;
        const mergedPref = mergeReaderPreferenceValue(
          prefix,
          readerPreferences.get(oldKey),
          readerPreferences.get(newKey),
        );
        if (mergedPref !== undefined && readerPreferences.has(oldKey)) {
          readerPreferences.set(newKey, mergedPref);
          tasks.push({
            statement: `INSERT INTO preferences (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            values: [newKey, mergedPref, refreshedAt],
          });
        }
      }
      if (hadOldPreference) {
        tasks.push({
          statement: 'DELETE FROM preferences WHERE key IN (?, ?, ?)',
          values: [
            `readerBookmarks:${oldId}`,
            `readerAnnotations:${oldId}`,
            `readerHistory:${oldId}`,
          ],
        });
      }
      const oldAttemptPrefix = annotationCreateAttemptBookPrefix(oldId);
      const newAttemptPrefix = annotationCreateAttemptBookPrefix(newId);
      tasks.push({
        statement: `UPDATE OR REPLACE preferences
          SET key = (? || substr(key, ?))
          WHERE substr(key, 1, ?) = ?`,
        values: [
          newAttemptPrefix,
          oldAttemptPrefix.length + 1,
          oldAttemptPrefix.length,
          oldAttemptPrefix,
        ],
      });
      const oldAnnotations = annotationsByBookId.get(oldId) ?? [];
      if (oldAnnotations.length > 0) {
        const newAnnotations = annotationsByBookId.get(newId) ?? [];
        if (newAnnotations.length === 0) {
          tasks.push({
            statement: 'UPDATE annotations SET book_id=? WHERE book_id=?',
            values: [newId, oldId],
          });
        } else {
          const mergedAnnotations = mergeRemappedAnnotationRecords(
            newId,
            oldAnnotations,
            newAnnotations,
          );
          tasks.push({
            statement: 'DELETE FROM annotations WHERE book_id IN (?, ?)',
            values: [oldId, newId],
          });
          for (const record of mergedAnnotations) {
            tasks.push(insertAnnotationRecordTask(record));
          }
        }
      }
      const oldBookmarks = bookmarksByBookId.get(oldId) ?? [];
      if (oldBookmarks.length > 0) {
        const newBookmarks = bookmarksByBookId.get(newId) ?? [];
        if (newBookmarks.length === 0) {
          tasks.push({
            statement: 'UPDATE bookmarks SET book_id=? WHERE book_id=?',
            values: [newId, oldId],
          });
        } else {
          const mergedBookmarks = mergeRemappedBookmarkRecords(newId, oldBookmarks, newBookmarks);
          tasks.push({
            statement: 'DELETE FROM bookmarks WHERE book_id IN (?, ?)',
            values: [oldId, newId],
          });
          for (const record of mergedBookmarks) {
            tasks.push(insertBookmarkRecordTask(record));
          }
        }
      }
      const oldHistory = historyByBookId.get(oldId) ?? [];
      if (oldHistory.length > 0) {
        const newHistory = historyByBookId.get(newId) ?? [];
        if (newHistory.length === 0) {
          tasks.push({
            statement: 'UPDATE OR REPLACE reading_history SET book_id=? WHERE book_id=?',
            values: [newId, oldId],
          });
        } else {
          const mergedHistory = mergeRemappedHistoryEntries(oldHistory, newHistory);
          tasks.push({
            statement: 'DELETE FROM reading_history WHERE book_id IN (?, ?)',
            values: [oldId, newId],
          });
          for (const entry of mergedHistory) {
            tasks.push({
              statement: `INSERT INTO reading_history
                (book_id, id, cfi, href, percentage, label, saved_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
              values: [
                newId,
                entry.id,
                entry.cfi,
                entry.href,
                entry.percentage,
                entry.label,
                entry.savedAt,
              ],
            });
          }
        }
      }
      tasks.push({
        statement: 'DELETE FROM books WHERE id=?',
        values: [oldId],
      });
    }

    if (!preserveMissing) {
      tasks.push({
        statement: `DELETE FROM preferences WHERE key IN (
          SELECT 'readerBookmarks:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${retainedBookCondition}
          UNION ALL
          SELECT 'readerAnnotations:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${retainedBookCondition}
          UNION ALL
          SELECT 'readerHistory:' || id FROM books
            WHERE server_id=? AND remote_available=0 AND NOT ${retainedBookCondition}
        )
           OR EXISTS (
             SELECT 1 FROM books
             WHERE books.server_id=? AND books.remote_available=0 AND NOT ${retainedBookCondition}
               AND substr(preferences.key, 1, length(? || books.id || ?)) = (? || books.id || ?)
           )`,
        values: [
          serverId,
          serverId,
          serverId,
          serverId,
          ANNOTATION_CREATE_ATTEMPT_PREFIX,
          '\t',
          ANNOTATION_CREATE_ATTEMPT_PREFIX,
          '\t',
        ],
      });
      tasks.push({
        statement: `DELETE FROM books WHERE server_id=? AND remote_available=0
          AND NOT ${retainedBookCondition}`,
        values: [serverId],
      });
    }

    if (tasks.length > 0) {
      await runNativeStatementSet(db, tasks);
    }
    const epochStillActive =
      !resetting &&
      reconcileGeneration === databaseResetGeneration &&
      (targetEpoch === undefined || (connection === db && connectionGeneration === targetEpoch));
    if (epochStillActive && remapped.size > 0 && pendingNativePreferences.size > 0) {
      for (const [oldId, newId] of remapped) {
        for (const prefix of READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${oldId}`;
          const pendingOld = pendingNativePreferences.get(oldKey);
          if (!pendingOld) continue;
          const newKey = `${prefix}${newId}`;
          const pendingNew = pendingNativePreferences.get(newKey);
          const merged =
            mergeReaderPreferenceValue(
              prefix,
              pendingNew?.value ?? readerPreferences.get(newKey),
              pendingOld.value,
            ) ?? pendingOld.value;
          pendingNativePreferences.delete(oldKey);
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
      recordLineageRemaps(serverId, books, remapped);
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
  return {
    ...book,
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
}

function bookSelectColumns(includeDescription: boolean): string {
  return `id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
      cover_path, format, pages, pages_read, created_at, last_read_at, download_path,
      download_status, file_size, remote_file_size, downloaded_bytes, downloaded_pages,
      chapter_key, remote_available, sync_progress,
      CASE WHEN ${retainedBookCondition} THEN 1 ELSE 0 END AS has_local_data${includeDescription ? ', description_html' : ''}`;
}

function parseBookRow(row: Record<string, unknown>): BookRecord {
  const downloadPath = row.download_path ? String(row.download_path) : null;
  const downloadStatus = String(row.download_status);
  const hasDownload = Boolean(downloadPath) || downloadStatus === 'available';
  const pages = Number(row.pages ?? 0);
  const fileSize = row.file_size == null ? null : Number(row.file_size);
  const remoteFileSize =
    row.remote_file_size == null
      ? row.downloaded_bytes == null
        ? fileSize
        : null
      : Number(row.remote_file_size);
  const downloadedBytes =
    row.downloaded_bytes == null ? (hasDownload ? fileSize : null) : Number(row.downloaded_bytes);
  const downloadedPages =
    row.downloaded_pages == null
      ? hasDownload && pages > 0
        ? pages
        : null
      : Number(row.downloaded_pages);
  return {
    id: String(row.id),
    serverId: String(row.server_id),
    libraryId: Number(row.library_id),
    seriesId: Number(row.series_id),
    volumeId: Number(row.volume_id),
    chapterId: Number(row.chapter_id),
    title: String(row.title),
    author: row.author ? String(row.author) : null,
    series: row.series ? String(row.series) : null,
    descriptionHtml: row.description_html ? String(row.description_html) : null,
    coverKey: row.cover_path ? String(row.cover_path) : null,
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
    downloadOutdated: isBookDownloadOutdated({
      downloadPath,
      downloadStatus,
      pages,
      remoteFileSize,
      downloadedBytes,
      downloadedPages,
    }),
    hasLocalData: row.has_local_data == null ? hasDownload : Number(row.has_local_data) !== 0,
    ...(row.chapter_key ? { chapterKey: String(row.chapter_key) } : {}),
    ...(row.sync_progress != null && Number(row.sync_progress) === 0
      ? { syncProgress: false }
      : {}),
    remoteAvailable: Number(row.remote_available ?? 1) !== 0,
  };
}

export async function getBooks(
  serverId: string,
  { includeDescription = true } = {},
): Promise<BookRecord[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    return state.books
      .filter((book) => book.serverId === serverId)
      .map((book) => formatBrowserBook(state, book, includeDescription));
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT ${bookSelectColumns(includeDescription)}
      FROM books WHERE server_id = ?`,
    [serverId],
  );
  return (result.values ?? []).map((row) => parseBookRow(row as Record<string, unknown>));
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

export async function isBookSyncEligible(bookId: string): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const targetId = resolveBrowserBookId(state, bookId);
    const book = state.books.find((item) => item.id === targetId);
    return !book || (book.remoteAvailable !== false && book.syncProgress !== false);
  }
  const db = await openDatabase();
  const targetId = await resolveNativeRemappedBookId(db, bookId);
  const result = await executeNativeQuery(
    db,
    'SELECT remote_available, sync_progress FROM books WHERE id = ? LIMIT 1',
    [targetId],
  );
  const row = result.values?.[0] as Record<string, unknown> | undefined;
  if (!row) return true;
  return Number(row.remote_available ?? 1) !== 0 && Number(row.sync_progress ?? 1) !== 0;
}

export async function markDownloaded(
  bookId: string,
  path: string,
  size: number,
  baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
): Promise<void> {
  const baselineBytes = baseline?.downloadedBytes ?? size;
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = state.books.some((item) => item.id === bookId)
        ? bookId
        : resolveRemappedBookId(bookId);
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        const previouslyUndownloaded = !book.downloadPath && book.downloadStatus === 'none';
        const remoteFileSize =
          book.remoteFileSize !== undefined
            ? book.remoteFileSize
            : previouslyUndownloaded
              ? (book.fileSize ?? null)
              : null;
        const downloadedPages =
          baseline?.downloadedPages !== undefined
            ? baseline.downloadedPages
            : book.pages > 0
              ? book.pages
              : null;
        return {
          ...book,
          downloadPath: path,
          downloadStatus: 'available',
          fileSize: size,
          remoteFileSize,
          downloadedBytes: baselineBytes,
          downloadedPages,
          downloadOutdated: isBookDownloadOutdated({
            downloadPath: path,
            downloadStatus: 'available',
            pages: book.pages,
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
      [path, size, baselineBytes, baseline?.downloadedPages ?? null, effectiveId],
    );
  });
}

export interface StoredReadingState {
  cfi: string;
  xpath: string | null;
  percentage: number;
  localUpdatedAt: string;
  syncedLocalUpdatedAt: string | null;
  serverUpdatedAt: string | null;
  pendingSync: boolean;
  /** Monotonic reading revision, retained after the queue row is acknowledged. */
  syncRevision?: number | null;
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
  (book_id,cfi,kavita_xpath,percentage,local_updated_at,pending_sync,sync_revision)
  SELECT ?,?,?,?,?,1,1 WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
  kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,
  local_updated_at=excluded.local_updated_at,pending_sync=1,
  sync_revision=reading_state.sync_revision+1`;

const localOnlyReadingStateUpsertStatement = `INSERT INTO reading_state
  (book_id,cfi,kavita_xpath,percentage,local_updated_at,pending_sync,sync_revision)
  SELECT ?,?,?,?,?,0,1 WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
  kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,
  local_updated_at=excluded.local_updated_at,pending_sync=0,
  sync_revision=reading_state.sync_revision+1`;

const syncQueueUpsertStatement = `INSERT INTO sync_queue
  (book_id,payload_json,created_at,updated_at,revision)
  SELECT ?,?,?,?,COALESCE((SELECT sync_revision FROM reading_state WHERE book_id=?),1)
  WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET payload_json=excluded.payload_json,
  attempt_count=0,last_attempt_at=NULL,last_error=NULL,
  updated_at=excluded.updated_at,revision=excluded.revision`;

function createReadingStateTask(
  bookId: string,
  cfi: string,
  xpath: string | null,
  percentage: number,
  updatedAt: string,
  pendingSync = true,
): capTask {
  return {
    statement: pendingSync ? readingStateUpsertStatement : localOnlyReadingStateUpsertStatement,
    values: [bookId, cfi, xpath, percentage, updatedAt, bookId],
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
    const state = readBrowserState();
    const readingState = state.readingState[bookId];
    if (!readingState) return null;
    return {
      ...readingState,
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
): Promise<void> {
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
      const hasDownload = Boolean(target.downloadPath) || target.downloadStatus === 'available';
      const downloadedPages = hasDownload
        ? (book.downloadedPages ?? stored.downloadedPages ?? null)
        : null;
      const pagesRead = toKavitaPageNumber(
        percentage,
        target.pages || book.pages,
        spineIndex,
        downloadedPages,
      );
      const syncRevision =
        Math.max(
          Number(state.readingState[effectiveId]?.syncRevision ?? 0),
          Number(state.syncQueue[effectiveId]?.revision ?? 0),
        ) + 1;
      state.readingState[effectiveId] = {
        cfi,
        xpath,
        percentage,
        localUpdatedAt: now,
        syncedLocalUpdatedAt: state.readingState[effectiveId]?.syncedLocalUpdatedAt ?? null,
        serverUpdatedAt: state.readingState[effectiveId]?.serverUpdatedAt ?? null,
        pendingSync: shouldSync,
        syncRevision,
      };
      if (shouldSync) {
        state.syncQueue[effectiveId] = {
          bookId: effectiveId,
          payloadJson: JSON.stringify({
            libraryId: target.libraryId,
            seriesId: target.seriesId,
            volumeId: target.volumeId,
            chapterId: target.chapterId,
            pageNum: pagesRead,
            bookScrollId: xpath,
          }),
          serverId: target.serverId,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: state.syncQueue[effectiveId]?.createdAt ?? now,
          updatedAt: now,
          revision: syncRevision,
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
          hasDownload && row.downloaded_pages != null ? Number(row.downloaded_pages) : null;
      }
    }
    const pagesRead = toKavitaPageNumber(percentage, totalPages, spineIndex, downloadedPages);
    if (!shouldSync) {
      await runNativeStatementSet(db, [
        createReadingStateTask(targetBook.id, cfi, xpath, percentage, now, false),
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
      bookScrollId: xpath,
    };
    await runNativeStatementSet(db, [
      createReadingStateTask(targetBook.id, cfi, xpath, percentage, now),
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
      const syncRevision =
        Math.max(
          Number(state.readingState[effectiveId]?.syncRevision ?? 0),
          Number(state.syncQueue[effectiveId]?.revision ?? 0),
        ) + 1;
      updateBrowserBookProgress(state, effectiveId, completedPages, now);
      state.readingState[effectiveId] = {
        cfi: '',
        xpath: null,
        percentage: 1,
        localUpdatedAt: now,
        syncedLocalUpdatedAt: state.readingState[effectiveId]?.syncedLocalUpdatedAt ?? null,
        serverUpdatedAt: state.readingState[effectiveId]?.serverUpdatedAt ?? null,
        pendingSync: shouldSync,
        syncRevision,
      };
      if (shouldSync) {
        state.syncQueue[effectiveId] = {
          bookId: effectiveId,
          payloadJson: JSON.stringify(payload),
          serverId: target.serverId,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: state.syncQueue[effectiveId]?.createdAt ?? now,
          updatedAt: now,
          revision: syncRevision,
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
      createReadingStateTask(targetBook.id, '', null, 1, now, shouldSync),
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
}

type BookProgressRouting = Pick<BookRecord, 'libraryId' | 'seriesId' | 'volumeId' | 'chapterId'> &
  Partial<Pick<BookRecord, 'pages' | 'pagesRead'>>;

function updatePendingProgressRouting(payloadJson: string, book: BookProgressRouting): string {
  try {
    const payload: unknown = JSON.parse(payloadJson);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payloadJson;
    const record = payload as Record<string, unknown>;
    const completed =
      typeof book.pages === 'number' &&
      book.pages > 0 &&
      typeof book.pagesRead === 'number' &&
      book.pagesRead >= book.pages &&
      !record.bookScrollId &&
      typeof record.pageNum === 'number' &&
      record.pageNum > 0 &&
      record.pageNum < book.pages;
    return JSON.stringify({
      ...record,
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      ...(completed ? { pageNum: book.pages } : {}),
    });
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
    if (
      !book ||
      book.serverId !== serverId ||
      book.remoteAvailable === false ||
      book.syncProgress === false ||
      row.serverId !== book.serverId
    ) {
      return [];
    }
    return [{ bookId, row, book }];
  });
}

export interface SyncStatus {
  pendingCount: number;
  failedCount: number;
  lastError: string | null;
  lastUpdatedAt: string | null;
}

export async function getPendingSync(serverId: string): Promise<PendingSyncItem[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    return getBrowserSyncRows(state, serverId)
      .sort((a, b) => a.row.updatedAt.localeCompare(b.row.updatedAt))
      .map(({ bookId, row, book }) => ({
        bookId,
        payload: updatePendingProgressRouting(row.payloadJson, book),
        updatedAt: row.updatedAt,
        revision: row.revision,
      }));
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
      books.library_id,books.series_id,books.volume_id,books.chapter_id
    FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
    WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress!=0 ORDER BY sync_queue.updated_at`,
    [serverId],
  );
  return (result.values ?? []).map((row) => {
    const bookId = String(row.book_id);
    return {
      bookId,
      payload: updatePendingProgressRouting(String(row.payload_json), {
        libraryId: Number(row.library_id),
        seriesId: Number(row.series_id),
        volumeId: Number(row.volume_id),
        chapterId: Number(row.chapter_id),
      }),
      updatedAt: String(row.updated_at),
      revision: Number(row.revision),
    };
  });
}

function summarizeSyncRows(
  rows: ReadonlyArray<{ updatedAt: string | null; lastError: string | null }>,
): SyncStatus {
  const firstFailed = rows.find((row) => Boolean(row.lastError));
  return {
    pendingCount: rows.length,
    failedCount: rows.filter((row) => Boolean(row.lastError)).length,
    lastError: firstFailed?.lastError ?? null,
    lastUpdatedAt: rows[0]?.updatedAt ?? null,
  };
}

export async function getSyncStatus(serverId: string): Promise<SyncStatus> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const activeBookIds = new Set(
      state.books
        .filter(
          (book) =>
            book.serverId === serverId &&
            book.remoteAvailable !== false &&
            book.syncProgress !== false,
        )
        .map((book) => book.id),
    );
    const entries: Array<{ updatedAt: string; lastError: string | null }> = [
      ...getBrowserSyncRows(state, serverId).map(({ row }) => ({
        updatedAt: row.updatedAt,
        lastError: row.lastError || null,
      })),
    ];
    for (const bookId of activeBookIds) {
      for (const item of state.annotations[bookId] ?? []) {
        if (item.syncState !== 'synced') {
          entries.push({ updatedAt: item.updatedAt, lastError: item.lastError || null });
        }
      }
      for (const item of state.bookmarks[bookId] ?? []) {
        if (item.syncState !== 'synced') {
          entries.push({ updatedAt: item.updatedAt, lastError: item.lastError || null });
        }
      }
    }
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summarizeSyncRows(entries);
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT updated_at, last_error FROM (
      SELECT sync_queue.updated_at AS updated_at, sync_queue.last_error AS last_error
        FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
        WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress!=0
      UNION ALL
      SELECT annotations.updated_at AS updated_at, annotations.last_error AS last_error
        FROM annotations CROSS JOIN books ON books.id=annotations.book_id
        WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress!=0 AND annotations.sync_state!='synced'
      UNION ALL
      SELECT bookmarks.updated_at AS updated_at, bookmarks.last_error AS last_error
        FROM bookmarks CROSS JOIN books ON books.id=bookmarks.book_id
        WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress!=0 AND bookmarks.sync_state!='synced'
    ) ORDER BY updated_at DESC`,
    [serverId, serverId, serverId],
  );
  return summarizeSyncRows(
    (result.values ?? []).map((row) => ({
      updatedAt: row.updated_at ? String(row.updated_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
    })),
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
): NormalizedRemoteProgress {
  const now = new Date().toISOString();
  const remoteUpdatedAt = normalizeKavitaUtcTimestamp(remote.lastModifiedUtc);
  const serverUpdatedAt = remoteUpdatedAt ?? now;
  const pagesRead = Math.max(0, Math.min(book.pages, remote.pageNum));
  const percentage = book.pages > 0 ? Math.min(0.999, pagesRead / book.pages) : 0;
  const xpath = remote.bookScrollId ?? null;
  const hasRemoteProgress = remote.pageNum > 0 || Boolean(xpath);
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
      localUpdatedAt: now,
      syncedLocalUpdatedAt: now,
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

export async function saveRemoteProgress(
  book: BookRecord,
  remote: KavitaProgress,
  expected: StoredReadingState | null,
  resolvedCfi = '',
): Promise<boolean> {
  const normalized = normalizeRemoteProgress(book, remote, (expected?.syncRevision ?? 0) + 1);
  normalized.readingState.cfi = resolvedCfi;
  const matches = (current: StoredReadingState | null) =>
    !expected?.pendingSync &&
    !current?.pendingSync &&
    current?.localUpdatedAt === expected?.localUpdatedAt &&
    (current?.syncRevision ?? 0) === (expected?.syncRevision ?? 0);

  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      if (
        state.syncQueue[book.id] ||
        !state.books.some((item) => item.id === book.id) ||
        !matches(state.readingState[book.id] ?? null)
      )
        return false;
      applyBrowserRemoteProgress(state, book.id, normalized);
    });
  }

  return withNativeWrite(false, async (db) => {
    if (!matches(await queryNativeReadingState(db, book.id))) return false;
    const queue = await db.query('SELECT 1 FROM sync_queue WHERE book_id=?', [book.id]);
    if (queue.values?.length) return false;
    const changes = await runNativeStatementSet(db, [
      {
        statement: `INSERT INTO reading_state
          (book_id,cfi,kavita_xpath,percentage,local_updated_at,synced_local_updated_at,
          server_page_num,server_xpath,server_updated_at,pending_sync,sync_revision)
          SELECT ?,?,?,?,?,?,?,?,?,0,? WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
          ON CONFLICT(book_id) DO UPDATE SET cfi=excluded.cfi,
          kavita_xpath=excluded.kavita_xpath,percentage=excluded.percentage,
          local_updated_at=excluded.local_updated_at,synced_local_updated_at=excluded.synced_local_updated_at,
          server_page_num=excluded.server_page_num,server_xpath=excluded.server_xpath,
          server_updated_at=excluded.server_updated_at,pending_sync=0,sync_revision=excluded.sync_revision`,
        values: [
          book.id,
          normalized.readingState.cfi,
          normalized.xpath,
          normalized.percentage,
          normalized.now,
          normalized.now,
          remote.pageNum,
          normalized.xpath,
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

/**
 * Accept the server side of an open-progress conflict, but only if the exact
 * local queue revision shown to the user is still pending.
 */
export async function acceptRemoteProgress(
  book: BookRecord,
  remote: KavitaProgress,
  expectedRevision: number,
  expectedUpdatedAt: string,
): Promise<boolean> {
  const normalized = normalizeRemoteProgress(book, remote, expectedRevision);

  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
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
      delete state.syncQueue[book.id];
      applyBrowserRemoteProgress(state, book.id, normalized);
    });
  }

  return withNativeWrite(false, async (db) => {
    await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state SET cfi='',kavita_xpath=?,percentage=?,local_updated_at=?,
          synced_local_updated_at=?,server_page_num=?,server_xpath=?,server_updated_at=?,pending_sync=0
          WHERE book_id=? AND pending_sync=1 AND local_updated_at=? AND sync_revision=?
          AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND revision=? AND updated_at=?)`,
        values: [
          normalized.xpath,
          normalized.percentage,
          normalized.now,
          normalized.now,
          remote.pageNum,
          normalized.xpath,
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
            AND cfi='' AND local_updated_at=?)`,
        values: [book.id, expectedRevision, expectedUpdatedAt, book.id, normalized.now],
      },
      {
        statement: `UPDATE books SET pages_read=?,last_read_at=?
          WHERE id=? AND EXISTS (
            SELECT 1 FROM reading_state WHERE book_id=? AND cfi=''
            AND local_updated_at=? AND pending_sync=0
          )`,
        values: [normalized.pagesRead, normalized.lastReadAt, book.id, book.id, normalized.now],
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
      String(adopted.cfi) === '' &&
      String(adopted.local_updated_at) === normalized.now &&
      Number(adopted.pending_sync) === 0 &&
      String(adopted.server_updated_at) === normalized.serverUpdatedAt,
    );
  });
}

export async function confirmSync(
  bookId: string,
  serverUpdatedAt: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
): Promise<void> {
  const normalizedServerUpdatedAt =
    normalizeKavitaUtcTimestamp(serverUpdatedAt) ?? new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      if (
        state.syncQueue[bookId]?.revision !== expectedRevision ||
        state.syncQueue[bookId]?.updatedAt !== expectedUpdatedAt
      ) {
        return false;
      }
      delete state.syncQueue[bookId];
      if (state.readingState[bookId]) {
        state.readingState[bookId] = {
          ...state.readingState[bookId],
          pendingSync: false,
          syncedLocalUpdatedAt: expectedUpdatedAt,
          serverUpdatedAt: normalizedServerUpdatedAt,
          syncRevision: expectedRevision,
        };
      }
    });
    return;
  }
  await runNativeWriteTransaction([
    {
      statement: `UPDATE reading_state SET pending_sync=0,synced_local_updated_at=?,
        server_updated_at=? WHERE book_id=? AND local_updated_at=?
        AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=?)`,
      values: [
        expectedUpdatedAt,
        normalizedServerUpdatedAt,
        bookId,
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
}

export async function markSyncFailure(
  bookId: string,
  error: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const row = state.syncQueue[bookId];
      if (row?.revision !== expectedRevision || row.updatedAt !== expectedUpdatedAt) return false;
      row.attemptCount += 1;
      row.lastAttemptAt = new Date().toISOString();
      row.lastError = error.slice(0, 240);
    });
    return;
  }
  await runNativeWriteStatement(
    `UPDATE sync_queue SET attempt_count=attempt_count+1,last_attempt_at=?,last_error=?
    WHERE book_id=? AND updated_at=? AND revision=?`,
    [new Date().toISOString(), error.slice(0, 240), bookId, expectedUpdatedAt, expectedRevision],
  );
}

export async function removeDownload(bookId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = state.books.some((item) => item.id === bookId)
        ? bookId
        : resolveRemappedBookId(bookId);
      state.books = state.books.flatMap((book) => {
        if (book.id !== targetId) return [book];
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
    const effectiveId = await resolveNativeRemappedBookId(db, bookId);
    await runNativeStatementSet(db, [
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
          'readerHistory:' || ?
        ) AND EXISTS (
          SELECT 1 FROM books WHERE id=? AND remote_available=0 AND NOT ${retainedBookCondition}
        )`,
        values: [effectiveId, effectiveId, effectiveId, effectiveId],
      },
      {
        statement: `DELETE FROM books WHERE id=? AND remote_available=0 AND NOT ${retainedBookCondition}`,
        values: [effectiveId],
      },
    ]);
  });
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
      for (const [key, entry] of snapshot) {
        const parsed = recentLineageRemaps.size > 0 ? matchReaderPreferenceKey(key) : null;
        if (parsed && resolveRemappedBookId(parsed.bookId) !== parsed.bookId) {
          const effectiveId = await resolveNativeRemappedBookId(db, parsed.bookId);
          if (effectiveId !== parsed.bookId) {
            const targetKey = `${parsed.prefix}${effectiveId}`;
            let existingTarget = batchValues.get(targetKey);
            if (existingTarget === undefined) {
              const targetRows = await db.query('SELECT value FROM preferences WHERE key=?', [
                targetKey,
              ]);
              const storedValue = targetRows.values?.[0]?.value;
              if (typeof storedValue === 'string') existingTarget = storedValue;
            }
            const merged =
              mergeReaderPreferenceValue(parsed.prefix, existingTarget, entry.value) ?? entry.value;
            batchValues.set(targetKey, merged);
            continue;
          }
        }
        const existing = batchValues.get(key);
        if (existing !== undefined && parsed) {
          batchValues.set(
            key,
            mergeReaderPreferenceValue(parsed.prefix, existing, entry.value) ?? entry.value,
          );
        } else {
          batchValues.set(key, entry.value);
        }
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
      await db.run(
        `INSERT INTO preferences (key,value,updated_at)
        VALUES ${Array.from(batchValues, () => '(?,?,?)').join(', ')}
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        Array.from(batchValues, ([key, value]) => [key, value, now]).flat(),
      );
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
    const { preferences } = readBrowserState();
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

export async function setPreference(key: string, value: string): Promise<void> {
  await setPreferences(new Map([[key, value]]));
}

export async function setPreferences(preferences: ReadonlyMap<string, string>): Promise<void> {
  if (preferences.size === 0) return;
  if (!Capacitor.isNativePlatform()) {
    let nextTheme: string | undefined;
    let nextMode: string | undefined;
    updateBrowserState((state) => {
      for (const [key, value] of preferences) {
        const parsed = recentLineageRemaps.size > 0 ? matchReaderPreferenceKey(key) : null;
        if (parsed && !state.books.some((item) => item.id === parsed.bookId)) {
          const candidateId = resolveRemappedBookId(parsed.bookId);
          if (
            candidateId !== parsed.bookId &&
            state.books.some((item) => item.id === candidateId)
          ) {
            const targetKey = `${parsed.prefix}${candidateId}`;
            state.preferences[targetKey] =
              mergeReaderPreferenceValue(parsed.prefix, state.preferences[targetKey], value) ??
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

function createStudyId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function insertAnnotationRecordTask(
  record: StoredAnnotationRecord,
  conflictMode: 'replace' | 'abort' = 'replace',
  syncOnlyWhenBookSyncs = false,
): capTask {
  return {
    statement: `INSERT ${conflictMode === 'replace' ? 'OR REPLACE ' : ''}INTO annotations
      (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
       contains_spoiler, context, chapter_title, href, percentage, excerpt, note, created_at,
       updated_at, remote_updated_at, sync_state, sync_revision, attempt_count, last_attempt_at,
       last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${syncOnlyWhenBookSyncs ? "CASE WHEN COALESCE((SELECT sync_progress FROM books WHERE id = ?), 1) = 0 THEN 'synced' ELSE ? END" : '?'}, ?, ?, ?, ?)`,
    values: [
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
      record.href ?? null,
      typeof record.percentage === 'number' && Number.isFinite(record.percentage)
        ? Math.max(0, Math.min(1, record.percentage))
        : null,
      record.excerpt,
      record.note,
      record.createdAt,
      record.updatedAt,
      record.remoteUpdatedAt,
      ...(syncOnlyWhenBookSyncs ? [record.bookId, record.syncState] : [record.syncState]),
      record.syncRevision,
      record.attemptCount,
      record.lastAttemptAt,
      record.lastError,
    ],
  };
}

function insertBookmarkRecordTask(
  record: StoredBookmarkRecord,
  conflictMode: 'replace' | 'abort' = 'replace',
  syncOnlyWhenBookSyncs = false,
): capTask {
  return {
    statement: `INSERT ${conflictMode === 'replace' ? 'OR REPLACE ' : ''}INTO bookmarks
      (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label, excerpt,
       remote_title, remote_page_number, saved_at, updated_at, sync_state, sync_revision,
       attempt_count, last_attempt_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${syncOnlyWhenBookSyncs ? "CASE WHEN COALESCE((SELECT sync_progress FROM books WHERE id = ?), 1) = 0 THEN 'synced' ELSE ? END" : '?'}, ?, ?, ?, ?)`,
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
      ...(syncOnlyWhenBookSyncs ? [record.bookId, record.syncState] : [record.syncState]),
      record.syncRevision,
      record.attemptCount,
      record.lastAttemptAt,
      record.lastError,
    ],
  };
}

export interface BookAnnotationsGroup {
  book: BookRecord;
  annotations: StoredAnnotation[];
}

export interface SaveAnnotationInput {
  cfi: string;
  excerpt: string;
  note: string;
  xpath?: string | null | undefined;
  endingXPath?: string | null | undefined;
  pageNumber?: number | undefined;
  context?: string | null | undefined;
  chapterTitle?: string | null | undefined;
  chapter?: string | null | undefined;
  href?: string | null | undefined;
  percentage?: number | null | undefined;
  slotIndex?: number | undefined;
  containsSpoiler?: boolean | undefined;
}

export interface SaveBookmarkInput {
  cfi: string;
  href: string;
  percentage: number;
  label: string;
  xpath?: string | null | undefined;
  pageNumber?: number | undefined;
  excerpt?: string | undefined;
}

export interface PendingAnnotationSyncItem {
  id: string;
  bookId: string;
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  remoteId: number | null;
  xpath: string;
  endingXPath: string | null;
  pageNumber: number;
  slotIndex: number;
  containsSpoiler: boolean;
  context: string | null;
  chapterTitle: string | null;
  excerpt: string;
  note: string;
  syncState: Exclude<StudySyncState, 'synced'>;
  syncRevision: number;
  attemptCount: number;
  lastAttemptAt: string | null;
  updatedAt: string;
  ambiguousCreate?: AmbiguousAnnotationCreateAttempt | null;
}

export interface PendingBookmarkSyncItem {
  id: string;
  bookId: string;
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  remoteId: number | null;
  xpath: string | null;
  pageNumber: number;
  label: string;
  excerpt: string;
  remoteTitle: string | null;
  remotePageNumber: number | null;
  syncState: Exclude<StudySyncState, 'synced'>;
  syncRevision: number;
  updatedAt: string;
}

function resolveBrowserBookId(state: BrowserDatabaseState, bookId: string): string {
  if (state.books.some((book) => book.id === bookId)) return bookId;
  const candidate = resolveRemappedBookId(bookId);
  return state.books.some((book) => book.id === candidate) ? candidate : bookId;
}

export async function getBookAnnotations(bookId: string): Promise<StoredAnnotation[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const targetId = resolveBrowserBookId(state, bookId);
    const records = state.annotations[targetId] ?? [];
    return records
      .filter((record) => record.syncState !== 'pending_delete')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(toStoredAnnotation);
  }
  const db = await openDatabase();
  const queryAnnotations = async (targetId: string) => {
    const result = await db.query(
      `SELECT * FROM annotations
       WHERE book_id=? AND sync_state!='pending_delete'
       ORDER BY created_at ASC, id ASC`,
      [targetId],
    );
    return (result.values ?? []).map((row) =>
      toStoredAnnotation(mapAnnotationRow(row as Record<string, unknown>)),
    );
  };
  return enqueueNativeWrite(async () => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    return queryAnnotations(targetId);
  });
}

export async function getServerAnnotations(serverId: string): Promise<BookAnnotationsGroup[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const books = state.books
      .filter((book) => book.serverId === serverId)
      .sort((a, b) => a.title.localeCompare(b.title));
    const groups: BookAnnotationsGroup[] = [];
    for (const book of books) {
      const annotations = (state.annotations[book.id] ?? [])
        .filter((record) => record.syncState !== 'pending_delete')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(toStoredAnnotation);
      if (annotations.length > 0) {
        groups.push({ book: { ...book, descriptionHtml: null }, annotations });
      }
    }
    return groups;
  }
  const db = await openDatabase();
  const [books, rowsResult] = await Promise.all([
    getBooks(serverId, { includeDescription: false }),
    executeNativeQuery(
      db,
      `SELECT annotations.* FROM annotations
       CROSS JOIN books ON books.id = annotations.book_id
       WHERE books.server_id = ? AND annotations.sync_state != 'pending_delete'
       ORDER BY annotations.created_at ASC, annotations.id ASC`,
      [serverId],
    ),
  ]);
  const byBook = new Map<string, StoredAnnotation[]>();
  for (const raw of rowsResult.values ?? []) {
    const record = mapAnnotationRow(raw as Record<string, unknown>);
    const list = byBook.get(record.bookId) ?? [];
    list.push(toStoredAnnotation(record));
    byBook.set(record.bookId, list);
  }
  return books.flatMap((book) => {
    const annotations = byBook.get(book.id);
    return annotations && annotations.length > 0 ? [{ book, annotations }] : [];
  });
}

export async function getBookAnnotationCounts(serverId: string): Promise<Map<string, number>> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const counts = new Map<string, number>();
    for (const book of state.books) {
      if (book.serverId !== serverId) continue;
      const count = (state.annotations[book.id] ?? []).filter(
        (item) => item.syncState !== 'pending_delete',
      ).length;
      if (count > 0) counts.set(book.id, count);
    }
    return counts;
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT annotations.book_id AS book_id, COUNT(*) AS total
     FROM annotations CROSS JOIN books ON books.id = annotations.book_id
     WHERE books.server_id = ? AND annotations.sync_state != 'pending_delete'
     GROUP BY annotations.book_id`,
    [serverId],
  );
  return new Map((result.values ?? []).map((row) => [String(row.book_id), Number(row.total ?? 0)]));
}

export async function saveBookAnnotation(
  bookId: string,
  input: SaveAnnotationInput,
): Promise<StoredAnnotation | null> {
  const excerpt = input.excerpt.trim().slice(0, 500);
  if (!excerpt) return null;
  const now = new Date().toISOString();
  const fallback = cfiFallbackLocator(input.cfi);
  const xpath = input.xpath?.trim() || fallback.xpath;
  const endingXPath = input.endingXPath?.trim() || xpath;
  const pageNumber =
    typeof input.pageNumber === 'number' &&
    Number.isFinite(input.pageNumber) &&
    input.pageNumber >= 0
      ? Math.floor(input.pageNumber)
      : fallback.pageNumber;
  const chapterTitleInput = (input.chapterTitle ?? input.chapter)?.trim().slice(0, 240) || null;
  const hrefInput = input.href?.trim() || null;
  const percentageInput =
    typeof input.percentage === 'number' && Number.isFinite(input.percentage)
      ? Math.max(0, Math.min(1, input.percentage))
      : null;
  const record: StoredAnnotationRecord = {
    id: createStudyId(),
    bookId,
    remoteId: null,
    cfi: input.cfi,
    xpath,
    endingXPath,
    pageNumber,
    slotIndex:
      typeof input.slotIndex === 'number' && Number.isFinite(input.slotIndex)
        ? Math.max(0, Math.floor(input.slotIndex))
        : 0,
    containsSpoiler: Boolean(input.containsSpoiler),
    context: input.context?.trim().slice(0, 500) || excerpt,
    chapterTitle: chapterTitleInput,
    href: hrefInput,
    percentage: percentageInput,
    excerpt,
    note: input.note.trim().slice(0, 2000),
    createdAt: now,
    updatedAt: now,
    remoteUpdatedAt: null,
    syncState: 'pending_create',
    syncRevision: 1,
    attemptCount: 0,
    lastAttemptAt: null,
    lastError: null,
  };

  if (!Capacitor.isNativePlatform()) {
    let savedRecord: StoredAnnotationRecord | null = null;
    const trimmedCfi = input.cfi.trim();
    const saved = updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      if (!targetBook) return false;
      const shouldSync = targetBook.syncProgress !== false;
      const list = state.annotations[targetId] ?? [];
      const existingIndex = trimmedCfi
        ? list.findIndex(
            (item) => item.syncState !== 'pending_delete' && item.cfi.trim() === trimmedCfi,
          )
        : -1;
      if (existingIndex >= 0) {
        const current = list[existingIndex]!;
        const updated: StoredAnnotationRecord = {
          ...current,
          xpath: input.xpath?.trim() || current.xpath,
          endingXPath: input.endingXPath?.trim() || current.endingXPath,
          pageNumber: input.pageNumber !== undefined ? pageNumber : current.pageNumber,
          context: input.context?.trim().slice(0, 500) || current.context,
          chapterTitle: chapterTitleInput || current.chapterTitle,
          href: hrefInput || current.href,
          percentage: percentageInput ?? current.percentage,
          note: record.note || current.note,
          updatedAt: now,
          syncState: !shouldSync
            ? 'synced'
            : current.remoteId !== null && current.syncState !== 'pending_create'
              ? 'pending_update'
              : 'pending_create',
          syncRevision: current.syncRevision + 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        };
        list[existingIndex] = updated;
        savedRecord = updated;
        return;
      }
      const activeCount = list.filter((item) => item.syncState !== 'pending_delete').length;
      if (activeCount >= MAX_ANNOTATIONS) return false;
      const nextRecord: StoredAnnotationRecord = {
        ...record,
        bookId: targetId,
        syncState: shouldSync ? record.syncState : 'synced',
      };
      list.push(nextRecord);
      state.annotations[targetId] = list;
      savedRecord = nextRecord;
    });
    return saved && savedRecord ? toStoredAnnotation(savedRecord) : null;
  }
  return withNativeWrite(null, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const trimmedCfi = input.cfi.trim();
    if (trimmedCfi) {
      const existingRow = (
        await db.query(
          "SELECT annotations.*, COALESCE((SELECT sync_progress FROM books WHERE id=?), 1) AS book_sync_progress FROM annotations WHERE book_id=? AND cfi=? AND sync_state!='pending_delete' LIMIT 1",
          [targetId, targetId, trimmedCfi],
        )
      ).values?.[0] as Record<string, unknown> | undefined;
      if (existingRow) {
        const current = mapAnnotationRow(existingRow);
        const shouldSync = Number(existingRow.book_sync_progress ?? 1) !== 0;
        const nextState: StudySyncState = !shouldSync
          ? 'synced'
          : current.remoteId !== null && current.syncState !== 'pending_create'
            ? 'pending_update'
            : 'pending_create';
        const nextRevision = current.syncRevision + 1;
        const nextXpath = input.xpath?.trim() || current.xpath;
        const nextEndingXPath = input.endingXPath?.trim() || current.endingXPath;
        const nextPageNumber = input.pageNumber !== undefined ? pageNumber : current.pageNumber;
        const nextContext = input.context?.trim().slice(0, 500) || current.context;
        const nextChapterTitle = chapterTitleInput || current.chapterTitle;
        const nextHref = hrefInput || (current.href ?? null);
        const nextPercentage = percentageInput ?? current.percentage ?? null;
        const nextNote = record.note || current.note;
        await db.run(
          `UPDATE annotations SET xpath=?, ending_xpath=?, page_number=?, context=?,
           chapter_title=?, href=?, percentage=?, note=?, updated_at=?,
           sync_state=CASE WHEN COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0 THEN 'synced' ELSE ? END,
           sync_revision=?,
           attempt_count=0, last_attempt_at=NULL, last_error=NULL
           WHERE id=? AND book_id=?`,
          [
            nextXpath,
            nextEndingXPath,
            nextPageNumber,
            nextContext,
            nextChapterTitle,
            nextHref,
            nextPercentage,
            nextNote,
            now,
            targetId,
            nextState,
            nextRevision,
            current.id,
            targetId,
          ],
        );
        return toStoredAnnotation({
          ...current,
          xpath: nextXpath,
          endingXPath: nextEndingXPath,
          pageNumber: nextPageNumber,
          context: nextContext,
          chapterTitle: nextChapterTitle,
          href: nextHref,
          percentage: nextPercentage,
          note: nextNote,
          updatedAt: now,
          syncState: nextState,
          syncRevision: nextRevision,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        });
      }
    }
    const countRow = (
      await db.query(
        "SELECT COUNT(*) AS total, COALESCE((SELECT sync_progress FROM books WHERE id=?), 1) AS book_sync_progress FROM annotations WHERE book_id=? AND sync_state!='pending_delete'",
        [targetId, targetId],
      )
    ).values?.[0] as Record<string, unknown> | undefined;
    if (Number(countRow?.total ?? 0) >= MAX_ANNOTATIONS) return null;
    const shouldSync = Number(countRow?.book_sync_progress ?? 1) !== 0;
    const nextRecord: StoredAnnotationRecord = {
      ...record,
      bookId: targetId,
      syncState: shouldSync ? record.syncState : 'synced',
    };
    const task = insertAnnotationRecordTask(nextRecord, 'replace', true);
    await db.run(task.statement, task.values);
    return toStoredAnnotation(nextRecord);
  });
}

export async function updateBookAnnotationNote(
  bookId: string,
  annotationId: string,
  note: string,
): Promise<StoredAnnotation | null> {
  const cleaned = note.trim().slice(0, 2000);
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    let updated: StoredAnnotationRecord | null = null;
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      const shouldSync = targetBook?.syncProgress !== false;
      const list = state.annotations[targetId];
      if (!list) return false;
      const index = list.findIndex(
        (item) => item.id === annotationId && item.syncState !== 'pending_delete',
      );
      if (index < 0) return false;
      const current = list[index]!;
      const next: StoredAnnotationRecord = {
        ...current,
        note: cleaned,
        updatedAt: now,
        syncState: !shouldSync
          ? 'synced'
          : current.remoteId !== null && current.syncState !== 'pending_create'
            ? 'pending_update'
            : 'pending_create',
        syncRevision: current.syncRevision + 1,
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
      };
      list[index] = next;
      updated = next;
    });
    return updated ? toStoredAnnotation(updated) : null;
  }
  return withNativeWrite(null, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const existing = (
      await db.query(
        "SELECT annotations.*, COALESCE((SELECT sync_progress FROM books WHERE id=?), 1) AS book_sync_progress FROM annotations WHERE id=? AND book_id=? AND sync_state!='pending_delete'",
        [targetId, annotationId, targetId],
      )
    ).values?.[0] as Record<string, unknown> | undefined;
    if (!existing) return null;
    const current = mapAnnotationRow(existing);
    const shouldSync = Number(existing.book_sync_progress ?? 1) !== 0;
    const nextState: StudySyncState = !shouldSync
      ? 'synced'
      : current.remoteId !== null && current.syncState !== 'pending_create'
        ? 'pending_update'
        : 'pending_create';
    const nextRevision = current.syncRevision + 1;
    await db.run(
      `UPDATE annotations SET note=?, updated_at=?,
       sync_state=CASE WHEN COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0 THEN 'synced' ELSE ? END,
       sync_revision=?,
       attempt_count=0, last_attempt_at=NULL, last_error=NULL
       WHERE id=? AND book_id=?`,
      [cleaned, now, targetId, nextState, nextRevision, annotationId, targetId],
    );
    return toStoredAnnotation({
      ...current,
      note: cleaned,
      updatedAt: now,
      syncState: nextState,
      syncRevision: nextRevision,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
    });
  });
}

export async function deleteBookAnnotation(bookId: string, annotationId: string): Promise<void> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      const shouldSync = targetBook?.syncProgress !== false;
      const list = state.annotations[targetId];
      if (!list) return false;
      const index = list.findIndex((item) => item.id === annotationId);
      if (index < 0) return false;
      const current = list[index]!;
      if (!shouldSync || (current.remoteId === null && !current.ambiguousCreate)) {
        list.splice(index, 1);
        if (list.length === 0) delete state.annotations[targetId];
      } else {
        list[index] = {
          ...current,
          updatedAt: now,
          syncState: 'pending_delete',
          syncRevision: current.syncRevision + 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        };
      }
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const attemptKey = annotationCreateAttemptPreferenceKey(targetId, annotationId);
    await runNativeStatementSet(db, [
      {
        statement:
          'DELETE FROM preferences WHERE key=? AND COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0',
        values: [attemptKey, targetId],
      },
      {
        statement: `DELETE FROM annotations
          WHERE id=? AND book_id=?
            AND (
              COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0
              OR (remote_id IS NULL AND NOT EXISTS (SELECT 1 FROM preferences WHERE key=?))
            )`,
        values: [annotationId, targetId, targetId, attemptKey],
      },
      {
        statement: `UPDATE annotations SET updated_at=?, sync_state='pending_delete',
          sync_revision=sync_revision+1, attempt_count=0, last_attempt_at=NULL, last_error=NULL
          WHERE id=? AND book_id=?
            AND COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)!=0
            AND (remote_id IS NOT NULL OR EXISTS (SELECT 1 FROM preferences WHERE key=?))`,
        values: [now, annotationId, targetId, targetId, attemptKey],
      },
    ]);
  });
}

export async function saveResolvedBookAnnotations(
  bookId: string,
  resolved: ReadonlyArray<{
    id: string;
    cfi: string;
    href?: string | null | undefined;
    chapter?: string | null | undefined;
    chapterTitle?: string | null | undefined;
    percentage?: number | null | undefined;
  }>,
): Promise<void> {
  const valid = resolved.filter(
    (item) =>
      item.cfi.trim() ||
      item.href?.trim() ||
      (item.chapter ?? item.chapterTitle)?.trim() ||
      (typeof item.percentage === 'number' && Number.isFinite(item.percentage)),
  );
  if (valid.length === 0) return;
  if (!Capacitor.isNativePlatform()) {
    const byId = new Map(valid.map((item) => [item.id, item]));
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const list = state.annotations[targetId];
      if (!list) return false;
      let changed = false;
      for (const item of list) {
        const next = byId.get(item.id);
        if (!next) continue;
        const cfi = next.cfi.trim();
        if (cfi && item.cfi !== cfi) {
          item.cfi = cfi;
          changed = true;
        }
        const href = next.href?.trim() || null;
        if (href && item.href !== href) {
          item.href = href;
          changed = true;
        }
        const chapterTitle = (next.chapter ?? next.chapterTitle)?.trim().slice(0, 240) || null;
        if (chapterTitle && !item.chapterTitle) {
          item.chapterTitle = chapterTitle;
          changed = true;
        }
        const percentage =
          typeof next.percentage === 'number' && Number.isFinite(next.percentage)
            ? Math.max(0, Math.min(1, next.percentage))
            : null;
        if (percentage !== null && item.percentage !== percentage) {
          item.percentage = percentage;
          changed = true;
        }
      }
      return changed;
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    await runNativeStatementSet(
      db,
      valid.map((item) => {
        const cfi = item.cfi.trim() || null;
        const href = item.href?.trim() || null;
        const chapterTitle = (item.chapter ?? item.chapterTitle)?.trim().slice(0, 240) || null;
        const percentage =
          typeof item.percentage === 'number' && Number.isFinite(item.percentage)
            ? Math.max(0, Math.min(1, item.percentage))
            : null;
        return {
          statement: `UPDATE annotations SET
            cfi=COALESCE(?, cfi),
            href=COALESCE(?, href),
            chapter_title=COALESCE(chapter_title, ?),
            percentage=COALESCE(?, percentage)
            WHERE id=? AND book_id=?`,
          values: [cfi, href, chapterTitle, percentage, item.id, targetId],
        };
      }),
    );
  });
}

export async function reconcileBookAnnotations(
  bookId: string,
  remote: readonly KavitaAnnotation[],
): Promise<StoredAnnotation[]> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    let visible: StoredAnnotation[] = [];
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      if (!targetBook) return false;
      if (targetBook.remoteAvailable === false || targetBook.syncProgress === false) {
        visible = (state.annotations[targetId] ?? [])
          .filter((record) => record.syncState !== 'pending_delete')
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          .map(toStoredAnnotation);
        return false;
      }
      const next = reconcileAnnotationRecords(
        targetId,
        state.annotations[targetId] ?? [],
        remote,
        now,
      );
      if (next.length > 0) state.annotations[targetId] = next;
      else delete state.annotations[targetId];
      visible = next
        .filter((record) => record.syncState !== 'pending_delete')
        .map(toStoredAnnotation);
    });
    return visible;
  }
  return withNativeWrite([], async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const bookRow = (
      await db.query('SELECT remote_available, sync_progress FROM books WHERE id=?', [targetId])
    ).values?.[0];
    if (!bookRow) return [];
    const currentRows =
      (
        await db.query(
          `SELECT annotations.*, preferences.value AS ambiguous_create_json
           FROM annotations
           LEFT JOIN preferences ON preferences.key = (? || annotations.book_id || ? || annotations.id)
           WHERE annotations.book_id=?
           ORDER BY annotations.created_at ASC, annotations.id ASC`,
          [ANNOTATION_CREATE_ATTEMPT_PREFIX, '\t', targetId],
        )
      ).values ?? [];
    const current = currentRows.map((row) => mapAnnotationRow(row as Record<string, unknown>));
    if (Number(bookRow.remote_available ?? 1) === 0 || Number(bookRow.sync_progress ?? 1) === 0) {
      return current
        .filter((record) => record.syncState !== 'pending_delete')
        .map(toStoredAnnotation);
    }
    const next = reconcileAnnotationRecords(targetId, current, remote, now);
    const attemptPrefix = annotationCreateAttemptBookPrefix(targetId);
    await runNativeStatementSet(db, [
      {
        statement: 'DELETE FROM preferences WHERE substr(key, 1, ?) = ?',
        values: [attemptPrefix.length, attemptPrefix],
      },
      { statement: 'DELETE FROM annotations WHERE book_id=?', values: [targetId] },
      ...next.map((record) => insertAnnotationRecordTask(record)),
      ...next
        .filter((record) => record.ambiguousCreate != null)
        .map((record) => ({
          statement: `INSERT INTO preferences (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          values: [
            annotationCreateAttemptPreferenceKey(targetId, record.id),
            JSON.stringify(record.ambiguousCreate),
            now,
          ],
        })),
    ]);
    return next.filter((record) => record.syncState !== 'pending_delete').map(toStoredAnnotation);
  });
}

export async function reconcileSeriesAnnotations(
  serverId: string,
  seriesId: number,
  remote: readonly KavitaAnnotation[],
): Promise<void> {
  const byChapter = new Map<number, KavitaAnnotation[]>();
  for (const item of remote) {
    const list = byChapter.get(item.chapterId) ?? [];
    list.push(item);
    byChapter.set(item.chapterId, list);
  }
  const now = new Date().toISOString();

  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const seriesBooks = state.books.filter(
        (book) =>
          book.serverId === serverId &&
          book.seriesId === seriesId &&
          book.remoteAvailable !== false &&
          book.syncProgress !== false,
      );
      if (seriesBooks.length === 0) return false;
      for (const book of seriesBooks) {
        const next = reconcileAnnotationRecords(
          book.id,
          state.annotations[book.id] ?? [],
          byChapter.get(book.chapterId) ?? [],
          now,
        );
        if (next.length > 0) state.annotations[book.id] = next;
        else delete state.annotations[book.id];
      }
    });
    return;
  }

  await withNativeWrite(undefined, async (db) => {
    const booksResult = await db.query(
      'SELECT id, chapter_id FROM books WHERE server_id=? AND series_id=? AND remote_available=1 AND sync_progress!=0',
      [serverId, seriesId],
    );
    const seriesBooks = (booksResult.values ?? []).map((row) => ({
      id: String(row.id),
      chapterId: Number(row.chapter_id),
    }));
    if (seriesBooks.length === 0) return;
    const placeholders = seriesBooks.map(() => '?').join(', ');
    const currentResult = await db.query(
      `SELECT annotations.*, preferences.value AS ambiguous_create_json
       FROM annotations
       LEFT JOIN preferences ON preferences.key = (? || annotations.book_id || ? || annotations.id)
       WHERE annotations.book_id IN (${placeholders})
       ORDER BY annotations.created_at ASC, annotations.id ASC`,
      [ANNOTATION_CREATE_ATTEMPT_PREFIX, '\t', ...seriesBooks.map((book) => book.id)],
    );
    const currentByBook = new Map<string, StoredAnnotationRecord[]>();
    for (const raw of currentResult.values ?? []) {
      const record = mapAnnotationRow(raw as Record<string, unknown>);
      const list = currentByBook.get(record.bookId) ?? [];
      list.push(record);
      currentByBook.set(record.bookId, list);
    }
    const tasks: capTask[] = [];
    for (const book of seriesBooks) {
      const current = currentByBook.get(book.id) ?? [];
      const incoming = byChapter.get(book.chapterId) ?? [];
      if (current.length === 0 && incoming.length === 0) continue;
      const attemptPrefix = annotationCreateAttemptBookPrefix(book.id);
      tasks.push({
        statement: 'DELETE FROM preferences WHERE substr(key, 1, ?) = ?',
        values: [attemptPrefix.length, attemptPrefix],
      });
      tasks.push({ statement: 'DELETE FROM annotations WHERE book_id=?', values: [book.id] });
      const next = reconcileAnnotationRecords(book.id, current, incoming, now);
      for (const record of next) {
        tasks.push(insertAnnotationRecordTask(record));
        if (record.ambiguousCreate != null) {
          tasks.push({
            statement: `INSERT INTO preferences (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            values: [
              annotationCreateAttemptPreferenceKey(book.id, record.id),
              JSON.stringify(record.ambiguousCreate),
              now,
            ],
          });
        }
      }
    }
    if (tasks.length > 0) await runNativeStatementSet(db, tasks);
  });
}

export async function getBookBookmarks(bookId: string): Promise<StoredReaderLocation[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const targetId = resolveBrowserBookId(state, bookId);
    const records = state.bookmarks[targetId] ?? [];
    return records
      .filter((record) => record.syncState !== 'pending_delete')
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id))
      .map(toStoredBookmark);
  }
  const db = await openDatabase();
  return enqueueNativeWrite(async () => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const result = await db.query(
      `SELECT * FROM bookmarks
       WHERE book_id=? AND sync_state!='pending_delete'
       ORDER BY saved_at DESC, id ASC`,
      [targetId],
    );
    return (result.values ?? []).map((row) =>
      toStoredBookmark(mapBookmarkRow(row as Record<string, unknown>)),
    );
  });
}

export async function getBookBookmarkCounts(serverId: string): Promise<Map<string, number>> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const counts = new Map<string, number>();
    for (const book of state.books) {
      if (book.serverId !== serverId) continue;
      const count = (state.bookmarks[book.id] ?? []).filter(
        (item) => item.syncState !== 'pending_delete',
      ).length;
      if (count > 0) counts.set(book.id, count);
    }
    return counts;
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT bookmarks.book_id AS book_id, COUNT(*) AS total
     FROM bookmarks CROSS JOIN books ON books.id = bookmarks.book_id
     WHERE books.server_id = ? AND bookmarks.sync_state != 'pending_delete'
     GROUP BY bookmarks.book_id`,
    [serverId],
  );
  return new Map((result.values ?? []).map((row) => [String(row.book_id), Number(row.total ?? 0)]));
}

export async function saveBookBookmark(
  bookId: string,
  input: SaveBookmarkInput,
): Promise<StoredReaderLocation | null> {
  const now = new Date().toISOString();
  const fallback = cfiFallbackLocator(input.cfi);
  const xpath = input.xpath?.trim() || fallback.xpath;
  const pageNumber =
    typeof input.pageNumber === 'number' &&
    Number.isFinite(input.pageNumber) &&
    input.pageNumber >= 0
      ? Math.floor(input.pageNumber)
      : fallback.pageNumber;

  if (!Capacitor.isNativePlatform()) {
    let created: StoredBookmarkRecord | null = null;
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      if (!targetBook) return false;
      const shouldSync = targetBook.syncProgress !== false;
      const existing = state.bookmarks[targetId] ?? [];
      if (existing.filter((item) => item.syncState !== 'pending_delete').length >= MAX_BOOKMARKS) {
        return false;
      }
      const label = disambiguateBookmarkLabel(existing, pageNumber, input.label);
      const record: StoredBookmarkRecord = {
        id: createStudyId(),
        bookId: targetId,
        remoteId: null,
        cfi: input.cfi,
        xpath,
        href: input.href,
        percentage: Math.max(0, Math.min(1, input.percentage)),
        pageNumber,
        label,
        excerpt: input.excerpt?.trim().slice(0, 500) ?? '',
        remoteTitle: null,
        remotePageNumber: null,
        savedAt: now,
        updatedAt: now,
        syncState: shouldSync ? 'pending_create' : 'synced',
        syncRevision: 1,
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
      };
      state.bookmarks[targetId] = [record, ...existing];
      created = record;
    });
    return created ? toStoredBookmark(created) : null;
  }

  return withNativeWrite(null, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const existingRows =
      (
        await db.query(
          'SELECT bookmarks.*, COALESCE((SELECT sync_progress FROM books WHERE id=?), 1) AS book_sync_progress FROM bookmarks WHERE book_id=?',
          [targetId, targetId],
        )
      ).values ?? [];
    const existing = existingRows.map((row) => mapBookmarkRow(row as Record<string, unknown>));
    if (existing.filter((item) => item.syncState !== 'pending_delete').length >= MAX_BOOKMARKS) {
      return null;
    }
    let shouldSync: boolean;
    if (existingRows.length > 0) {
      shouldSync =
        Number((existingRows[0] as Record<string, unknown>).book_sync_progress ?? 1) !== 0;
    } else {
      const bookRow = (await db.query('SELECT sync_progress FROM books WHERE id=?', [targetId]))
        .values?.[0] as Record<string, unknown> | undefined;
      shouldSync = Number(bookRow?.sync_progress ?? 1) !== 0;
    }
    const label = disambiguateBookmarkLabel(existing, pageNumber, input.label);
    const record: StoredBookmarkRecord = {
      id: createStudyId(),
      bookId: targetId,
      remoteId: null,
      cfi: input.cfi,
      xpath,
      href: input.href,
      percentage: Math.max(0, Math.min(1, input.percentage)),
      pageNumber,
      label,
      excerpt: input.excerpt?.trim().slice(0, 500) ?? '',
      remoteTitle: null,
      remotePageNumber: null,
      savedAt: now,
      updatedAt: now,
      syncState: shouldSync ? 'pending_create' : 'synced',
      syncRevision: 1,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
    };
    const task = insertBookmarkRecordTask(record, 'replace', true);
    await db.run(task.statement, task.values);
    return toStoredBookmark(record);
  });
}

export async function renameBookBookmark(
  bookId: string,
  bookmarkId: string,
  desiredLabel: string,
): Promise<StoredReaderLocation | null> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    let result: StoredBookmarkRecord | null = null;
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      const shouldSync = targetBook?.syncProgress !== false;
      const list = state.bookmarks[targetId];
      if (!list) return false;
      const index = list.findIndex(
        (item) => item.id === bookmarkId && item.syncState !== 'pending_delete',
      );
      if (index < 0) return false;
      const current = list[index]!;
      const label = disambiguateBookmarkLabel(list, current.pageNumber, desiredLabel, bookmarkId);
      if (label === current.label) {
        result = current;
        return false;
      }
      const next: StoredBookmarkRecord = {
        ...current,
        label,
        updatedAt: now,
        syncState: !shouldSync
          ? 'synced'
          : (current.remoteTitle !== null || current.remoteId !== null) &&
              current.syncState !== 'pending_create'
            ? 'pending_update'
            : 'pending_create',
        syncRevision: current.syncRevision + 1,
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
      };
      list[index] = next;
      result = next;
    });
    return result ? toStoredBookmark(result) : null;
  }

  return withNativeWrite(null, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const rows =
      (
        await db.query(
          'SELECT bookmarks.*, COALESCE((SELECT sync_progress FROM books WHERE id=?), 1) AS book_sync_progress FROM bookmarks WHERE book_id=?',
          [targetId, targetId],
        )
      ).values ?? [];
    const list = rows.map((row) => mapBookmarkRow(row as Record<string, unknown>));
    const current = list.find(
      (item) => item.id === bookmarkId && item.syncState !== 'pending_delete',
    );
    if (!current) return null;
    const shouldSync =
      Number((rows[0] as Record<string, unknown> | undefined)?.book_sync_progress ?? 1) !== 0;
    const label = disambiguateBookmarkLabel(list, current.pageNumber, desiredLabel, bookmarkId);
    if (label === current.label) return toStoredBookmark(current);
    const nextState: StudySyncState = !shouldSync
      ? 'synced'
      : (current.remoteTitle !== null || current.remoteId !== null) &&
          current.syncState !== 'pending_create'
        ? 'pending_update'
        : 'pending_create';
    const nextRevision = current.syncRevision + 1;
    await db.run(
      `UPDATE bookmarks SET label=?, updated_at=?,
       sync_state=CASE WHEN COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0 THEN 'synced' ELSE ? END,
       sync_revision=?,
       attempt_count=0, last_attempt_at=NULL, last_error=NULL
       WHERE id=? AND book_id=?`,
      [label, now, targetId, nextState, nextRevision, bookmarkId, targetId],
    );
    return toStoredBookmark({
      ...current,
      label,
      updatedAt: now,
      syncState: nextState,
      syncRevision: nextRevision,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
    });
  });
}

export async function deleteBookBookmark(bookId: string, bookmarkId: string): Promise<void> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      const shouldSync = targetBook?.syncProgress !== false;
      const list = state.bookmarks[targetId];
      if (!list) return false;
      const index = list.findIndex((item) => item.id === bookmarkId);
      if (index < 0) return false;
      const current = list[index]!;
      if (!shouldSync || (current.remoteTitle === null && current.remoteId === null)) {
        list.splice(index, 1);
        if (list.length === 0) delete state.bookmarks[targetId];
      } else {
        list[index] = {
          ...current,
          updatedAt: now,
          syncState: 'pending_delete',
          syncRevision: current.syncRevision + 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        };
      }
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    await runNativeStatementSet(db, [
      {
        statement:
          'DELETE FROM bookmarks WHERE id=? AND book_id=? AND ((remote_title IS NULL AND remote_id IS NULL) OR COALESCE((SELECT sync_progress FROM books WHERE id=?), 1)=0)',
        values: [bookmarkId, targetId, targetId],
      },
      {
        statement: `UPDATE bookmarks SET updated_at=?, sync_state='pending_delete',
          sync_revision=sync_revision+1, attempt_count=0, last_attempt_at=NULL, last_error=NULL
          WHERE id=? AND book_id=? AND (remote_title IS NOT NULL OR remote_id IS NOT NULL)`,
        values: [now, bookmarkId, targetId],
      },
    ]);
  });
}

export async function saveResolvedBookBookmarks(
  bookId: string,
  resolved: ReadonlyArray<{ id: string; cfi: string; href: string; percentage: number }>,
): Promise<void> {
  const valid = resolved.filter((item) => item.cfi.trim());
  if (valid.length === 0) return;
  if (!Capacitor.isNativePlatform()) {
    const byId = new Map(valid.map((item) => [item.id, item]));
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const list = state.bookmarks[targetId];
      if (!list) return false;
      let changed = false;
      for (const item of list) {
        const next = byId.get(item.id);
        if (next && (item.cfi !== next.cfi || item.href !== next.href)) {
          item.cfi = next.cfi;
          item.href = next.href;
          item.percentage = next.percentage;
          changed = true;
        }
      }
      return changed;
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    await runNativeStatementSet(
      db,
      valid.map((item) => ({
        statement: 'UPDATE bookmarks SET cfi=?, href=?, percentage=? WHERE id=? AND book_id=?',
        values: [item.cfi, item.href, item.percentage, item.id, targetId],
      })),
    );
  });
}

export async function reconcileBookBookmarks(
  bookId: string,
  remote: readonly KavitaPersonalTocItem[],
): Promise<StoredReaderLocation[]> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    let visible: StoredReaderLocation[] = [];
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const targetBook = state.books.find((book) => book.id === targetId);
      if (!targetBook) return false;
      if (targetBook.remoteAvailable === false || targetBook.syncProgress === false) {
        visible = (state.bookmarks[targetId] ?? [])
          .filter((record) => record.syncState !== 'pending_delete')
          .sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id))
          .map(toStoredBookmark);
        return false;
      }
      const next = reconcileBookmarkRecords(targetId, state.bookmarks[targetId] ?? [], remote, now);
      if (next.length > 0) state.bookmarks[targetId] = next;
      else delete state.bookmarks[targetId];
      visible = next
        .filter((record) => record.syncState !== 'pending_delete')
        .map(toStoredBookmark);
    });
    return visible;
  }
  return withNativeWrite([], async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const bookRow = (
      await db.query('SELECT remote_available, sync_progress FROM books WHERE id=?', [targetId])
    ).values?.[0];
    if (!bookRow) return [];
    const currentRows =
      (
        await db.query('SELECT * FROM bookmarks WHERE book_id=? ORDER BY saved_at DESC, id ASC', [
          targetId,
        ])
      ).values ?? [];
    const current = currentRows.map((row) => mapBookmarkRow(row as Record<string, unknown>));
    if (Number(bookRow.remote_available ?? 1) === 0 || Number(bookRow.sync_progress ?? 1) === 0) {
      return current
        .filter((record) => record.syncState !== 'pending_delete')
        .map(toStoredBookmark);
    }
    const next = reconcileBookmarkRecords(targetId, current, remote, now);
    await runNativeStatementSet(db, [
      { statement: 'DELETE FROM bookmarks WHERE book_id=?', values: [targetId] },
      ...next.map((record) => insertBookmarkRecordTask(record)),
    ]);
    return next.filter((record) => record.syncState !== 'pending_delete').map(toStoredBookmark);
  });
}

export async function getBookHistory(bookId: string): Promise<StoredReaderLocation[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const targetId = resolveBrowserBookId(state, bookId);
    return [...(state.readingHistory[targetId] ?? [])]
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id))
      .slice(0, 15);
  }
  const db = await openDatabase();
  return enqueueNativeWrite(async () => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const result = await db.query(
      'SELECT id, cfi, href, percentage, label, saved_at FROM reading_history WHERE book_id=? ORDER BY saved_at DESC, id ASC LIMIT 15',
      [targetId],
    );
    return (result.values ?? []).map((row) => ({
      id: String(row.id),
      cfi: String(row.cfi),
      href: String(row.href),
      percentage: Number(row.percentage ?? 0),
      label: String(row.label),
      savedAt: String(row.saved_at),
    }));
  });
}

export async function recordBookHistory(
  bookId: string,
  location: Omit<StoredReaderLocation, 'id' | 'savedAt' | 'label'> & { label?: string },
  currentPageLabel?: string,
): Promise<StoredReaderLocation[]> {
  if (!Capacitor.isNativePlatform()) {
    let updated: StoredReaderLocation[] = [];
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      if (!state.books.some((book) => book.id === targetId)) return false;
      updated = recordLocation(
        state.readingHistory[targetId] ?? [],
        location,
        undefined,
        currentPageLabel,
      );
      state.readingHistory[targetId] = updated;
    });
    return updated;
  }
  return withNativeWrite([], async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const existingResult = await db.query(
      'SELECT id, cfi, href, percentage, label, saved_at FROM reading_history WHERE book_id=? ORDER BY saved_at DESC LIMIT 15',
      [targetId],
    );
    const existing: StoredReaderLocation[] = (existingResult.values ?? []).map((row) => ({
      id: String(row.id),
      cfi: String(row.cfi),
      href: String(row.href),
      percentage: Number(row.percentage ?? 0),
      label: String(row.label),
      savedAt: String(row.saved_at),
    }));
    const updated = recordLocation(existing, location, undefined, currentPageLabel);
    await runNativeStatementSet(db, [
      { statement: 'DELETE FROM reading_history WHERE book_id=?', values: [targetId] },
      ...updated.map((entry) => ({
        statement: `INSERT INTO reading_history
          (book_id, id, cfi, href, percentage, label, saved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
        values: [
          targetId,
          entry.id,
          entry.cfi,
          entry.href,
          entry.percentage,
          entry.label,
          entry.savedAt,
        ],
      })),
    ]);
    return updated;
  });
}

export async function getPendingAnnotationSync(
  serverId: string,
): Promise<PendingAnnotationSyncItem[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const booksById = new Map(
      state.books
        .filter(
          (book) =>
            book.serverId === serverId &&
            book.remoteAvailable !== false &&
            book.syncProgress !== false,
        )
        .map((book) => [book.id, book]),
    );
    const items: PendingAnnotationSyncItem[] = [];
    for (const [bookId, list] of Object.entries(state.annotations)) {
      const book = booksById.get(bookId);
      if (!book) continue;
      for (const record of list) {
        if (record.syncState === 'synced') continue;
        items.push({
          id: record.id,
          bookId: record.bookId,
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          remoteId: record.remoteId,
          xpath: record.xpath,
          endingXPath: record.endingXPath,
          pageNumber: record.pageNumber,
          slotIndex: record.slotIndex,
          containsSpoiler: record.containsSpoiler,
          context: record.context,
          chapterTitle: record.chapterTitle,
          excerpt: record.excerpt,
          note: record.note,
          syncState: record.syncState,
          syncRevision: record.syncRevision,
          attemptCount: record.attemptCount,
          lastAttemptAt: record.lastAttemptAt,
          updatedAt: record.updatedAt,
          ambiguousCreate: record.ambiguousCreate ?? null,
        });
      }
    }
    return items.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  }

  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT annotations.*, books.library_id, books.series_id, books.volume_id, books.chapter_id,
            preferences.value AS ambiguous_create_json
     FROM annotations
     CROSS JOIN books ON books.id = annotations.book_id
     LEFT JOIN preferences ON preferences.key = (? || annotations.book_id || ? || annotations.id)
     WHERE books.server_id = ? AND books.remote_available = 1 AND books.sync_progress != 0 AND annotations.sync_state != 'synced'
     ORDER BY annotations.updated_at ASC, annotations.id ASC`,
    [ANNOTATION_CREATE_ATTEMPT_PREFIX, '\t', serverId],
  );
  return (result.values ?? []).flatMap((raw) => {
    const row = raw as Record<string, unknown>;
    const record = mapAnnotationRow(row);
    if (record.syncState === 'synced') return [];
    return [
      {
        id: record.id,
        bookId: record.bookId,
        libraryId: Number(row.library_id),
        seriesId: Number(row.series_id),
        volumeId: Number(row.volume_id),
        chapterId: Number(row.chapter_id),
        remoteId: record.remoteId,
        xpath: record.xpath,
        endingXPath: record.endingXPath,
        pageNumber: record.pageNumber,
        slotIndex: record.slotIndex,
        containsSpoiler: record.containsSpoiler,
        context: record.context,
        chapterTitle: record.chapterTitle,
        excerpt: record.excerpt,
        note: record.note,
        syncState: record.syncState,
        syncRevision: record.syncRevision,
        attemptCount: record.attemptCount,
        lastAttemptAt: record.lastAttemptAt,
        updatedAt: record.updatedAt,
        ambiguousCreate: record.ambiguousCreate ?? null,
      },
    ];
  });
}

export async function recordAnnotationCreateAttempt(
  bookId: string,
  annotationId: string,
  attempt: AmbiguousAnnotationCreateAttempt,
): Promise<void> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const item = state.annotations[targetId]?.find((entry) => entry.id === annotationId);
      if (!item) return false;
      item.ambiguousCreate = {
        ...attempt,
        preExistingRemoteIds: [...attempt.preExistingRemoteIds],
      };
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    const key = annotationCreateAttemptPreferenceKey(targetId, annotationId);
    await db.run(
      `INSERT INTO preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [key, JSON.stringify(attempt), now],
    );
  });
}

export async function clearAnnotationCreateAttempt(
  bookId: string,
  annotationId: string,
): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const targetId = resolveBrowserBookId(state, bookId);
      const item = state.annotations[targetId]?.find((entry) => entry.id === annotationId);
      if (!item || !item.ambiguousCreate) return false;
      item.ambiguousCreate = null;
    });
    return;
  }
  await withNativeWrite(undefined, async (db) => {
    const targetId = await resolveNativeRemappedBookId(db, bookId);
    await db.run('DELETE FROM preferences WHERE key=?', [
      annotationCreateAttemptPreferenceKey(targetId, annotationId),
    ]);
  });
}

export async function getBookClaimedAnnotationRemoteIds(bookId: string): Promise<Set<number>> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const targetId = resolveBrowserBookId(state, bookId);
    const records = state.annotations[targetId] ?? [];
    return new Set(
      records.flatMap((record) => (record.remoteId !== null ? [record.remoteId] : [])),
    );
  }
  const db = await openDatabase();
  const targetId = await resolveNativeRemappedBookId(db, bookId);
  const result = await executeNativeQuery(
    db,
    'SELECT remote_id FROM annotations WHERE book_id = ? AND remote_id IS NOT NULL',
    [targetId],
  );
  const ids = new Set<number>();
  for (const raw of result.values ?? []) {
    const remoteId = Number((raw as Record<string, unknown>).remote_id);
    if (Number.isInteger(remoteId) && remoteId > 0) {
      ids.add(remoteId);
    }
  }
  return ids;
}

export async function confirmAnnotationSync(params: {
  id: string;
  bookId: string;
  expectedState: Exclude<StudySyncState, 'synced'>;
  expectedRevision: number;
  remote?: KavitaAnnotation | null;
}): Promise<{ deletedDuringCreate: boolean }> {
  const now = new Date().toISOString();
  if (!Capacitor.isNativePlatform()) {
    let deletedDuringCreate = false;
    updateBrowserState((state) => {
      const list = state.annotations[params.bookId];
      if (!list) {
        if (params.expectedState === 'pending_create' && params.remote?.id) {
          deletedDuringCreate = true;
        }
        return false;
      }
      const index = list.findIndex((item) => item.id === params.id);
      if (index < 0) {
        if (params.expectedState === 'pending_create' && params.remote?.id) {
          deletedDuringCreate = true;
        }
        return false;
      }
      const current = list[index]!;
      if (params.expectedState === 'pending_delete') {
        if (
          current.syncState !== 'pending_delete' ||
          current.syncRevision !== params.expectedRevision
        ) {
          return false;
        }
        list.splice(index, 1);
        if (list.length === 0) delete state.annotations[params.bookId];
        return;
      }

      if (current.syncState === 'pending_delete') {
        if (params.expectedState === 'pending_create' && params.remote?.id) {
          list.splice(index, 1);
          if (list.length === 0) delete state.annotations[params.bookId];
          deletedDuringCreate = true;
          return;
        }
        return false;
      }

      const remoteId = params.remote?.id ?? current.remoteId;
      const remoteUpdatedAt = params.remote?.lastModifiedUtc ?? current.remoteUpdatedAt ?? now;
      if (current.syncRevision === params.expectedRevision) {
        list[index] = {
          ...current,
          remoteId,
          remoteUpdatedAt,
          syncState: 'synced',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          ambiguousCreate: null,
        };
        return;
      }

      if (params.expectedState === 'pending_create' && remoteId !== null) {
        list[index] = {
          ...current,
          remoteId,
          remoteUpdatedAt,
          syncState: 'pending_update',
          ambiguousCreate: null,
        };
        return;
      }
      return false;
    });
    return { deletedDuringCreate };
  }

  return withNativeWrite({ deletedDuringCreate: false }, async (db) => {
    const attemptKey = annotationCreateAttemptPreferenceKey(params.bookId, params.id);
    const existing = (
      await db.query('SELECT * FROM annotations WHERE id=? AND book_id=?', [
        params.id,
        params.bookId,
      ])
    ).values?.[0];
    if (!existing) {
      await db.run('DELETE FROM preferences WHERE key=?', [attemptKey]);
      return {
        deletedDuringCreate: Boolean(
          params.expectedState === 'pending_create' && params.remote?.id,
        ),
      };
    }
    const current = mapAnnotationRow(existing as Record<string, unknown>);
    if (params.expectedState === 'pending_delete') {
      if (
        current.syncState === 'pending_delete' &&
        current.syncRevision === params.expectedRevision
      ) {
        await runNativeStatementSet(db, [
          { statement: 'DELETE FROM preferences WHERE key=?', values: [attemptKey] },
          {
            statement: 'DELETE FROM annotations WHERE id=? AND book_id=?',
            values: [params.id, params.bookId],
          },
        ]);
      }
      return { deletedDuringCreate: false };
    }

    if (current.syncState === 'pending_delete') {
      if (params.expectedState === 'pending_create' && params.remote?.id) {
        await runNativeStatementSet(db, [
          { statement: 'DELETE FROM preferences WHERE key=?', values: [attemptKey] },
          {
            statement: 'DELETE FROM annotations WHERE id=? AND book_id=?',
            values: [params.id, params.bookId],
          },
        ]);
        return { deletedDuringCreate: true };
      }
      return { deletedDuringCreate: false };
    }

    const remoteId = params.remote?.id ?? current.remoteId;
    const remoteUpdatedAt = params.remote?.lastModifiedUtc ?? current.remoteUpdatedAt ?? now;
    if (current.syncRevision === params.expectedRevision) {
      await runNativeStatementSet(db, [
        { statement: 'DELETE FROM preferences WHERE key=?', values: [attemptKey] },
        {
          statement: `UPDATE annotations SET remote_id=?, remote_updated_at=?, sync_state='synced',
           attempt_count=0, last_attempt_at=NULL, last_error=NULL
           WHERE id=? AND book_id=?`,
          values: [remoteId, remoteUpdatedAt, params.id, params.bookId],
        },
      ]);
    } else if (params.expectedState === 'pending_create' && remoteId !== null) {
      await runNativeStatementSet(db, [
        { statement: 'DELETE FROM preferences WHERE key=?', values: [attemptKey] },
        {
          statement: `UPDATE annotations SET remote_id=?, remote_updated_at=?, sync_state='pending_update'
           WHERE id=? AND book_id=?`,
          values: [remoteId, remoteUpdatedAt, params.id, params.bookId],
        },
      ]);
    }
    return { deletedDuringCreate: false };
  });
}

export async function markAnnotationSyncFailure(
  id: string,
  bookId: string,
  error: string,
  expectedRevision: number,
): Promise<void> {
  const now = new Date().toISOString();
  const message = error.slice(0, 240);
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const item = state.annotations[bookId]?.find((entry) => entry.id === id);
      if (!item || item.syncRevision !== expectedRevision) return false;
      item.attemptCount += 1;
      item.lastAttemptAt = now;
      item.lastError = message;
    });
    return;
  }
  await runNativeWriteStatement(
    `UPDATE annotations SET attempt_count=attempt_count+1, last_attempt_at=?, last_error=?
     WHERE id=? AND book_id=? AND sync_revision=?`,
    [now, message, id, bookId, expectedRevision],
  );
}

export async function getPendingBookmarkSync(serverId: string): Promise<PendingBookmarkSyncItem[]> {
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    const booksById = new Map(
      state.books
        .filter(
          (book) =>
            book.serverId === serverId &&
            book.remoteAvailable !== false &&
            book.syncProgress !== false,
        )
        .map((book) => [book.id, book]),
    );
    const items: PendingBookmarkSyncItem[] = [];
    for (const [bookId, list] of Object.entries(state.bookmarks)) {
      const book = booksById.get(bookId);
      if (!book) continue;
      for (const record of list) {
        if (record.syncState === 'synced') continue;
        items.push({
          id: record.id,
          bookId: record.bookId,
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          remoteId: record.remoteId,
          xpath: record.xpath,
          pageNumber: record.pageNumber,
          label: record.label,
          excerpt: record.excerpt,
          remoteTitle: record.remoteTitle,
          remotePageNumber: record.remotePageNumber,
          syncState: record.syncState,
          syncRevision: record.syncRevision,
          updatedAt: record.updatedAt,
        });
      }
    }
    return items.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  }

  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT bookmarks.*, books.library_id, books.series_id, books.volume_id, books.chapter_id
     FROM bookmarks CROSS JOIN books ON books.id = bookmarks.book_id
     WHERE books.server_id = ? AND books.remote_available = 1 AND books.sync_progress != 0 AND bookmarks.sync_state != 'synced'
     ORDER BY bookmarks.updated_at ASC, bookmarks.id ASC`,
    [serverId],
  );
  return (result.values ?? []).flatMap((raw) => {
    const row = raw as Record<string, unknown>;
    const record = mapBookmarkRow(row);
    if (record.syncState === 'synced') return [];
    return [
      {
        id: record.id,
        bookId: record.bookId,
        libraryId: Number(row.library_id),
        seriesId: Number(row.series_id),
        volumeId: Number(row.volume_id),
        chapterId: Number(row.chapter_id),
        remoteId: record.remoteId,
        xpath: record.xpath,
        pageNumber: record.pageNumber,
        label: record.label,
        excerpt: record.excerpt,
        remoteTitle: record.remoteTitle,
        remotePageNumber: record.remotePageNumber,
        syncState: record.syncState,
        syncRevision: record.syncRevision,
        updatedAt: record.updatedAt,
      },
    ];
  });
}

export async function confirmBookmarkSync(params: {
  id: string;
  bookId: string;
  expectedState: Exclude<StudySyncState, 'synced'>;
  expectedRevision: number;
  syncedTitle?: string;
  syncedPageNumber?: number;
  remoteId?: number | null;
}): Promise<{ deletedDuringSync: boolean }> {
  if (!Capacitor.isNativePlatform()) {
    let deletedDuringSync = false;
    updateBrowserState((state) => {
      const list = state.bookmarks[params.bookId];
      if (!list) {
        if (params.expectedState !== 'pending_delete' && params.syncedTitle) {
          deletedDuringSync = true;
        }
        return false;
      }
      const index = list.findIndex((item) => item.id === params.id);
      if (index < 0) {
        if (params.expectedState !== 'pending_delete' && params.syncedTitle) {
          deletedDuringSync = true;
        }
        return false;
      }
      const current = list[index]!;
      if (params.expectedState === 'pending_delete') {
        if (
          current.syncState !== 'pending_delete' ||
          current.syncRevision !== params.expectedRevision
        ) {
          return false;
        }
        list.splice(index, 1);
        if (list.length === 0) delete state.bookmarks[params.bookId];
        return;
      }

      if (current.syncState === 'pending_delete') {
        list.splice(index, 1);
        if (list.length === 0) delete state.bookmarks[params.bookId];
        deletedDuringSync = Boolean(params.syncedTitle);
        return;
      }

      const remoteTitle = params.syncedTitle ?? current.label;
      const remotePageNumber = params.syncedPageNumber ?? current.pageNumber;
      const remoteId = params.remoteId !== undefined ? params.remoteId : current.remoteId;
      if (current.syncRevision === params.expectedRevision) {
        list[index] = {
          ...current,
          remoteId,
          remoteTitle,
          remotePageNumber,
          syncState: 'synced',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        };
        return;
      }

      list[index] = {
        ...current,
        remoteId,
        remoteTitle,
        remotePageNumber,
        syncState: 'pending_update',
      };
    });
    return { deletedDuringSync };
  }

  return withNativeWrite({ deletedDuringSync: false }, async (db) => {
    const existing = (
      await db.query('SELECT * FROM bookmarks WHERE id=? AND book_id=?', [params.id, params.bookId])
    ).values?.[0];
    if (!existing) {
      return {
        deletedDuringSync: Boolean(params.expectedState !== 'pending_delete' && params.syncedTitle),
      };
    }
    const current = mapBookmarkRow(existing as Record<string, unknown>);
    if (params.expectedState === 'pending_delete') {
      if (
        current.syncState === 'pending_delete' &&
        current.syncRevision === params.expectedRevision
      ) {
        await db.run('DELETE FROM bookmarks WHERE id=? AND book_id=?', [params.id, params.bookId]);
      }
      return { deletedDuringSync: false };
    }

    if (current.syncState === 'pending_delete') {
      await db.run('DELETE FROM bookmarks WHERE id=? AND book_id=?', [params.id, params.bookId]);
      return { deletedDuringSync: Boolean(params.syncedTitle) };
    }

    const remoteTitle = params.syncedTitle ?? current.label;
    const remotePageNumber = params.syncedPageNumber ?? current.pageNumber;
    const remoteId = params.remoteId !== undefined ? params.remoteId : current.remoteId;
    if (current.syncRevision === params.expectedRevision) {
      await db.run(
        `UPDATE bookmarks SET remote_id=?, remote_title=?, remote_page_number=?,
         sync_state='synced', attempt_count=0, last_attempt_at=NULL, last_error=NULL
         WHERE id=? AND book_id=?`,
        [remoteId, remoteTitle, remotePageNumber, params.id, params.bookId],
      );
    } else {
      await db.run(
        `UPDATE bookmarks SET remote_id=?, remote_title=?, remote_page_number=?,
         sync_state='pending_update'
         WHERE id=? AND book_id=?`,
        [remoteId, remoteTitle, remotePageNumber, params.id, params.bookId],
      );
    }
    return { deletedDuringSync: false };
  });
}

export async function markBookmarkSyncFailure(
  id: string,
  bookId: string,
  error: string,
  expectedRevision: number,
): Promise<void> {
  const now = new Date().toISOString();
  const message = error.slice(0, 240);
  if (!Capacitor.isNativePlatform()) {
    updateBrowserState((state) => {
      const item = state.bookmarks[bookId]?.find((entry) => entry.id === id);
      if (!item || item.syncRevision !== expectedRevision) return false;
      item.attemptCount += 1;
      item.lastAttemptAt = now;
      item.lastError = message;
    });
    return;
  }
  await runNativeWriteStatement(
    `UPDATE bookmarks SET attempt_count=attempt_count+1, last_attempt_at=?, last_error=?
     WHERE id=? AND book_id=? AND sync_revision=?`,
    [now, message, id, bookId, expectedRevision],
  );
}
