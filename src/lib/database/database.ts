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
import { parseKavitaXPath } from '../reader/kavita-xpath';
import { normalizeKavitaUtcTimestamp, sanitizeEpubFileName } from '../kavita/normalization';
import {
  advanceSyncStorageEpoch,
  clearUnconfirmedUploads,
  deleteUnconfirmedUpload,
  isSyncStorageEpochCurrent,
  type SyncStorageEpoch,
} from '../sync/unconfirmed-uploads';
import type { KavitaProgress } from '../kavita/types';
import {
  hasNonEmptyReaderPreferenceValue,
  mergeReaderPreferenceValue,
  READER_PREFERENCE_PREFIXES,
  type ReaderPreferencePrefix,
} from '../reader/bookmarks';
import { clearBootThemeCache, mirrorBootThemePreferences } from '../themes/themes';
import {
  BOOKS_SERVER_FILE_INDEX_NAME,
  BOOKS_SERVER_FILE_INDEX_SQL,
  migrations,
  V8_BOOK_COLUMNS,
  V9_BOOK_COLUMNS,
  V10_BOOK_COLUMNS,
} from './schema';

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
  const completed =
    (oldPages > 0 && oldPagesRead >= oldPages) ||
    (typeof readingPercentage === 'number' && readingPercentage >= 1);
  if (completed) {
    return oldPages > 0 && newPages !== oldPages ? newPages : Math.max(oldPagesRead, newPages);
  }
  if (oldPages > 0 && oldPagesRead > 0 && oldPagesRead < oldPages && newPages !== oldPages) {
    return scaleInProgressPageNumber(oldPagesRead, oldPages, newPages);
  }
  return oldPagesRead;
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
  preMatchedOldIds?: ReadonlySet<string>,
  preMatchedNewIds?: ReadonlySet<string>,
): Map<string, string> {
  const existingIds = new Set(existing.map((book) => book.id));
  const incomingIds = new Set(incoming.map((book) => book.id));
  const matchedOld = new Set<string>(preMatchedOldIds);
  const matchedNew = new Set<string>(preMatchedNewIds);
  for (const id of existingIds) {
    if (incomingIds.has(id)) {
      matchedOld.add(id);
      matchedNew.add(id);
    }
  }
  const remapped = new Map<string, string>();
  if (matchedOld.size >= existing.length || matchedNew.size >= incoming.length) {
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
let localDatabaseEpoch = 0;
const serverSyncEpochs = new Map<string, number>();

function bumpServerSyncEpoch(serverId?: string): void {
  if (!serverId) {
    localDatabaseEpoch += 1;
    return;
  }
  serverSyncEpochs.set(serverId, (serverSyncEpochs.get(serverId) ?? 0) + 1);
}

export function getSyncEpoch(serverId: string): number {
  return localDatabaseEpoch + (serverSyncEpochs.get(serverId) ?? 0);
}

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

export function resolveRemappedBookId(bookId: string): string {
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
const REKEY_TEMP_PREFIX = '__turnleaf_rekey__:';

function readerPreferenceKeys(bookId: string): [string, string, string] {
  return [`readerBookmarks:${bookId}`, `readerHistory:${bookId}`, `readerAnnotations:${bookId}`];
}

interface ExistingBookIdentity {
  id: string;
  chapterId: number;
  fileId?: number | null;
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
  existingRows: readonly T[],
  claimedExistingIds: ReadonlySet<string>,
  book: BookRecord,
): T | undefined {
  const candidates = existingRows.filter((row) => !claimedExistingIds.has(row.id));
  if (book.fileId != null) {
    const exactMatches = candidates.filter((row) => row.fileId === book.fileId);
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
    if (book.syncProgress !== false) {
      const legacyId = legacyChapterBookId(serverId, book);
      const nullMatches = candidates.filter(
        (row) => row.fileId == null && (row.id === book.id || row.id === legacyId),
      );
      if (nullMatches.length > 0) {
        return [...nullMatches].sort((left, right) => {
          const leftId = left.id === book.id ? 0 : 1;
          const rightId = right.id === book.id ? 0 : 1;
          return leftId - rightId;
        })[0];
      }
    }
    return undefined;
  }
  return candidates.find((row) => row.id === book.id && row.fileId == null);
}

function planBookFileReconciliation<T extends ExistingBookIdentity>(
  serverId: string,
  existingRows: readonly T[],
  incomingBooks: readonly BookRecord[],
): BookReconciliationPlan {
  const incomingById = new Map(incomingBooks.map((book) => [book.id, book]));
  const matchedOldIdByIncomingId = new Map<string, string>();
  const claimedExistingIds = new Set<string>();
  const rekeys: Array<{ oldId: string; newId: string }> = [];

  for (const book of incomingById.values()) {
    const matched = findMatchingExistingBook(serverId, existingRows, claimedExistingIds, book);
    if (!matched) continue;
    claimedExistingIds.add(matched.id);
    matchedOldIdByIncomingId.set(book.id, matched.id);
    if (matched.id !== book.id) {
      rekeys.push({ oldId: matched.id, newId: book.id });
    }
  }

  const evictedIds = existingRows
    .filter((row) => !claimedExistingIds.has(row.id) && incomingById.has(row.id))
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
    localSyncedAt: row.local_synced_at
      ? normalizeKavitaUtcTimestamp(String(row.local_synced_at))
      : null,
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

function createBrowserState(): BrowserDatabaseState {
  return {
    serverConfig: null,
    books: [],
    readingState: {},
    syncQueue: {},
    preferences: {},
  };
}

function readBrowserState(): BrowserDatabaseState {
  if (typeof window === 'undefined') return createBrowserState();
  const raw = window.localStorage.getItem(BROWSER_STORAGE_KEY);
  if (!raw) return createBrowserState();
  try {
    const parsed = JSON.parse(raw) as Partial<BrowserDatabaseState>;
    const books = Array.isArray(parsed.books)
      ? (parsed.books as BookRecord[]).map((book) => ({
          ...book,
          ...(book.fileName !== undefined ? { fileName: sanitizeEpubFileName(book.fileName) } : {}),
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
                  chapterLabel: normalizeChapterLabel(row.chapterLabel),
                  ...(row.localSyncedAt !== undefined
                    ? { localSyncedAt: normalizeKavitaUtcTimestamp(row.localSyncedAt) }
                    : {}),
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
    return {
      serverConfig: parsed.serverConfig ?? null,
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
      preferences: parsed.preferences ?? {},
    };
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
  bumpServerSyncEpoch();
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
    bumpServerSyncEpoch();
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
  Partial<Pick<SQLiteDBConnection, 'query'>>;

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

  const touchesBooks = parsed.some((item) => item.table === 'books');
  const predecessorReadingStateStatements =
    migration.version === 7 && readingStateColumns && readingStateColumns.size > 0
      ? V1_READING_STATE_COLUMNS.flatMap((column) => {
          if (hasColumn('reading_state', column.name)) return [];
          stageColumn('reading_state', column.name);
          return [`ALTER TABLE reading_state ADD COLUMN ${column.name} ${column.definition};`];
        })
      : [];
  const predecessorBookColumns =
    migration.version === 9
      ? V8_BOOK_COLUMNS
      : migration.version === 10
        ? [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]
        : migration.version > 10 && touchesBooks
          ? REQUIRED_BOOK_COLUMNS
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
    (addedMissingV9Column ||
      (migration.version === 10 && !(await hasBooksServerFileIndex({ query: db.query.bind(db) }))))
      ? [BOOKS_SERVER_FILE_INDEX_SQL]
      : [];

  let skippedColumn = false;
  const prefixStatements = [...predecessorStatements, ...missingV9Index];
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

export async function migrateDatabase(db: MigrationConnection): Promise<void> {
  const current = await db.getVersion();
  const currentVersion = current.version ?? 0;
  const columnsByTable = new Map<string, Set<string>>();
  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;
    const prepared = await buildIdempotentMigrationSql(db, migration, columnsByTable);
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
      key.startsWith(historyPrefix)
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
  const [bookmarksPrefix, annotationsPrefix, historyPrefix] =
    serverScopedPreferencePrefixes(serverId);
  const matchesActiveServer = clearActiveServer && state.serverConfig?.id === serverId;
  const canClearFilterPrefs = !state.serverConfig || state.serverConfig.id === serverId;
  const matchingBookIds = new Set(
    state.books.filter((book) => book.serverId === serverId).map((book) => book.id),
  );
  const hasMatchingQueue = Object.values(state.syncQueue).some(
    (row) => row.serverId === serverId || matchingBookIds.has(row.bookId),
  );
  const hasMatchingPrefs =
    (canClearFilterPrefs &&
      SERVER_SCOPED_PREFERENCE_KEYS.some((key) => Object.hasOwn(state.preferences, key))) ||
    Object.keys(state.preferences).some(
      (key) =>
        key.startsWith(bookmarksPrefix) ||
        key.startsWith(annotationsPrefix) ||
        key.startsWith(historyPrefix),
    );
  if (
    !matchesActiveServer &&
    matchingBookIds.size === 0 &&
    !hasMatchingQueue &&
    !hasMatchingPrefs
  ) {
    return false;
  }
  for (const bookId of matchingBookIds) {
    for (const prefix of READER_PREFERENCE_PREFIXES) {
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
  if (canClearFilterPrefs) {
    for (const key of SERVER_SCOPED_PREFERENCE_KEYS) {
      delete state.preferences[key];
    }
  }
  for (const key of Object.keys(state.preferences)) {
    if (
      key.startsWith(bookmarksPrefix) ||
      key.startsWith(annotationsPrefix) ||
      key.startsWith(historyPrefix)
    ) {
      delete state.preferences[key];
    }
  }
  if (matchesActiveServer) {
    state.serverConfig = null;
    state.books = [];
    state.readingState = {};
    state.syncQueue = {};
    delete state.preferences.serverIdentityBinding;
    delete state.preferences.pendingServerIdentityGate;
  } else {
    state.books = state.books.filter((book) => book.serverId !== serverId);
  }
  return true;
}

function removeServerTasks(serverId: string): capTask[] {
  const [bookmarksPrefix, annotationsPrefix, historyPrefix] =
    serverScopedPreferencePrefixes(serverId);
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
          OR key IN (
            SELECT 'readerBookmarks:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerAnnotations:' || id FROM books WHERE server_id=?
            UNION ALL
            SELECT 'readerHistory:' || id FROM books WHERE server_id=?
          )`,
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
        serverId,
        serverId,
        serverId,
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
      bumpServerSyncEpoch(replacedServerId);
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
      bumpServerSyncEpoch(replacedServerId);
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
    let changed = false;
    updateBrowserState((state) => {
      changed = purgeBrowserServerData(state, serverId, true);
      const hadIdentityState =
        'serverIdentityBinding' in state.preferences ||
        'pendingServerIdentityGate' in state.preferences;
      delete state.preferences.serverIdentityBinding;
      delete state.preferences.pendingServerIdentityGate;
      return changed || hadIdentityState;
    });
    if (changed) bumpServerSyncEpoch(serverId);
    await clearUnconfirmedUploads(serverId);
    clearServerLineageRemaps(serverId);
    return;
  }
  bumpServerSyncEpoch(serverId);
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
      bumpServerSyncEpoch(serverId);
      purgePendingNativeServerPreferences(serverId, clearFilterPrefs, true);
      clearServerLineageRemaps(serverId);
    }
  });
  await clearUnconfirmedUploads(serverId);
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

function hasBookRoutingChanged(
  previous: Pick<BookRecord, 'libraryId' | 'seriesId' | 'volumeId' | 'chapterId'>,
  next: Pick<BookRecord, 'libraryId' | 'seriesId' | 'volumeId' | 'chapterId'>,
): boolean {
  return (
    previous.libraryId !== next.libraryId ||
    previous.seriesId !== next.seriesId ||
    previous.volumeId !== next.volumeId ||
    previous.chapterId !== next.chapterId
  );
}

/**
 * Reconcile a successful Kavita metadata snapshot. Complete snapshots remove
 * books that are gone remotely unless local state retains them; partial
 * snapshots set `preserveMissing` to leave unmatched rows untouched.
 * Invokes `onUnlockedQueuedSync` when queued sync items had availability restored,
 * routing updated, or lineage remapped.
 */
export async function reconcileBooks(
  serverId: string,
  books: BookRecord[],
  options: {
    preserveMissing?: boolean;
    snapshotStartedAt?: string;
    onUnlockedQueuedSync?: () => void;
  } = {},
): Promise<Map<string, string>> {
  const preserveMissing = options.preserveMissing === true;
  const snapshotStartedAt = normalizeKavitaUtcTimestamp(options.snapshotStartedAt);
  if (!Capacitor.isNativePlatform()) {
    let remapped = new Map<string, string>();
    let unlockedSync = false;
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
      const incomingList = [...incoming.values()];
      const existing = state.books.filter((book) => book.serverId === serverId);
      const existingById = new Map(existing.map((book) => [book.id, book]));
      const hasFileIds = incomingList.some((book) => book.fileId != null);
      const plan = hasFileIds ? planBookFileReconciliation(serverId, existing, incomingList) : null;
      const preMatchedOldIds = plan
        ? new Set<string>([...plan.claimedExistingIds, ...plan.evictedIds])
        : undefined;
      const preMatchedNewIds = plan
        ? new Set<string>([...plan.matchedOldIdByIncomingId.keys(), ...plan.evictedIds])
        : undefined;
      const lineageRemapped = preserveMissing
        ? new Map<string, string>()
        : matchBookLineage(existing, incomingList, preMatchedOldIds, preMatchedNewIds);

      remapped = new Map<string, string>();
      if (plan) {
        for (const { oldId, newId } of plan.rekeys) {
          if (oldId !== newId) remapped.set(oldId, newId);
        }
      }
      for (const [oldId, newId] of lineageRemapped) {
        remapped.set(oldId, newId);
      }
      const lineageRemappedFromNewId = new Map<string, string>();
      for (const [oldId, newId] of lineageRemapped) lineageRemappedFromNewId.set(newId, oldId);

      const previousReadingState = { ...state.readingState };
      const previousSyncQueue = { ...state.syncQueue };
      const previousPreferences = { ...state.preferences };

      const clearBookLocalArtifacts = (bookId: string): void => {
        delete state.readingState[bookId];
        delete state.syncQueue[bookId];
        for (const prefix of READER_PREFERENCE_PREFIXES) {
          delete state.preferences[`${prefix}${bookId}`];
        }
      };

      if (plan) {
        for (const evictedId of plan.evictedIds) {
          clearBookLocalArtifacts(evictedId);
        }
      }

      for (const [oldId, newId] of remapped) {
        const newBook = incoming.get(newId);
        const oldBook = existingById.get(oldId);
        if (!newBook || !oldBook) continue;
        if (!incoming.has(oldId)) {
          clearBookLocalArtifacts(oldId);
        }
        const migratedReading = previousReadingState[oldId];
        if (migratedReading) {
          state.readingState[newId] = {
            ...migratedReading,
            ...(newBook.syncProgress === false ? { pendingSync: false } : {}),
          };
        }
        const oldQueue = previousSyncQueue[oldId];
        if (oldQueue) {
          if (newBook.syncProgress === false) {
            delete state.syncQueue[newId];
          } else {
            unlockedSync = true;
            const oldHasDownload =
              Boolean(oldBook.downloadPath) || oldBook.downloadStatus === 'available';
            const oldDownloadedPages = oldHasDownload
              ? (oldBook.downloadedPages ?? (oldBook.pages > 0 ? oldBook.pages : null))
              : null;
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
            };
          }
        }
        for (const prefix of READER_PREFERENCE_PREFIXES) {
          const oldKey = `${prefix}${oldId}`;
          const newKey = `${prefix}${newId}`;
          const mergedPref = mergeReaderPreferenceValue(
            prefix,
            previousPreferences[oldKey],
            state.preferences[newKey],
          );
          if (mergedPref !== undefined) state.preferences[newKey] = mergedPref;
        }
      }

      const unmatched = existing.filter(
        (book) =>
          !(plan?.claimedExistingIds.has(book.id) ?? false) &&
          !incoming.has(book.id) &&
          !remapped.has(book.id),
      );
      const retained = preserveMissing
        ? unmatched
        : unmatched
            .filter((book) => hasBrowserLocalData(state, book))
            .map((book) => ({ ...withoutRemoteProgressMarkers(book), remoteAvailable: false }));
      if (!preserveMissing) {
        const retainedIds = new Set(retained.map((book) => book.id));
        for (const book of unmatched) {
          if (retainedIds.has(book.id)) continue;
          for (const prefix of READER_PREFERENCE_PREFIXES) {
            delete state.preferences[`${prefix}${book.id}`];
          }
        }
      }

      const began = snapshotStartedAt ? Date.parse(snapshotStartedAt) : Infinity;
      const merged = incomingList.map((book) => {
        const sourceOldId =
          lineageRemappedFromNewId.get(book.id) ??
          (plan ? plan.matchedOldIdByIncomingId.get(book.id) : book.id);
        const previous = sourceOldId ? existingById.get(sourceOldId) : undefined;
        const incomingRemoteSize = book.remoteFileSize ?? book.fileSize;
        const queueRow = state.syncQueue[book.id];
        if (!previous) {
          const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
          const newDownloadedPages = hasDownload
            ? (book.downloadedPages ?? (book.pages > 0 ? book.pages : null))
            : null;
          if (queueRow && (queueRow.serverId === serverId || !queueRow.serverId)) {
            if (book.syncProgress === false) {
              delete state.syncQueue[book.id];
              if (state.readingState[book.id]?.pendingSync) {
                state.readingState[book.id] = {
                  ...state.readingState[book.id]!,
                  pendingSync: false,
                };
              }
            } else if (!sourceOldId || sourceOldId === book.id) {
              queueRow.serverId = serverId;
              const nextEffectivePayload = updatePendingProgressRouting(queueRow.payloadJson, {
                libraryId: book.libraryId,
                seriesId: book.seriesId,
                volumeId: book.volumeId,
                chapterId: book.chapterId,
                pages: book.pages,
                pagesRead: book.pagesRead,
                downloadedPages: newDownloadedPages,
                downloadPath: book.downloadPath ?? null,
                downloadStatus: book.downloadStatus ?? 'none',
                percentage: state.readingState[book.id]?.percentage ?? null,
              });
              const payloadChanged = queueRow.payloadJson !== nextEffectivePayload;
              if (payloadChanged) {
                queueRow.payloadJson = updatePendingProgressRouting(
                  queueRow.payloadJson,
                  {
                    libraryId: book.libraryId,
                    seriesId: book.seriesId,
                    volumeId: book.volumeId,
                    chapterId: book.chapterId,
                    pages: book.pages,
                    pagesRead: book.pagesRead,
                    downloadedPages: newDownloadedPages,
                    downloadPath: book.downloadPath ?? null,
                    downloadStatus: book.downloadStatus ?? 'none',
                    percentage: state.readingState[book.id]?.percentage ?? null,
                  },
                  { persistBaseline: book.pages > 0 },
                );
                queueRow.attemptCount = 0;
                queueRow.lastAttemptAt = null;
                queueRow.lastError = null;
              }
              unlockedSync = true;
            }
          }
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
                  downloadedPages: newDownloadedPages,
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
        const remappedWithLocalProgress =
          lineageRemappedFromNewId.has(book.id) &&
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
        if (
          !lineageRemappedFromNewId.has(book.id) &&
          queueRow &&
          (queueRow.serverId === serverId || !queueRow.serverId)
        ) {
          if (book.syncProgress === false) {
            delete state.syncQueue[book.id];
            if (state.readingState[book.id]?.pendingSync) {
              state.readingState[book.id] = {
                ...state.readingState[book.id]!,
                pendingSync: false,
              };
            }
          } else {
            const availabilityRestored =
              previous.remoteAvailable === false || previous.id !== book.id;
            const routingChanged = hasBookRoutingChanged(previous, book);
            const previousEffectivePayload = updatePendingProgressRouting(queueRow.payloadJson, {
              libraryId: previous.libraryId,
              seriesId: previous.seriesId,
              volumeId: previous.volumeId,
              chapterId: previous.chapterId,
              pages: previous.pages,
              pagesRead: previous.pagesRead,
              downloadedPages,
              downloadPath: previous.downloadPath,
              downloadStatus: previous.downloadStatus,
              percentage: reading?.percentage ?? null,
            });
            const rewrittenPayloadJson = updatePendingProgressRouting(
              queueRow.payloadJson,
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
            );
            const nextEffectivePayload = updatePendingProgressRouting(rewrittenPayloadJson, {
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
            });
            const payloadChanged = previousEffectivePayload !== nextEffectivePayload;
            state.syncQueue[book.id] = {
              ...queueRow,
              serverId,
              payloadJson: rewrittenPayloadJson,
              ...(routingChanged || payloadChanged
                ? {
                    attemptCount: 0,
                    lastAttemptAt: null,
                    lastError: null,
                  }
                : {}),
            };
            if (availabilityRestored || routingChanged || payloadChanged) {
              unlockedSync = true;
            }
          }
        }
        return {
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
      });
      state.books = [
        ...state.books.filter((book) => book.serverId !== serverId),
        ...merged,
        ...retained,
      ];
    });
    recordLineageRemaps(serverId, books, remapped);
    for (const oldId of remapped.keys()) {
      await deleteUnconfirmedUpload(serverId, oldId);
    }
    if (unlockedSync) options.onUnlockedQueuedSync?.();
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
    options.onUnlockedQueuedSync,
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
  (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
   description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
   pages, pages_read, created_at, last_read_at, remote_available,
   remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, cover_path,
   file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
   sort_order, min_number, volume_number)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
   library_id=excluded.library_id, series_id=excluded.series_id,
   volume_id=excluded.volume_id, chapter_id=excluded.chapter_id,
   title=excluded.title, author=excluded.author, series=excluded.series,
   description_html=excluded.description_html, format=excluded.format,
   metadata_refreshed_at=excluded.metadata_refreshed_at,
   file_size=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available'
       THEN COALESCE(books.downloaded_bytes, books.file_size)
     ELSE COALESCE(excluded.remote_file_size, excluded.file_size, books.file_size)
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
  'series',
  'description_html',
  'cover_path',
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
}

const DEFAULT_IDENTITY_MIGRATION_SCHEMA: IdentityMigrationSchema = {
  extraBookColumns: [],
  bookColumnsCsv: bookColumnsWithoutId,
  studyTables: new Set(),
  hasSyncQueueErrorKeys: false,
};

const SAFE_SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;

async function queryIdentityMigrationSchema(
  db: Pick<SQLiteDBConnection, 'query'>,
): Promise<IdentityMigrationSchema> {
  const [tableInfo, syncQueueInfo, studyTableInfo] = await Promise.all([
    db.query("PRAGMA table_info('books')"),
    db.query("PRAGMA table_info('sync_queue')"),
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
  const syncQueueColumns = new Set(
    (syncQueueInfo.values ?? []).map((row) => String(row.name).toLowerCase()),
  );
  return {
    extraBookColumns,
    bookColumnsCsv: allColumns,
    studyTables,
    hasSyncQueueErrorKeys:
      syncQueueColumns.has('last_error_key') && syncQueueColumns.has('last_error_params'),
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
      statement: `DELETE FROM preferences WHERE key IN (?, ?, ?)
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
        WHERE key IN (?, ?, ?)`,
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
      statement: `DELETE FROM preferences WHERE key IN (?, ?, ?)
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
      const allowNull = book.syncProgress === false ? 0 : 1;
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
  const result = await db.query('SELECT id, chapter_id, file_id FROM books WHERE server_id = ?', [
    serverId,
  ]);
  return (result.values ?? []).map((row) => ({
    id: String(row.id),
    chapterId: Number(row.chapter_id),
    fileId: parseNullableInteger(row.file_id),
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

const retainedBookCondition = `(download_path IS NOT NULL OR download_status='available'
  OR EXISTS (SELECT 1 FROM reading_state WHERE reading_state.book_id=books.id)
  OR EXISTS (SELECT 1 FROM sync_queue WHERE sync_queue.book_id=books.id)
  OR EXISTS (
    SELECT 1 FROM preferences
    WHERE preferences.key IN (
      'readerBookmarks:' || books.id,
      'readerAnnotations:' || books.id,
      'readerHistory:' || books.id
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
  if (studyChecks.length === 0) return retainedBookCondition;
  return `(${retainedBookCondition} OR ${studyChecks.join(' OR ')})`;
}

interface ExistingBookSnapshot extends LineageCandidate {
  libraryId: number;
  volumeId: number;
  fileId: number | null;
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
  onUnlockedQueuedSync?: () => void,
): Promise<Map<string, string>> {
  if (preserveMissing && books.length === 0) return new Map();
  const hasFileIds = books.some((book) => book.fileId != null);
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
    const remapped = new Map<string, string>();
    let lineageRemapped = new Map<string, string>();
    let identityTasks: capTask[] = [];
    let schema = DEFAULT_IDENTITY_MIGRATION_SCHEMA;
    let unlockedSync = false;
    const reroutedQueueUpdates: Array<{
      bookId: string;
      payloadJson: string;
      rawPayload: string;
      resetErrorState: boolean;
    }> = [];
    const droppedQueueBookIds: string[] = [];
    const existingById = new Map<string, ExistingBookSnapshot>();
    const readingByBookId = new Map<
      string,
      {
        localUpdatedAt: string;
        localSyncedAt: string | null;
        pendingSync: boolean;
        percentage: number | null;
      }
    >();
    const syncPayloadByBookId = new Map<string, string>();
    const readerPreferences = new Map<string, string>();
    let queuedRows: Record<string, unknown>[] = [];

    if (typeof db.query === 'function') {
      const queryDb = { query: db.query.bind(db) };
      if (!preserveMissing || hasFileIds) {
        const existingRows =
          (
            await queryDb.query(
              `SELECT id, library_id, series_id, volume_id, chapter_id, file_id, sync_progress,
                title, author, series, pages, pages_read, created_at, last_read_at,
                download_path, download_status, file_size, remote_file_size,
                downloaded_bytes, downloaded_pages, chapter_key
              FROM books WHERE server_id=?`,
              [serverId],
            )
          ).values ?? [];
        for (const row of existingRows) {
          const snapshot: ExistingBookSnapshot = {
            id: String(row.id),
            libraryId: Number(row.library_id ?? 0),
            seriesId: Number(row.series_id ?? 0),
            volumeId: Number(row.volume_id ?? 0),
            chapterId: Number(row.chapter_id ?? 0),
            fileId: parseNullableInteger(row.file_id),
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
          };
          existingById.set(snapshot.id, snapshot);
        }
      }

      queuedRows =
        (
          await queryDb.query(
            `SELECT books.*,
              sync_queue.book_id AS sync_book_id,
              sync_queue.payload_json AS sync_payload_json
            FROM sync_queue LEFT JOIN books ON books.id=sync_queue.book_id
            WHERE books.server_id=? OR books.id IS NULL`,
            [serverId],
          )
        ).values ?? [];
      for (const row of queuedRows) {
        if (row.sync_book_id != null && row.sync_payload_json != null) {
          syncPayloadByBookId.set(String(row.sync_book_id), String(row.sync_payload_json));
        }
      }

      const existingSnapshots = [...existingById.values()];
      const plan = hasFileIds
        ? planBookFileReconciliation(serverId, existingSnapshots, books)
        : null;
      if ((plan && plan.rekeys.length > 0) || !preserveMissing || queuedRows.length > 0) {
        schema = await queryIdentityMigrationSchema(queryDb);
      }
      if (plan) {
        identityTasks = plannedNativeIdentityTasks(serverId, plan, schema);
        for (const { oldId, newId } of plan.rekeys) {
          if (oldId !== newId) remapped.set(oldId, newId);
        }
      }

      if (!preserveMissing || hasFileIds) {
        if (!preserveMissing) {
          const preMatchedOldIds = plan
            ? new Set<string>([...plan.claimedExistingIds, ...plan.evictedIds])
            : undefined;
          const preMatchedNewIds = plan
            ? new Set<string>([...plan.matchedOldIdByIncomingId.keys(), ...plan.evictedIds])
            : undefined;
          lineageRemapped = matchBookLineage(
            existingSnapshots,
            books,
            preMatchedOldIds,
            preMatchedNewIds,
          );
          for (const [oldId, newId] of lineageRemapped) {
            remapped.set(oldId, newId);
          }
        }

        const hasInPlacePageOrKeyChange = books.some((incomingBook) => {
          const matchedOldId =
            plan?.matchedOldIdByIncomingId.get(incomingBook.id) ?? incomingBook.id;
          const oldSnapshot = existingById.get(matchedOldId);
          return Boolean(
            oldSnapshot &&
            ((oldSnapshot.pages > 0 &&
              incomingBook.pages > 0 &&
              oldSnapshot.pages !== incomingBook.pages) ||
              matchedOldId !== incomingBook.id),
          );
        });

        const prefKeysToLoad: string[] = [];
        if (lineageRemapped.size > 0 || hasInPlacePageOrKeyChange || queuedRows.length > 0) {
          for (const [oldId, newId] of lineageRemapped) {
            for (const prefix of READER_PREFERENCE_PREFIXES) {
              prefKeysToLoad.push(`${prefix}${oldId}`, `${prefix}${newId}`);
            }
          }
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
          const queryReadingRows = async (): Promise<DBSQLiteValues> => {
            try {
              return await queryDb.query(
                `SELECT book_id, local_updated_at, local_synced_at, synced_local_updated_at, pending_sync, percentage
                FROM reading_state WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
                [serverId],
              );
            } catch (error) {
              if (!isMissingColumnError(error)) throw error;
              return await queryDb.query(
                `SELECT book_id, local_updated_at, synced_local_updated_at, pending_sync, percentage
                FROM reading_state WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
                [serverId],
              );
            }
          };
          const [readingRows, ...prefResults] = await Promise.all([
            queryReadingRows(),
            ...prefChunks,
          ]);
          for (const row of readingRows.values ?? []) {
            readingByBookId.set(String(row.book_id), {
              localUpdatedAt: String(row.local_updated_at),
              localSyncedAt: row.local_synced_at
                ? normalizeKavitaUtcTimestamp(String(row.local_synced_at))
                : row.synced_local_updated_at
                  ? normalizeKavitaUtcTimestamp(String(row.synced_local_updated_at))
                  : null,
              pendingSync: Number(row.pending_sync) === 1,
              percentage: row.percentage == null ? null : Number(row.percentage),
            });
          }
          for (const prefRows of prefResults) {
            for (const row of prefRows.values ?? []) {
              readerPreferences.set(String(row.key), String(row.value));
            }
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
    } else if (hasFileIds) {
      identityTasks = sqlOnlyIdentityTasks(serverId, books);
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
    const incomingById = new Map<string, BookRecord>(books.map((book) => [book.id, book]));
    for (const row of queuedRows) {
      const bookId = String(row.sync_book_id);
      if (lineageRemapped.has(bookId)) {
        const targetBook = incomingById.get(lineageRemapped.get(bookId)!);
        if (targetBook?.syncProgress !== false) unlockedSync = true;
        continue;
      }
      const rekeyedTargetId = remapped.get(bookId);
      const effectiveBookId = rekeyedTargetId ?? bookId;
      const incoming = incomingById.get(effectiveBookId);
      if (!incoming) continue;
      if (incoming.syncProgress === false) {
        droppedQueueBookIds.push(effectiveBookId);
        continue;
      }
      const hadBook = row.server_id != null;
      const availabilityRestored =
        Boolean(rekeyedTargetId) || !hadBook || Number(row.remote_available ?? 1) === 0;
      const prevPages = Number(row.pages ?? 0);
      const prevPagesRead = Number(row.pages_read ?? 0);
      const prevFileId = parseNullableInteger(row.file_id);
      const prevMultiFile = Number(row.multi_file_chapter ?? 0) !== 0;
      const prevDownloadPath = row.download_path ? String(row.download_path) : null;
      const prevDownloadStatus = String(row.download_status ?? 'none');
      const prevHasDownload = Boolean(prevDownloadPath) || prevDownloadStatus === 'available';
      const rawPrevDownloadedPages = parseNullableInteger(row.downloaded_pages);
      const prevDownloadedPages = prevHasDownload
        ? (rawPrevDownloadedPages ?? (prevPages > 0 ? prevPages : null))
        : null;
      const readingPct = readingByBookId.get(bookId)?.percentage ?? null;
      const isLegacyMultiFileSplit =
        hadBook && prevFileId == null && !prevMultiFile && Boolean(incoming.multiFileChapter);
      const nextPagesRead = !hadBook
        ? incoming.pagesRead
        : isLegacyMultiFileSplit
          ? prevPagesRead
          : scalePreservedPagesRead(prevPages, prevPagesRead, incoming.pages, readingPct);
      const rawPayload = String(row.sync_payload_json);
      const previousEffectivePayload = hadBook
        ? updatePendingProgressRouting(rawPayload, {
            libraryId: Number(row.library_id),
            seriesId: Number(row.series_id),
            volumeId: Number(row.volume_id),
            chapterId: Number(row.chapter_id),
            pages: prevPages,
            pagesRead: prevPagesRead,
            downloadedPages: prevDownloadedPages,
            downloadPath: prevDownloadPath,
            downloadStatus: prevDownloadStatus,
            percentage: readingPct,
          })
        : rawPayload;
      const rewrittenPayload = updatePendingProgressRouting(
        rawPayload,
        {
          libraryId: incoming.libraryId,
          seriesId: incoming.seriesId,
          volumeId: incoming.volumeId,
          chapterId: incoming.chapterId,
          pages: incoming.pages,
          pagesRead: nextPagesRead,
          downloadedPages: isLegacyMultiFileSplit ? null : prevDownloadedPages,
          downloadPath: incoming.downloadPath ?? prevDownloadPath,
          downloadStatus: prevHasDownload ? 'available' : incoming.downloadStatus,
          percentage: readingPct,
        },
        hadBook
          ? {
              sourcePages: isLegacyMultiFileSplit ? incoming.pages : prevPages,
              persistBaseline: !isLegacyMultiFileSplit,
            }
          : { persistBaseline: incoming.pages > 0 },
      );
      const nextEffectivePayload = updatePendingProgressRouting(rewrittenPayload, {
        libraryId: incoming.libraryId,
        seriesId: incoming.seriesId,
        volumeId: incoming.volumeId,
        chapterId: incoming.chapterId,
        pages: incoming.pages,
        pagesRead: nextPagesRead,
        downloadedPages: isLegacyMultiFileSplit ? null : prevDownloadedPages,
        downloadPath: incoming.downloadPath ?? prevDownloadPath,
        downloadStatus: prevHasDownload ? 'available' : incoming.downloadStatus,
        percentage: readingPct,
      });
      const routingChanged =
        hadBook &&
        hasBookRoutingChanged(
          {
            libraryId: Number(row.library_id),
            seriesId: Number(row.series_id),
            volumeId: Number(row.volume_id),
            chapterId: Number(row.chapter_id),
          },
          incoming,
        );
      const payloadChanged = previousEffectivePayload !== nextEffectivePayload;
      if (routingChanged || payloadChanged || rewrittenPayload !== rawPayload) {
        reroutedQueueUpdates.push({
          bookId: effectiveBookId,
          payloadJson: rewrittenPayload,
          rawPayload,
          resetErrorState: routingChanged || payloadChanged,
        });
      }
      if (availabilityRestored || routingChanged || payloadChanged) unlockedSync = true;
    }
    const began = normalizedSnapshotStartedAt ? Date.parse(normalizedSnapshotStartedAt) : Infinity;

    const tasks: capTask[] = [];
    if (!preserveMissing) {
      tasks.push({
        statement: 'UPDATE books SET remote_available=0 WHERE server_id=? AND remote_available=1',
        values: [serverId],
      });
    }
    tasks.push(...identityTasks);

    const mergedPagesReadByNewId = new Map<string, number>();
    for (const book of books) {
      const normalizedBookLastReadAt = normalizeKavitaUtcTimestamp(book.lastReadAt);
      incomingById.set(book.id, book);
      const oldId = lineageRemappedFromNewId.get(book.id);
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
      const localSyncedAt = normalizeKavitaUtcTimestamp(oldReading?.localSyncedAt);
      const changedDuringRefresh =
        Boolean(oldReading) &&
        ((localUpdatedAt !== null && Date.parse(localUpdatedAt) >= began) ||
          (localSyncedAt !== null && Date.parse(localSyncedAt) >= began));
      const localOnlyProgress = book.syncProgress === false || oldRow.syncProgress === false;
      const remappedWithLocalProgress =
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
      mergedPagesReadByNewId.set(book.id, nextPagesRead);
      tasks.push(
        replaceBookTask(
          serverId,
          {
            ...book,
            fileId: book.fileId ?? oldRow.fileId ?? null,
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

    const clearErrorKeys = schema.hasSyncQueueErrorKeys
      ? ', last_error_key=NULL, last_error_params=NULL'
      : '';
    for (const bookId of droppedQueueBookIds) {
      tasks.push(
        {
          statement: 'DELETE FROM sync_queue WHERE book_id=?',
          values: [bookId],
        },
        {
          statement: 'UPDATE reading_state SET pending_sync=0 WHERE book_id=?',
          values: [bookId],
        },
      );
    }
    for (const { bookId, payloadJson, rawPayload, resetErrorState } of reroutedQueueUpdates) {
      tasks.push({
        statement: resetErrorState
          ? `UPDATE sync_queue SET payload_json=?, attempt_count=0, last_attempt_at=NULL, last_error=NULL${clearErrorKeys} WHERE book_id=? AND payload_json=?`
          : 'UPDATE sync_queue SET payload_json=? WHERE book_id=? AND payload_json=?',
        values: [payloadJson, bookId, rawPayload],
      });
    }

    for (const [oldId, newId] of lineageRemapped) {
      const newBook = incomingById.get(newId);
      if (!newBook) continue;
      if (schema.extraBookColumns.length > 0) {
        const oldRow = existingById.get(oldId);
        const columnsToPreserve = schema.extraBookColumns.filter(
          (col) => col !== 'has_cover_image' || oldRow?.seriesId === newBook.seriesId,
        );
        if (columnsToPreserve.length > 0) {
          const assignments = columnsToPreserve
            .map(
              (col) =>
                `${col} = COALESCE(books.${col}, (SELECT old.${col} FROM books AS old WHERE old.id = ?))`,
            )
            .join(', ');
          tasks.push({
            statement: `UPDATE books SET ${assignments} WHERE id=?`,
            values: [...columnsToPreserve.map(() => oldId), newId],
          });
        }
      }
      if (readingByBookId.has(oldId)) {
        tasks.push({
          statement:
            newBook.syncProgress === false
              ? 'UPDATE OR REPLACE reading_state SET book_id=?, pending_sync=0 WHERE book_id=?'
              : 'UPDATE OR REPLACE reading_state SET book_id=? WHERE book_id=?',
          values: [newId, oldId],
        });
      }
      const oldPayloadJson = syncPayloadByBookId.get(oldId);
      if (oldPayloadJson !== undefined) {
        if (newBook.syncProgress === false) {
          tasks.push({
            statement: 'DELETE FROM sync_queue WHERE book_id=?',
            values: [oldId],
          });
        } else {
          const oldRow = existingById.get(oldId);
          const oldReading = readingByBookId.get(oldId);
          const oldHasDownload =
            Boolean(oldRow?.downloadPath) || oldRow?.downloadStatus === 'available';
          const oldDownloadedPages = oldHasDownload
            ? (oldRow?.downloadedPages ?? (oldRow && oldRow.pages > 0 ? oldRow.pages : null))
            : null;
          const rewrittenPayload = updatePendingProgressRouting(
            oldPayloadJson,
            {
              libraryId: newBook.libraryId,
              seriesId: newBook.seriesId,
              volumeId: newBook.volumeId,
              chapterId: newBook.chapterId,
              pages: newBook.pages,
              pagesRead: mergedPagesReadByNewId.get(newId) ?? newBook.pagesRead,
              downloadedPages: oldDownloadedPages,
              downloadPath: newBook.downloadPath ?? oldRow?.downloadPath ?? null,
              downloadStatus: oldHasDownload ? 'available' : newBook.downloadStatus,
              percentage: oldReading?.percentage ?? null,
            },
            { sourcePages: oldRow?.pages, persistBaseline: true },
          );
          tasks.push({
            statement: `UPDATE OR REPLACE sync_queue
              SET book_id=?, payload_json=?, attempt_count=0, last_attempt_at=NULL, last_error=NULL${clearErrorKeys}
              WHERE book_id=?`,
            values: [newId, rewrittenPayload, oldId],
          });
        }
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
      for (const studyTable of OPTIONAL_STUDY_TABLES) {
        if (schema.studyTables.has(studyTable)) {
          tasks.push({
            statement: `UPDATE OR IGNORE ${studyTable} SET book_id = ? WHERE book_id = ?`,
            values: [newId, oldId],
          });
        }
      }
      tasks.push({
        statement: 'DELETE FROM books WHERE id=?',
        values: [oldId],
      });
    }

    if (!preserveMissing) {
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
        )`,
        values: [serverId, serverId, serverId],
      });
      tasks.push({
        statement: `DELETE FROM books WHERE server_id=? AND remote_available=0
          AND NOT ${effectiveRetainedCondition}`,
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
      for (const oldId of remapped.keys()) {
        await deleteUnconfirmedUpload(serverId, oldId);
      }
      for (const droppedId of droppedQueueBookIds) {
        await deleteUnconfirmedUpload(serverId, droppedId);
      }
      if (unlockedSync) onUnlockedQueuedSync?.();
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
}

function bookSelectColumns(includeDescription: boolean): string {
  return `id, server_id, library_id, series_id, volume_id, chapter_id, file_id, file_name,
      title, author, series, cover_path, format, pages, pages_read, created_at, last_read_at,
      download_path, download_status, file_size, remote_file_size, downloaded_bytes,
      downloaded_pages, chapter_key, chapter_epub_index, multi_file_chapter, sync_progress,
      remote_available, sort_order, min_number, volume_number,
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
    ...(row.chapter_key ? { chapterKey: String(row.chapter_key) } : {}),
    remoteAvailable: Number(row.remote_available ?? 1) !== 0,
    sortOrder: parseNullableNumber(row.sort_order),
    minNumber: parseNullableNumber(row.min_number),
    volumeNumber: parseNullableNumber(row.volume_number),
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

export interface MarkDownloadedBaseline {
  downloadedBytes?: number | null | undefined;
  downloadedPages?: number | null | undefined;
  preserveCatalogBaseline?: boolean | undefined;
}

export async function markDownloaded(
  bookId: string,
  path: string,
  size: number,
  baseline?: MarkDownloadedBaseline,
): Promise<void> {
  const baselineBytes = baseline?.downloadedBytes ?? size;
  const validBaselinePages =
    baseline?.downloadedPages != null && baseline.downloadedPages > 0
      ? baseline.downloadedPages
      : null;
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
        const downloadedPages = validBaselinePages ?? (book.pages > 0 ? book.pages : null);
        const nextPages =
          syncCatalogBaseline && validBaselinePages !== null ? validBaselinePages : book.pages;
        const remoteFileSize = syncCatalogBaseline
          ? baselineBytes
          : book.remoteFileSize !== undefined
            ? book.remoteFileSize
            : previouslyUndownloaded
              ? (book.fileSize ?? null)
              : null;
        return {
          ...book,
          downloadPath: path,
          downloadStatus: 'available',
          fileSize: size,
          pages: nextPages,
          remoteFileSize,
          downloadedBytes: baselineBytes,
          downloadedPages,
          downloadOutdated: isBookDownloadOutdated({
            downloadPath: path,
            downloadStatus: 'available',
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

const syncQueueUpsertStatement = `INSERT INTO sync_queue
  (book_id,payload_json,created_at,updated_at,revision)
  SELECT ?,?,?,?,COALESCE((SELECT sync_revision FROM reading_state WHERE book_id=?),1)
  WHERE EXISTS (SELECT 1 FROM books WHERE id=?)
  ON CONFLICT(book_id) DO UPDATE SET payload_json=excluded.payload_json,
  attempt_count=0,last_attempt_at=NULL,last_error=NULL,last_error_key=NULL,last_error_params=NULL,
  updated_at=excluded.updated_at,revision=excluded.revision`;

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
    const state = readBrowserState();
    const readingState = state.readingState[bookId];
    if (!readingState) return null;
    return {
      ...readingState,
      chapterLabel: normalizeChapterLabel(readingState.chapterLabel),
      ...(readingState.localSyncedAt !== undefined
        ? { localSyncedAt: normalizeKavitaUtcTimestamp(readingState.localSyncedAt) }
        : {}),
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

interface BookProgressTarget {
  serverId: string;
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  pages: number;
}

function resolveBookProgressTarget(
  fallback: BookRecord,
  persisted: Partial<BookProgressTarget> | null | undefined,
): BookProgressTarget {
  if (!persisted) {
    return {
      serverId: fallback.serverId,
      libraryId: fallback.libraryId,
      seriesId: fallback.seriesId,
      volumeId: fallback.volumeId,
      chapterId: fallback.chapterId,
      pages: fallback.pages,
    };
  }
  return {
    serverId: persisted.serverId ?? fallback.serverId,
    libraryId: persisted.libraryId ?? fallback.libraryId,
    seriesId: persisted.seriesId ?? fallback.seriesId,
    volumeId: persisted.volumeId ?? fallback.volumeId,
    chapterId: persisted.chapterId ?? fallback.chapterId,
    pages: persisted.pages !== undefined && persisted.pages > 0 ? persisted.pages : fallback.pages,
  };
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

function mergePersistedBookTarget(book: BookRecord, row: Record<string, unknown>): BookRecord {
  const persistedPages = row.pages !== undefined ? Number(row.pages ?? 0) : 0;
  const downloadPath =
    row.download_path !== undefined
      ? row.download_path
        ? String(row.download_path)
        : null
      : book.downloadPath;
  const downloadStatus =
    row.download_status !== undefined ? String(row.download_status ?? 'none') : book.downloadStatus;
  const hasDownload = Boolean(downloadPath) || downloadStatus === 'available';
  const downloadedPages = hasDownload
    ? row.downloaded_pages != null
      ? parseNullableInteger(row.downloaded_pages)
      : (book.downloadedPages ?? null)
    : null;
  return {
    ...book,
    ...(row.id !== undefined ? { id: String(row.id) } : {}),
    ...(row.server_id !== undefined ? { serverId: String(row.server_id) } : {}),
    ...(row.library_id !== undefined ? { libraryId: Number(row.library_id) } : {}),
    ...(row.series_id !== undefined ? { seriesId: Number(row.series_id) } : {}),
    ...(row.volume_id !== undefined ? { volumeId: Number(row.volume_id) } : {}),
    ...(row.chapter_id !== undefined ? { chapterId: Number(row.chapter_id) } : {}),
    ...(row.sync_progress !== undefined
      ? { syncProgress: Number(row.sync_progress ?? 1) !== 0 }
      : {}),
    pages: persistedPages > 0 ? persistedPages : book.pages,
    downloadPath,
    downloadStatus,
    downloadedPages,
  };
}

async function resolveNativeProgressTargetBook(
  db: Pick<SQLiteDBConnection, 'query'>,
  book: BookRecord,
): Promise<BookRecord> {
  const selectBook = 'SELECT * FROM books WHERE id=? LIMIT 1';
  const existingRow = (await db.query(selectBook, [book.id])).values?.[0] as
    Record<string, unknown> | undefined;
  if (existingRow) {
    return mergePersistedBookTarget(book, existingRow);
  }
  const candidateId = resolveRemappedBookId(book.id);
  if (candidateId === book.id) return book;
  const remappedRow = (await db.query(selectBook, [candidateId])).values?.[0] as
    Record<string, unknown> | undefined;
  return remappedRow ? mergePersistedBookTarget(book, remappedRow) : book;
}

export async function saveLocalProgress(
  book: BookRecord,
  cfi: string,
  xpath: string | null,
  percentage: number,
  spineIndex?: number,
  chapterLabel?: string | null,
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
      const target = resolveBookProgressTarget(book, stored);
      const shouldSync = stored.syncProgress !== false && book.syncProgress !== false;
      const hasDownload = Boolean(
        stored.downloadPath ||
        stored.downloadStatus === 'available' ||
        book.downloadPath ||
        book.downloadStatus === 'available',
      );
      const downloadedPages = hasDownload
        ? (book.downloadedPages ?? stored.downloadedPages ?? null)
        : null;
      const totalPages = target.pages || book.pages;
      const incompatibleSpine =
        downloadedPages != null &&
        downloadedPages > 0 &&
        totalPages > 0 &&
        downloadedPages !== totalPages;
      const pagesRead = toKavitaPageNumber(percentage, totalPages, spineIndex, downloadedPages);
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
        localSyncedAt: previousReadingState?.localSyncedAt ?? null,
        serverPageNum: previousReadingState?.serverPageNum ?? null,
        serverXpath: previousReadingState?.serverXpath ?? null,
        serverUpdatedAt: previousReadingState?.serverUpdatedAt ?? null,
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
            bookScrollId: incompatibleSpine ? null : xpath,
            ...(totalPages > 0 ? { pageCount: totalPages } : {}),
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
    const targetBook = await resolveNativeProgressTargetBook(db, book);
    const shouldSync = targetBook.syncProgress !== false && book.syncProgress !== false;
    const totalPages = targetBook.pages;
    const hasDownload =
      Boolean(targetBook.downloadPath) || targetBook.downloadStatus === 'available';
    const downloadedPages = hasDownload ? (targetBook.downloadedPages ?? null) : null;
    const incompatibleSpine =
      downloadedPages != null &&
      downloadedPages > 0 &&
      totalPages > 0 &&
      downloadedPages !== totalPages;
    const pagesRead = toKavitaPageNumber(percentage, totalPages, spineIndex, downloadedPages);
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
    const payload: PendingProgressPayload = {
      libraryId: targetBook.libraryId,
      seriesId: targetBook.seriesId,
      volumeId: targetBook.volumeId,
      chapterId: targetBook.chapterId,
      pageNum: pagesRead,
      bookScrollId: incompatibleSpine ? null : xpath,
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
      const target = resolveBookProgressTarget(book, stored);
      const shouldSync = stored.syncProgress !== false && book.syncProgress !== false;
      const completedPages = Math.max(book.pages, target.pages);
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
        localSyncedAt: previousReadingState?.localSyncedAt ?? null,
        serverPageNum: previousReadingState?.serverPageNum ?? null,
        serverXpath: previousReadingState?.serverXpath ?? null,
        serverUpdatedAt: previousReadingState?.serverUpdatedAt ?? null,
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
    const targetBook = await resolveNativeProgressTargetBook(db, book);
    const shouldSync = targetBook.syncProgress !== false && book.syncProgress !== false;
    const completedPages = Math.max(book.pages, targetBook.pages);
    const payload: PendingProgressPayload = {
      libraryId: targetBook.libraryId,
      seriesId: targetBook.seriesId,
      volumeId: targetBook.volumeId,
      chapterId: targetBook.chapterId,
      pageNum: completedPages,
      bookScrollId: null,
    };
    const tasks: capTask[] = [
      {
        statement: 'UPDATE books SET pages_read=MAX(pages, ?), last_read_at=? WHERE id=?',
        values: [completedPages, now, targetBook.id],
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
}

type BookProgressRouting = Pick<BookRecord, 'libraryId' | 'seriesId' | 'volumeId' | 'chapterId'> & {
  pages?: number | undefined;
  pagesRead?: number | undefined;
  downloadedPages?: number | null | undefined;
  downloadPath?: string | null | undefined;
  downloadStatus?: string | undefined;
  percentage?: number | null | undefined;
};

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
      ((rawScrollId === null &&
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
        (incompatibleSpine && typeof book.pagesRead === 'number' && book.pagesRead >= totalPages));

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
    if (completed || incompatibleSpine) {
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

function getBrowserEffectiveSyncPayload(
  state: BrowserDatabaseState,
  bookId: string,
  row: BrowserSyncQueueRow,
): string {
  const book = state.books.find((item) => item.id === bookId);
  if (!book) return row.payloadJson;
  const formatted = formatBrowserBook(state, book, false);
  return updatePendingProgressRouting(row.payloadJson, {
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
  });
}

function getNativeEffectiveSyncPayload(row: Record<string, unknown>): string {
  const rawPayload = String(
    row.sync_payload_json !== undefined ? row.sync_payload_json : row.payload_json,
  );
  if (row.library_id == null) return rawPayload;
  const pages = Number(row.pages ?? 0);
  const downloadPath = row.download_path ? String(row.download_path) : null;
  const downloadStatus = String(row.download_status ?? 'none');
  const hasDownload = Boolean(downloadPath) || downloadStatus === 'available';
  const rawDownloadedPages = parseNullableInteger(row.downloaded_pages);
  const downloadedPages =
    rawDownloadedPages == null ? (hasDownload && pages > 0 ? pages : null) : rawDownloadedPages;
  return updatePendingProgressRouting(rawPayload, {
    libraryId: Number(row.library_id),
    seriesId: Number(row.series_id),
    volumeId: Number(row.volume_id),
    chapterId: Number(row.chapter_id),
    ...(row.pages !== undefined ? { pages } : {}),
    ...(row.pages_read !== undefined ? { pagesRead: Number(row.pages_read ?? 0) } : {}),
    ...(row.downloaded_pages !== undefined || row.download_path !== undefined
      ? { downloadedPages, downloadPath, downloadStatus }
      : {}),
    ...(row.reading_percentage !== undefined || row.percentage !== undefined
      ? {
          percentage:
            row.reading_percentage !== undefined
              ? row.reading_percentage == null
                ? null
                : Number(row.reading_percentage)
              : row.percentage == null
                ? null
                : Number(row.percentage),
        }
      : {}),
  });
}

export async function getPendingSync(serverId: string): Promise<PendingSyncItem[]> {
  const epoch = getSyncEpoch(serverId);
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    if (getSyncEpoch(serverId) !== epoch) return [];
    return getBrowserSyncRows(state, serverId)
      .sort((a, b) => a.row.updatedAt.localeCompare(b.row.updatedAt))
      .map(({ bookId, row }) => ({
        bookId,
        payload: getBrowserEffectiveSyncPayload(state, bookId, row),
        updatedAt: row.updatedAt,
        revision: row.revision,
      }));
  }
  const targetEpoch = databaseResetGeneration;
  const db = await openConnectionForEpoch(targetEpoch);
  if (
    !db ||
    resetting ||
    getSyncEpoch(serverId) !== epoch ||
    databaseResetGeneration !== targetEpoch ||
    connection !== db
  ) {
    return [];
  }
  let result: DBSQLiteValues;
  try {
    result = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        books.library_id,books.series_id,books.volume_id,books.chapter_id,
        books.pages,books.pages_read,books.downloaded_pages,books.download_path,books.download_status,
        reading_state.percentage
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      LEFT JOIN reading_state ON reading_state.book_id=sync_queue.book_id
      WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress=1
      ORDER BY sync_queue.updated_at`,
      [serverId],
    );
  } catch (error) {
    if (!(error instanceof Error) || !/no such column/i.test(error.message)) throw error;
    if (
      resetting ||
      getSyncEpoch(serverId) !== epoch ||
      databaseResetGeneration !== targetEpoch ||
      connection !== db
    ) {
      return [];
    }
    const fallback = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        books.library_id,books.series_id,books.volume_id,books.chapter_id
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress=1
      ORDER BY sync_queue.updated_at`,
      [serverId],
    );
    if (
      resetting ||
      getSyncEpoch(serverId) !== epoch ||
      databaseResetGeneration !== targetEpoch ||
      connection !== db
    ) {
      return [];
    }
    return (fallback.values ?? []).map((row) => ({
      bookId: String(row.book_id),
      payload: getNativeEffectiveSyncPayload(row),
      updatedAt: String(row.updated_at),
      revision: Number(row.revision),
    }));
  }
  if (
    resetting ||
    getSyncEpoch(serverId) !== epoch ||
    databaseResetGeneration !== targetEpoch ||
    connection !== db
  ) {
    return [];
  }
  return (result.values ?? []).map((row) => ({
    bookId: String(row.book_id),
    payload: getNativeEffectiveSyncPayload(row),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision),
  }));
}

export async function getActivePendingSyncItem(
  serverId: string,
  bookId: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
): Promise<PendingSyncItem | null> {
  const epoch = getSyncEpoch(serverId);
  if (!Capacitor.isNativePlatform()) {
    const state = readBrowserState();
    if (getSyncEpoch(serverId) !== epoch) return null;
    const match = getBrowserSyncRows(state, serverId).find(
      (entry) =>
        entry.bookId === bookId &&
        entry.row.revision === expectedRevision &&
        entry.row.updatedAt === expectedUpdatedAt,
    );
    if (!match) return null;
    return {
      bookId: match.bookId,
      payload: getBrowserEffectiveSyncPayload(state, match.bookId, match.row),
      updatedAt: match.row.updatedAt,
      revision: match.row.revision,
    };
  }
  const targetEpoch = databaseResetGeneration;
  const db = await openConnectionForEpoch(targetEpoch);
  if (
    !db ||
    resetting ||
    getSyncEpoch(serverId) !== epoch ||
    databaseResetGeneration !== targetEpoch ||
    connection !== db
  ) {
    return null;
  }
  let result: DBSQLiteValues;
  try {
    result = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        books.library_id,books.series_id,books.volume_id,books.chapter_id,
        books.pages,books.pages_read,books.downloaded_pages,books.download_path,books.download_status,
        reading_state.percentage
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      LEFT JOIN reading_state ON reading_state.book_id=sync_queue.book_id
      WHERE sync_queue.book_id=? AND sync_queue.revision=? AND sync_queue.updated_at=?
        AND books.server_id=? AND books.remote_available=1 AND books.sync_progress=1`,
      [bookId, expectedRevision, expectedUpdatedAt, serverId],
    );
  } catch (error) {
    if (!(error instanceof Error) || !/no such column/i.test(error.message)) throw error;
    if (
      resetting ||
      getSyncEpoch(serverId) !== epoch ||
      databaseResetGeneration !== targetEpoch ||
      connection !== db
    ) {
      return null;
    }
    result = await executeNativeQuery(
      db,
      `SELECT sync_queue.book_id,sync_queue.payload_json,sync_queue.updated_at,sync_queue.revision,
        books.library_id,books.series_id,books.volume_id,books.chapter_id
      FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
      WHERE sync_queue.book_id=? AND sync_queue.revision=? AND sync_queue.updated_at=?
        AND books.server_id=? AND books.remote_available=1 AND books.sync_progress=1`,
      [bookId, expectedRevision, expectedUpdatedAt, serverId],
    );
  }
  if (
    resetting ||
    getSyncEpoch(serverId) !== epoch ||
    databaseResetGeneration !== targetEpoch ||
    connection !== db
  ) {
    return null;
  }
  const row = result.values?.[0];
  if (!row) return null;
  return {
    bookId: String(row.book_id),
    payload: getNativeEffectiveSyncPayload(row),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision),
  };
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
    return summarizeSyncRows(
      getBrowserSyncRows(state, serverId)
        .sort((a, b) => b.row.updatedAt.localeCompare(a.row.updatedAt))
        .map(({ row }) => ({
          updatedAt: row.updatedAt,
          lastError: row.lastError || null,
        })),
    );
  }
  const db = await openDatabase();
  const result = await executeNativeQuery(
    db,
    `SELECT sync_queue.updated_at,sync_queue.last_error
    FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
    WHERE books.server_id=? AND books.remote_available=1 AND books.sync_progress=1
    ORDER BY sync_queue.updated_at DESC`,
    [serverId],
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
          (book_id,cfi,kavita_xpath,percentage,chapter_label,local_updated_at,synced_local_updated_at,
          local_synced_at,server_page_num,server_xpath,server_updated_at,pending_sync,sync_revision)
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
      delete state.syncQueue[book.id];
      applyBrowserRemoteProgress(state, book.id, normalized);
    });
    if (adopted) await deleteUnconfirmedUpload(book.serverId, book.id);
    return adopted;
  }

  const adoptedNative = await withNativeWrite(false, async (db) => {
    const normalized = normalizeRemoteProgress(book, remote, expectedRevision);
    await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state SET cfi='',
          kavita_xpath=CASE WHEN EXISTS (SELECT 1 FROM books WHERE books.id=reading_state.book_id AND ${OUTDATED_LOCAL_DOWNLOAD_SQL}) THEN NULL ELSE ? END,
          percentage=?,chapter_label=NULL,local_updated_at=?,synced_local_updated_at=?,local_synced_at=?,server_page_num=?,
          server_xpath=?,
          server_updated_at=?,pending_sync=0
          WHERE book_id=? AND pending_sync=1 AND local_updated_at=? AND sync_revision=?
          AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND revision=? AND updated_at=?)`,
        values: [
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
  if (adoptedNative) await deleteUnconfirmedUpload(book.serverId, book.id);
  return adoptedNative;
}

export interface SyncConfirmationOptions {
  expectedPayload?: string;
  localSyncedAt?: string;
  serverId?: string;
  epoch?: SyncStorageEpoch;
  uploadedBaseline?: ConfirmedSyncBaseline;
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
  payloadOrOptions?: string | SyncConfirmationOptions,
  localSyncedAtOrBaseline?: string | ConfirmedSyncBaseline,
): Promise<boolean> {
  const localSyncedAtArg =
    typeof localSyncedAtOrBaseline === 'string' ? localSyncedAtOrBaseline : undefined;
  const baselineArg =
    typeof localSyncedAtOrBaseline === 'object' && localSyncedAtOrBaseline !== null
      ? localSyncedAtOrBaseline
      : undefined;
  const options: SyncConfirmationOptions =
    typeof payloadOrOptions === 'string'
      ? {
          expectedPayload: payloadOrOptions,
          ...(localSyncedAtArg !== undefined ? { localSyncedAt: localSyncedAtArg } : {}),
          ...(baselineArg !== undefined ? { uploadedBaseline: baselineArg } : {}),
        }
      : {
          ...payloadOrOptions,
          ...(localSyncedAtArg !== undefined ? { localSyncedAt: localSyncedAtArg } : {}),
          ...(baselineArg !== undefined ? { uploadedBaseline: baselineArg } : {}),
        };
  const isEpochCurrent = (): boolean =>
    options.serverId === undefined ||
    options.epoch === undefined ||
    isSyncStorageEpochCurrent(options.serverId, options.epoch);
  if (!isEpochCurrent()) {
    return false;
  }
  const fallbackNow = new Date().toISOString();
  const normalizedServerUpdatedAt = normalizeKavitaUtcTimestamp(serverUpdatedAt) ?? fallbackNow;
  const normalizedLocalSyncedAt =
    options.localSyncedAt !== undefined
      ? (normalizeKavitaUtcTimestamp(options.localSyncedAt) ?? fallbackNow)
      : normalizedServerUpdatedAt;
  const { expectedPayload, uploadedBaseline } = options;
  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      if (!isEpochCurrent()) return false;
      const queued = state.syncQueue[bookId];
      if (
        queued?.revision !== expectedRevision ||
        queued.updatedAt !== expectedUpdatedAt ||
        (expectedPayload !== undefined &&
          getBrowserEffectiveSyncPayload(state, bookId, queued) !== expectedPayload)
      ) {
        return false;
      }
      const baseline =
        uploadedBaseline ?? parseSyncPayloadBaseline(expectedPayload ?? queued.payloadJson);
      delete state.syncQueue[bookId];
      if (state.readingState[bookId]) {
        const current = state.readingState[bookId];
        const hasBaselineUpdate = baseline.pageNum !== null || baseline.bookScrollId !== null;
        state.readingState[bookId] = {
          ...current,
          pendingSync: false,
          syncedLocalUpdatedAt: expectedUpdatedAt,
          localSyncedAt: normalizedLocalSyncedAt,
          serverPageNum: hasBaselineUpdate ? baseline.pageNum : (current.serverPageNum ?? null),
          serverXpath: hasBaselineUpdate ? baseline.bookScrollId : (current.serverXpath ?? null),
          serverUpdatedAt: normalizedServerUpdatedAt,
          syncRevision: expectedRevision,
        };
      }
    });
  }
  if (expectedPayload === undefined) {
    return withNativeWrite(false, async (db) => {
      if (!isEpochCurrent()) return false;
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
          statement: `UPDATE reading_state SET pending_sync=0,synced_local_updated_at=?,
            local_synced_at=?,
            server_page_num=CASE WHEN ? THEN ? ELSE server_page_num END,
            server_xpath=CASE WHEN ? THEN ? ELSE server_xpath END,
            server_updated_at=? WHERE book_id=? AND local_updated_at=?
            AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=?)`,
          values: [
            expectedUpdatedAt,
            normalizedLocalSyncedAt,
            hasBaselineUpdate ? 1 : 0,
            baseline.pageNum,
            hasBaselineUpdate ? 1 : 0,
            baseline.bookScrollId,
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
      return true;
    });
  }
  return withNativeWrite(false, async (db) => {
    if (!isEpochCurrent()) return false;
    const row = (
      await db.query(
        `SELECT books.*,
          reading_state.percentage AS reading_percentage,
          sync_queue.payload_json AS sync_payload_json,
          sync_queue.updated_at AS sync_updated_at,
          sync_queue.revision AS sync_revision
        FROM sync_queue LEFT JOIN books ON books.id=sync_queue.book_id
        LEFT JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        WHERE sync_queue.book_id=? LIMIT 1`,
        [bookId],
      )
    ).values?.[0];
    if (
      !isEpochCurrent() ||
      !row ||
      Number(row.sync_revision) !== expectedRevision ||
      String(row.sync_updated_at) !== expectedUpdatedAt ||
      getNativeEffectiveSyncPayload(row) !== expectedPayload
    ) {
      return false;
    }
    const rawPayload = String(row.sync_payload_json);
    const baseline = uploadedBaseline ?? parseSyncPayloadBaseline(expectedPayload);
    const hasBaselineUpdate = baseline.pageNum !== null || baseline.bookScrollId !== null;
    await runNativeStatementSet(db, [
      {
        statement: `UPDATE reading_state SET pending_sync=0,synced_local_updated_at=?,
          local_synced_at=?,
          server_page_num=CASE WHEN ? THEN ? ELSE server_page_num END,
          server_xpath=CASE WHEN ? THEN ? ELSE server_xpath END,
          server_updated_at=? WHERE book_id=? AND local_updated_at=?
          AND EXISTS (SELECT 1 FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=? AND payload_json=?)`,
        values: [
          expectedUpdatedAt,
          normalizedLocalSyncedAt,
          hasBaselineUpdate ? 1 : 0,
          baseline.pageNum,
          hasBaselineUpdate ? 1 : 0,
          baseline.bookScrollId,
          normalizedServerUpdatedAt,
          bookId,
          expectedUpdatedAt,
          bookId,
          expectedUpdatedAt,
          expectedRevision,
          rawPayload,
        ],
      },
      {
        statement:
          'DELETE FROM sync_queue WHERE book_id=? AND updated_at=? AND revision=? AND payload_json=?',
        values: [bookId, expectedUpdatedAt, expectedRevision, rawPayload],
      },
    ]);
    return true;
  });
}

export interface SyncFailureOptions {
  expectedPayload?: string;
  serverId?: string;
  epoch?: SyncStorageEpoch;
}

export async function markSyncFailure(
  bookId: string,
  error: string,
  expectedRevision: number,
  expectedUpdatedAt: string,
  payloadOrOptions?: string | SyncFailureOptions,
): Promise<boolean> {
  const options: SyncFailureOptions =
    typeof payloadOrOptions === 'string'
      ? { expectedPayload: payloadOrOptions }
      : { ...payloadOrOptions };
  const isEpochCurrent = (): boolean =>
    options.serverId === undefined ||
    options.epoch === undefined ||
    isSyncStorageEpochCurrent(options.serverId, options.epoch);
  if (!isEpochCurrent()) {
    return false;
  }
  const { expectedPayload } = options;
  if (!Capacitor.isNativePlatform()) {
    return updateBrowserState((state) => {
      if (!isEpochCurrent()) return false;
      const row = state.syncQueue[bookId];
      if (
        row?.revision !== expectedRevision ||
        row.updatedAt !== expectedUpdatedAt ||
        (expectedPayload !== undefined &&
          getBrowserEffectiveSyncPayload(state, bookId, row) !== expectedPayload)
      ) {
        return false;
      }
      row.attemptCount += 1;
      row.lastAttemptAt = new Date().toISOString();
      row.lastError = error.slice(0, 240);
    });
  }
  if (expectedPayload === undefined) {
    return withNativeWrite(false, async (db) => {
      if (!isEpochCurrent()) return false;
      await db.run(
        `UPDATE sync_queue SET attempt_count=attempt_count+1,last_attempt_at=?,last_error=?
        WHERE book_id=? AND updated_at=? AND revision=?`,
        [
          new Date().toISOString(),
          error.slice(0, 240),
          bookId,
          expectedUpdatedAt,
          expectedRevision,
        ],
      );
      return true;
    });
  }
  return withNativeWrite(false, async (db) => {
    if (!isEpochCurrent()) return false;
    const row = (
      await db.query(
        `SELECT books.*,
          reading_state.percentage AS reading_percentage,
          sync_queue.payload_json AS sync_payload_json,
          sync_queue.updated_at AS sync_updated_at,
          sync_queue.revision AS sync_revision
        FROM sync_queue LEFT JOIN books ON books.id=sync_queue.book_id
        LEFT JOIN reading_state ON reading_state.book_id=sync_queue.book_id
        WHERE sync_queue.book_id=? LIMIT 1`,
        [bookId],
      )
    ).values?.[0];
    if (
      !isEpochCurrent() ||
      !row ||
      Number(row.sync_revision) !== expectedRevision ||
      String(row.sync_updated_at) !== expectedUpdatedAt ||
      getNativeEffectiveSyncPayload(row) !== expectedPayload
    ) {
      return false;
    }
    const rawPayload = String(row.sync_payload_json);
    await db.run(
      `UPDATE sync_queue SET attempt_count=attempt_count+1,last_attempt_at=?,last_error=?
      WHERE book_id=? AND updated_at=? AND revision=? AND payload_json=?`,
      [
        new Date().toISOString(),
        error.slice(0, 240),
        bookId,
        expectedUpdatedAt,
        expectedRevision,
        rawPayload,
      ],
    );
    return true;
  });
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
            'readerHistory:' || ?
          ) AND EXISTS (
            SELECT 1 FROM books WHERE id=? AND remote_available=0 AND NOT ${effectiveRetainedCondition}
          )`,
          values: [effectiveId, effectiveId, effectiveId, effectiveId],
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
