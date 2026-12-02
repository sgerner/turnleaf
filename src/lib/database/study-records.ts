import type { KavitaAnnotation, KavitaPersonalTocItem } from '../kavita/types';
import {
  isStoredAnnotation,
  type StoredAnnotation,
  type StudySyncState,
} from '../reader/annotations';
import {
  isStoredReaderLocation,
  MAX_HISTORY,
  type StoredReaderLocation,
} from '../reader/bookmarks';

export interface AmbiguousAnnotationCreateAttempt {
  xpath: string;
  endingXPath: string;
  excerpt: string;
  pageNumber: number;
  note: string;
  slotIndex: number;
  containsSpoiler: boolean;
  preExistingRemoteIds: number[];
  startedAt: string;
}

export const ANNOTATION_CREATE_ATTEMPT_PREFIX = 'annotationCreateAttempt:';

export function annotationCreateAttemptPreferenceKey(bookId: string, annotationId: string): string {
  return `${ANNOTATION_CREATE_ATTEMPT_PREFIX}${bookId}\t${annotationId}`;
}

export function annotationCreateAttemptBookPrefix(bookId: string): string {
  return `${ANNOTATION_CREATE_ATTEMPT_PREFIX}${bookId}\t`;
}

export function isServerAnnotationCreateAttemptKey(
  key: string,
  serverId: string,
  removedBookIds?: ReadonlySet<string>,
): boolean {
  if (!key.startsWith(ANNOTATION_CREATE_ATTEMPT_PREFIX)) return false;
  const rest = key.slice(ANNOTATION_CREATE_ATTEMPT_PREFIX.length);
  const sep = rest.indexOf('\t');
  if (sep <= 0) return false;
  const bookId = rest.slice(0, sep);
  return bookId.startsWith(`${serverId}:`) || Boolean(removedBookIds?.has(bookId));
}

export function parseAmbiguousAnnotationCreateAttempt(
  raw: unknown,
): AmbiguousAnnotationCreateAttempt | null {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object') return null;
  const obj = candidate as Record<string, unknown>;
  if (
    typeof obj.xpath !== 'string' ||
    typeof obj.endingXPath !== 'string' ||
    typeof obj.excerpt !== 'string' ||
    typeof obj.pageNumber !== 'number' ||
    !Number.isInteger(obj.pageNumber) ||
    typeof obj.note !== 'string' ||
    typeof obj.slotIndex !== 'number' ||
    !Number.isInteger(obj.slotIndex) ||
    typeof obj.containsSpoiler !== 'boolean' ||
    !Array.isArray(obj.preExistingRemoteIds) ||
    !obj.preExistingRemoteIds.every((id) => typeof id === 'number' && Number.isInteger(id)) ||
    typeof obj.startedAt !== 'string'
  ) {
    return null;
  }
  return {
    xpath: obj.xpath,
    endingXPath: obj.endingXPath,
    excerpt: obj.excerpt,
    pageNumber: obj.pageNumber,
    note: obj.note,
    slotIndex: obj.slotIndex,
    containsSpoiler: obj.containsSpoiler,
    preExistingRemoteIds: [...obj.preExistingRemoteIds],
    startedAt: obj.startedAt,
  };
}

export interface StoredAnnotationRecord {
  id: string;
  bookId: string;
  remoteId: number | null;
  cfi: string;
  xpath: string;
  endingXPath: string | null;
  pageNumber: number;
  slotIndex: number;
  containsSpoiler: boolean;
  context: string | null;
  chapterTitle: string | null;
  href?: string | null | undefined;
  percentage?: number | null | undefined;
  excerpt: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  remoteUpdatedAt: string | null;
  syncState: StudySyncState;
  syncRevision: number;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  ambiguousCreate?: AmbiguousAnnotationCreateAttempt | null | undefined;
}

export interface StoredBookmarkRecord {
  id: string;
  bookId: string;
  remoteId: number | null;
  cfi: string;
  xpath: string | null;
  href: string;
  percentage: number;
  pageNumber: number;
  label: string;
  excerpt: string;
  remoteTitle: string | null;
  remotePageNumber: number | null;
  savedAt: string;
  updatedAt: string;
  syncState: StudySyncState;
  syncRevision: number;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export function cfiFallbackLocator(cfi: string): { pageNumber: number; xpath: string } {
  const match = cfi.trim().match(/^epubcfi\(\/\d+\/(\d+)(?:\[[^\]]*\])?!/i);
  const spineStep = match?.[1] ? Number(match[1]) : NaN;
  const pageNumber =
    Number.isInteger(spineStep) && spineStep >= 2 ? Math.max(0, Math.floor(spineStep / 2) - 1) : 0;
  return {
    pageNumber,
    xpath: `//body/DocFragment[${pageNumber + 1}]/body`,
  };
}

export function isLegacyStudyPreferenceKey(key: string): boolean {
  return (
    key.startsWith('readerAnnotations:') ||
    key.startsWith('readerBookmarks:') ||
    key.startsWith('readerHistory:')
  );
}

function parseStrictLegacyArray<T>(
  raw: unknown,
  isItem: (value: unknown) => value is T,
): T[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isItem)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function migrateLegacyPreferenceEntries(
  entries: Iterable<[string, unknown]>,
  activeBookIds: ReadonlySet<string>,
  localOnlyBookIds?: ReadonlySet<string>,
): {
  annotations: StoredAnnotationRecord[];
  bookmarks: StoredBookmarkRecord[];
  history: Array<{ bookId: string; entry: StoredReaderLocation }>;
  keysToRemove: string[];
} {
  const annotations: StoredAnnotationRecord[] = [];
  const bookmarks: StoredBookmarkRecord[] = [];
  const history: Array<{ bookId: string; entry: StoredReaderLocation }> = [];
  const keysToRemove: string[] = [];
  if (activeBookIds.size === 0) {
    return { annotations, bookmarks, history, keysToRemove };
  }
  const seenAnnotationIds = new Set<string>();
  const seenBookmarkIds = new Set<string>();
  const seenHistoryKeys = new Set<string>();

  const normalizeSyncState = (value: unknown): StudySyncState =>
    value === 'synced' ||
    value === 'pending_create' ||
    value === 'pending_update' ||
    value === 'pending_delete'
      ? value
      : 'pending_create';

  for (const [key, raw] of entries) {
    if (!isLegacyStudyPreferenceKey(key)) continue;
    const separator = key.indexOf(':');
    if (separator < 0) continue;
    const prefix = key.slice(0, separator);
    const bookId = key.slice(separator + 1);
    if (!bookId || !activeBookIds.has(bookId)) continue;
    const isLocalOnly = localOnlyBookIds?.has(bookId) === true;

    if (prefix === 'readerAnnotations') {
      const items = parseStrictLegacyArray(raw, isStoredAnnotation);
      if (items === null) continue;
      for (const item of items) {
        if (isLocalOnly && item.syncState === 'pending_delete') continue;
        const id = `${bookId}:${item.id}`;
        if (seenAnnotationIds.has(id)) continue;
        seenAnnotationIds.add(id);
        const fallback = cfiFallbackLocator(item.cfi);
        const xpath =
          typeof item.xpath === 'string' && item.xpath.trim() ? item.xpath.trim() : fallback.xpath;
        const endingXPath =
          typeof item.endingXPath === 'string' && item.endingXPath.trim()
            ? item.endingXPath.trim()
            : xpath;
        const pageNumber =
          typeof item.pageNumber === 'number' &&
          Number.isFinite(item.pageNumber) &&
          item.pageNumber >= 0
            ? Math.floor(item.pageNumber)
            : fallback.pageNumber;
        const slotIndex =
          typeof item.slotIndex === 'number' && Number.isFinite(item.slotIndex)
            ? Math.max(0, Math.floor(item.slotIndex))
            : 0;
        const chapterTitle =
          typeof item.chapterTitle === 'string' && item.chapterTitle.trim()
            ? item.chapterTitle.trim()
            : typeof item.chapter === 'string' && item.chapter.trim()
              ? item.chapter.trim()
              : null;
        const href = typeof item.href === 'string' && item.href.trim() ? item.href.trim() : null;
        const percentage =
          typeof item.percentage === 'number' && Number.isFinite(item.percentage)
            ? Math.max(0, Math.min(1, item.percentage))
            : null;
        annotations.push({
          id,
          bookId,
          remoteId:
            typeof item.remoteId === 'number' && Number.isFinite(item.remoteId)
              ? Math.trunc(item.remoteId)
              : null,
          cfi: item.cfi,
          xpath,
          endingXPath,
          pageNumber,
          slotIndex,
          containsSpoiler: Boolean(item.containsSpoiler),
          context: typeof item.context === 'string' ? item.context : item.excerpt,
          chapterTitle,
          href,
          percentage,
          excerpt: item.excerpt,
          note: item.note,
          createdAt: item.createdAt,
          updatedAt:
            typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : item.createdAt,
          remoteUpdatedAt: null,
          syncState: isLocalOnly ? 'synced' : normalizeSyncState(item.syncState),
          syncRevision: 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        });
      }
      keysToRemove.push(key);
    } else if (prefix === 'readerBookmarks') {
      const items = parseStrictLegacyArray(raw, isStoredReaderLocation);
      if (items === null) continue;
      const bookBookmarks: StoredBookmarkRecord[] = [];
      for (const item of items) {
        if (isLocalOnly && item.syncState === 'pending_delete') continue;
        const id = `${bookId}:${item.id}`;
        if (seenBookmarkIds.has(id)) continue;
        seenBookmarkIds.add(id);
        const fallback = cfiFallbackLocator(item.cfi);
        const pageNumber =
          typeof item.pageNumber === 'number' &&
          Number.isFinite(item.pageNumber) &&
          item.pageNumber >= 0
            ? Math.floor(item.pageNumber)
            : fallback.pageNumber;
        const label = disambiguateBookmarkLabel(bookBookmarks, pageNumber, item.label);
        const record: StoredBookmarkRecord = {
          id,
          bookId,
          remoteId:
            typeof item.remoteId === 'number' && Number.isFinite(item.remoteId)
              ? Math.trunc(item.remoteId)
              : null,
          cfi: item.cfi,
          xpath:
            typeof item.xpath === 'string' && item.xpath.trim()
              ? item.xpath.trim()
              : fallback.xpath,
          href: item.href,
          percentage: item.percentage,
          pageNumber,
          label,
          excerpt: typeof item.excerpt === 'string' ? item.excerpt : '',
          remoteTitle: typeof item.remoteTitle === 'string' ? item.remoteTitle : null,
          remotePageNumber:
            typeof item.remotePageNumber === 'number' && Number.isFinite(item.remotePageNumber)
              ? Math.floor(item.remotePageNumber)
              : null,
          savedAt: item.savedAt,
          updatedAt:
            typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : item.savedAt,
          syncState: isLocalOnly ? 'synced' : normalizeSyncState(item.syncState),
          syncRevision: 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        };
        bookBookmarks.push(record);
        bookmarks.push(record);
      }
      keysToRemove.push(key);
    } else if (prefix === 'readerHistory') {
      const items = parseStrictLegacyArray(raw, isStoredReaderLocation);
      if (items === null) continue;
      for (const entry of items.slice(0, MAX_HISTORY)) {
        const historyKey = `${bookId}\0${entry.id}`;
        if (seenHistoryKeys.has(historyKey)) continue;
        seenHistoryKeys.add(historyKey);
        history.push({
          bookId,
          entry: {
            id: entry.id,
            cfi: entry.cfi,
            href: entry.href,
            percentage: entry.percentage,
            label: entry.label,
            savedAt: entry.savedAt,
          },
        });
      }
      keysToRemove.push(key);
    }
  }

  return { annotations, bookmarks, history, keysToRemove };
}

export function disambiguateBookmarkLabel(
  existing: readonly StoredBookmarkRecord[],
  pageNumber: number,
  desiredLabel: string,
  excludeId?: string,
): string {
  const base = desiredLabel.trim().slice(0, 180) || 'Bookmark';
  const taken = new Set(
    existing
      .filter(
        (item) =>
          item.id !== excludeId &&
          item.syncState !== 'pending_delete' &&
          item.pageNumber === pageNumber,
      )
      .map((item) => item.label.trim().toLowerCase()),
  );
  if (!taken.has(base.toLowerCase())) return base;
  let suffix = 2;
  while (taken.has(`${base} (${suffix})`.toLowerCase())) {
    suffix += 1;
  }
  return `${base} (${suffix})`;
}

export function mapAnnotationRow(row: Record<string, unknown>): StoredAnnotationRecord {
  const syncState = String(row.sync_state ?? 'synced');
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    remoteId: row.remote_id == null ? null : Number(row.remote_id),
    cfi: String(row.cfi ?? ''),
    xpath: String(row.xpath ?? ''),
    endingXPath: row.ending_xpath == null ? null : String(row.ending_xpath),
    pageNumber: Number(row.page_number ?? 0),
    slotIndex: Number(row.slot_index ?? 0),
    containsSpoiler: Number(row.contains_spoiler ?? 0) !== 0,
    context: row.context == null ? null : String(row.context),
    chapterTitle: row.chapter_title == null ? null : String(row.chapter_title),
    href: row.href == null ? null : String(row.href),
    percentage:
      row.percentage == null || !Number.isFinite(Number(row.percentage))
        ? null
        : Math.max(0, Math.min(1, Number(row.percentage))),
    excerpt: String(row.excerpt ?? ''),
    note: String(row.note ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    remoteUpdatedAt: row.remote_updated_at == null ? null : String(row.remote_updated_at),
    syncState:
      syncState === 'pending_create' ||
      syncState === 'pending_update' ||
      syncState === 'pending_delete'
        ? syncState
        : 'synced',
    syncRevision: Number(row.sync_revision ?? 0),
    attemptCount: Number(row.attempt_count ?? 0),
    lastAttemptAt: row.last_attempt_at == null ? null : String(row.last_attempt_at),
    lastError: row.last_error == null ? null : String(row.last_error),
    ambiguousCreate: parseAmbiguousAnnotationCreateAttempt(row.ambiguous_create_json),
  };
}

export function mapBookmarkRow(row: Record<string, unknown>): StoredBookmarkRecord {
  const syncState = String(row.sync_state ?? 'synced');
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    remoteId: row.remote_id == null ? null : Number(row.remote_id),
    cfi: String(row.cfi ?? ''),
    xpath: row.xpath == null ? null : String(row.xpath),
    href: String(row.href ?? ''),
    percentage: Number(row.percentage ?? 0),
    pageNumber: Number(row.page_number ?? 0),
    label: String(row.label ?? 'Bookmark'),
    excerpt: String(row.excerpt ?? ''),
    remoteTitle: row.remote_title == null ? null : String(row.remote_title),
    remotePageNumber: row.remote_page_number == null ? null : Number(row.remote_page_number),
    savedAt: String(row.saved_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    syncState:
      syncState === 'pending_create' ||
      syncState === 'pending_update' ||
      syncState === 'pending_delete'
        ? syncState
        : 'synced',
    syncRevision: Number(row.sync_revision ?? 0),
    attemptCount: Number(row.attempt_count ?? 0),
    lastAttemptAt: row.last_attempt_at == null ? null : String(row.last_attempt_at),
    lastError: row.last_error == null ? null : String(row.last_error),
  };
}

export function toStoredAnnotation(record: StoredAnnotationRecord): StoredAnnotation {
  return {
    id: record.id,
    cfi: record.cfi,
    excerpt: record.excerpt,
    note: record.note,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    remoteId: record.remoteId,
    xpath: record.xpath,
    endingXPath: record.endingXPath,
    pageNumber: record.pageNumber,
    context: record.context,
    chapterTitle: record.chapterTitle,
    ...(record.chapterTitle ? { chapter: record.chapterTitle } : {}),
    ...(record.href ? { href: record.href } : {}),
    ...(typeof record.percentage === 'number' && Number.isFinite(record.percentage)
      ? { percentage: record.percentage }
      : {}),
    slotIndex: record.slotIndex,
    containsSpoiler: record.containsSpoiler,
    syncState: record.syncState,
  };
}

export function toStoredBookmark(record: StoredBookmarkRecord): StoredReaderLocation {
  return {
    id: record.id,
    cfi: record.cfi,
    href: record.href,
    percentage: record.percentage,
    label: record.label,
    savedAt: record.savedAt,
    updatedAt: record.updatedAt,
    remoteId: record.remoteId,
    xpath: record.xpath,
    pageNumber: record.pageNumber,
    excerpt: record.excerpt,
    remoteTitle: record.remoteTitle,
    remotePageNumber: record.remotePageNumber,
    syncState: record.syncState,
  };
}

export function matchAmbiguousRemoteAnnotation(
  attempt: AmbiguousAnnotationCreateAttempt | null | undefined,
  remote: readonly KavitaAnnotation[],
  claimedRemoteIds: ReadonlySet<number>,
): KavitaAnnotation | undefined {
  if (!attempt) return undefined;
  const preExisting = new Set(attempt.preExistingRemoteIds);
  const expectedEndingXPath = attempt.endingXPath || attempt.xpath;
  const expectedText = attempt.excerpt.trim();
  const expectedNote = attempt.note.trim();
  const matches = remote.filter(
    (candidate) =>
      !claimedRemoteIds.has(candidate.id) &&
      !preExisting.has(candidate.id) &&
      candidate.xPath === attempt.xpath &&
      (candidate.endingXPath || candidate.xPath) === expectedEndingXPath &&
      candidate.selectedText.trim() === expectedText &&
      candidate.pageNumber === attempt.pageNumber &&
      candidate.commentPlainText.trim() === expectedNote &&
      candidate.selectedSlotIndex === attempt.slotIndex &&
      candidate.containsSpoiler === attempt.containsSpoiler,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function reconcileAnnotationRecords(
  bookId: string,
  local: readonly StoredAnnotationRecord[],
  remote: readonly KavitaAnnotation[],
  now = new Date().toISOString(),
): StoredAnnotationRecord[] {
  const remoteById = new Map(remote.map((item) => [item.id, item]));
  const preBoundRemoteIds = new Set<number>(
    local.flatMap((record) =>
      record.remoteId !== null && remoteById.has(record.remoteId) ? [record.remoteId] : [],
    ),
  );
  const matchedRemoteIds = new Set<number>();
  const unavailableRemoteIds = new Set<number>(preBoundRemoteIds);
  const next: StoredAnnotationRecord[] = [];

  for (const record of local) {
    if (record.syncState === 'pending_delete') {
      if (record.remoteId !== null && remoteById.has(record.remoteId)) {
        matchedRemoteIds.add(record.remoteId);
        unavailableRemoteIds.add(record.remoteId);
        next.push({
          ...record,
          ambiguousCreate: null,
        });
      } else if (record.remoteId === null && record.ambiguousCreate) {
        const match = matchAmbiguousRemoteAnnotation(
          record.ambiguousCreate,
          remote,
          unavailableRemoteIds,
        );
        if (match) {
          matchedRemoteIds.add(match.id);
          unavailableRemoteIds.add(match.id);
          next.push({
            ...record,
            remoteId: match.id,
            remoteUpdatedAt: match.lastModifiedUtc || null,
            ambiguousCreate: null,
          });
        }
      }
      continue;
    }

    if (record.syncState === 'pending_update') {
      if (record.remoteId !== null && remoteById.has(record.remoteId)) {
        matchedRemoteIds.add(record.remoteId);
        unavailableRemoteIds.add(record.remoteId);
        next.push({
          ...record,
          ambiguousCreate: null,
        });
      } else {
        next.push({
          ...record,
          remoteId: null,
          syncState: 'pending_create',
          ambiguousCreate: null,
        });
      }
      continue;
    }

    if (record.syncState === 'pending_create') {
      const match = matchAmbiguousRemoteAnnotation(
        record.ambiguousCreate,
        remote,
        unavailableRemoteIds,
      );
      if (match) {
        matchedRemoteIds.add(match.id);
        unavailableRemoteIds.add(match.id);
        const remoteMatchesPayload =
          record.note.trim() === match.commentPlainText.trim() &&
          record.slotIndex === match.selectedSlotIndex &&
          record.containsSpoiler === match.containsSpoiler;
        next.push({
          ...record,
          remoteId: match.id,
          remoteUpdatedAt: match.lastModifiedUtc || null,
          syncState: remoteMatchesPayload ? 'synced' : 'pending_update',
          attemptCount: remoteMatchesPayload ? 0 : record.attemptCount,
          lastAttemptAt: remoteMatchesPayload ? null : record.lastAttemptAt,
          lastError: remoteMatchesPayload ? null : record.lastError,
          ambiguousCreate: null,
        });
      } else {
        next.push(record);
      }
      continue;
    }

    if (record.remoteId !== null) {
      const remoteItem = remoteById.get(record.remoteId);
      if (!remoteItem) continue;
      matchedRemoteIds.add(remoteItem.id);
      unavailableRemoteIds.add(remoteItem.id);
      const sameAnchor =
        record.xpath === remoteItem.xPath &&
        (record.endingXPath ?? record.xpath) === (remoteItem.endingXPath ?? remoteItem.xPath) &&
        record.excerpt.trim() === remoteItem.selectedText.trim();
      next.push({
        ...record,
        cfi: sameAnchor ? record.cfi : '',
        xpath: remoteItem.xPath,
        endingXPath: remoteItem.endingXPath ?? remoteItem.xPath,
        pageNumber: remoteItem.pageNumber,
        slotIndex: remoteItem.selectedSlotIndex,
        containsSpoiler: remoteItem.containsSpoiler,
        context: remoteItem.context,
        chapterTitle: remoteItem.chapterTitle ?? (sameAnchor ? record.chapterTitle : null),
        href: sameAnchor ? (record.href ?? null) : null,
        percentage: sameAnchor ? (record.percentage ?? null) : null,
        excerpt: remoteItem.selectedText.trim().slice(0, 500) || record.excerpt,
        note: remoteItem.commentPlainText.slice(0, 2000),
        updatedAt: remoteItem.lastModifiedUtc || remoteItem.createdUtc || record.updatedAt,
        remoteUpdatedAt: remoteItem.lastModifiedUtc || null,
        syncState: 'synced',
        lastError: null,
      });
    } else {
      next.push(record);
    }
  }

  for (const remoteItem of remote) {
    if (matchedRemoteIds.has(remoteItem.id)) continue;
    const excerpt = remoteItem.selectedText.trim().slice(0, 500);
    if (!excerpt) continue;
    next.push({
      id: `kavita-ann:${bookId}:${remoteItem.id}`,
      bookId,
      remoteId: remoteItem.id,
      cfi: '',
      xpath: remoteItem.xPath,
      endingXPath: remoteItem.endingXPath ?? remoteItem.xPath,
      pageNumber: remoteItem.pageNumber,
      slotIndex: remoteItem.selectedSlotIndex,
      containsSpoiler: remoteItem.containsSpoiler,
      context: remoteItem.context,
      chapterTitle: remoteItem.chapterTitle,
      excerpt,
      note: remoteItem.commentPlainText.slice(0, 2000),
      createdAt: remoteItem.createdUtc || now,
      updatedAt: remoteItem.lastModifiedUtc || remoteItem.createdUtc || now,
      remoteUpdatedAt: remoteItem.lastModifiedUtc || null,
      syncState: 'synced',
      syncRevision: 0,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
    });
  }

  return next.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function reconcileBookmarkRecords(
  bookId: string,
  local: readonly StoredBookmarkRecord[],
  remote: readonly KavitaPersonalTocItem[],
  now = new Date().toISOString(),
): StoredBookmarkRecord[] {
  const matchedRemoteIds = new Set<number>();
  const next: StoredBookmarkRecord[] = [];

  const findMatch = (record: StoredBookmarkRecord): KavitaPersonalTocItem | undefined =>
    remote.find((candidate) => {
      if (matchedRemoteIds.has(candidate.id)) return false;
      if (record.remoteId !== null && candidate.id === record.remoteId) return true;
      if (
        record.remoteTitle !== null &&
        candidate.pageNumber === (record.remotePageNumber ?? record.pageNumber) &&
        candidate.title.trim() === record.remoteTitle.trim()
      ) {
        return true;
      }
      if (
        record.syncState === 'pending_create' &&
        candidate.pageNumber === record.pageNumber &&
        candidate.title.trim() === record.label.trim()
      ) {
        return true;
      }
      return false;
    });

  for (const record of local) {
    const match = findMatch(record);
    if (record.syncState === 'pending_delete') {
      if (match) {
        matchedRemoteIds.add(match.id);
        next.push({
          ...record,
          remoteId: match.id,
          remoteTitle: match.title,
          remotePageNumber: match.pageNumber,
        });
      }
      continue;
    }

    if (record.syncState === 'pending_update') {
      if (match) {
        matchedRemoteIds.add(match.id);
        next.push({
          ...record,
          remoteId: match.id,
          remoteTitle: match.title,
          remotePageNumber: match.pageNumber,
        });
      } else {
        next.push({
          ...record,
          remoteId: null,
          remoteTitle: null,
          remotePageNumber: null,
          syncState: 'pending_create',
        });
      }
      continue;
    }

    if (record.syncState === 'pending_create') {
      if (match) {
        matchedRemoteIds.add(match.id);
        next.push({
          ...record,
          remoteId: match.id,
          xpath: record.xpath ?? match.bookScrollId,
          remoteTitle: match.title,
          remotePageNumber: match.pageNumber,
          syncState: 'synced',
          lastError: null,
        });
      } else {
        next.push(record);
      }
      continue;
    }

    if (!match) {
      if (record.remoteTitle === null && record.remoteId === null) {
        next.push(record);
      }
      continue;
    }

    matchedRemoteIds.add(match.id);
    const sameAnchor =
      (record.xpath ?? null) === (match.bookScrollId ?? null) &&
      record.pageNumber === match.pageNumber;
    next.push({
      ...record,
      remoteId: match.id,
      cfi: sameAnchor ? record.cfi : '',
      xpath: match.bookScrollId ?? record.xpath,
      pageNumber: match.pageNumber,
      label: match.title,
      excerpt: match.selectedText ?? record.excerpt,
      remoteTitle: match.title,
      remotePageNumber: match.pageNumber,
      syncState: 'synced',
      lastError: null,
    });
  }

  for (const remoteItem of remote) {
    if (matchedRemoteIds.has(remoteItem.id)) continue;
    next.push({
      id: `kavita-ptoc:${bookId}:${remoteItem.id}`,
      bookId,
      remoteId: remoteItem.id,
      cfi: '',
      xpath: remoteItem.bookScrollId,
      href: '',
      percentage: 0,
      pageNumber: remoteItem.pageNumber,
      label: remoteItem.title,
      excerpt: remoteItem.selectedText ?? '',
      remoteTitle: remoteItem.title,
      remotePageNumber: remoteItem.pageNumber,
      savedAt: now,
      updatedAt: now,
      syncState: 'synced',
      syncRevision: 0,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
    });
  }

  return next.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.id.localeCompare(b.id));
}
