import type { StoredAnnotation } from '../reader/annotations';
import type { StoredReaderLocation } from '../reader/bookmarks';

export interface LegacyAnnotationRecord {
  id: string;
  bookId: string;
  cfi: string;
  excerpt: string;
  note: string;
  createdAt: string;
  xpath: string;
  endingXPath: string;
  pageNumber: number;
  slotIndex: number;
  containsSpoiler: boolean;
  context: string;
  chapterTitle: string | null;
  remoteId: number | null;
  href: string | null;
  percentage: number | null;
  updatedAt: string;
  remoteUpdatedAt: string | null;
  syncState: 'synced' | 'pending_create' | 'pending_update' | 'pending_delete';
  syncRevision: number;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export interface LegacyBookmarkRecord extends StoredReaderLocation {
  bookId: string;
  remoteId: number | null;
  xpath: string;
  pageNumber: number;
  excerpt: string;
  remoteTitle: string | null;
  remotePageNumber: number | null;
  updatedAt: string;
  syncState: 'synced' | 'pending_create' | 'pending_update' | 'pending_delete';
  syncRevision: number;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export interface LegacyHistoryRecord {
  bookId: string;
  entry: StoredReaderLocation;
}

export interface LegacyStudyMigration {
  annotations: LegacyAnnotationRecord[];
  bookmarks: LegacyBookmarkRecord[];
  history: LegacyHistoryRecord[];
}

const MAX_HISTORY = 12;

function isLegacyAnnotation(value: unknown): value is StoredAnnotation {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<StoredAnnotation>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.cfi !== 'string' ||
    typeof candidate.excerpt !== 'string' ||
    typeof candidate.note !== 'string' ||
    typeof candidate.createdAt !== 'string'
  ) {
    return false;
  }
  const metadata = candidate as StoredAnnotation & Record<string, unknown>;
  return (
    (metadata.updatedAt === undefined || typeof metadata.updatedAt === 'string') &&
    (metadata.href === undefined || typeof metadata.href === 'string') &&
    (metadata.chapter === undefined || typeof metadata.chapter === 'string') &&
    (metadata.percentage === undefined ||
      (typeof metadata.percentage === 'number' && Number.isFinite(metadata.percentage)))
  );
}

function isLegacyLocation(value: unknown): value is StoredReaderLocation {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<StoredReaderLocation> & Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.cfi === 'string' &&
    typeof candidate.href === 'string' &&
    typeof candidate.percentage === 'number' &&
    Number.isFinite(candidate.percentage) &&
    typeof candidate.label === 'string' &&
    typeof candidate.savedAt === 'string' &&
    (candidate.updatedAt === undefined || typeof candidate.updatedAt === 'string')
  );
}

function parseStrictArray<T>(raw: unknown, isItem: (value: unknown) => value is T): T[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isItem)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isStrictLegacyPreferenceArray(prefix: string, raw: unknown): boolean {
  if (prefix === 'readerAnnotations:') return parseStrictArray(raw, isLegacyAnnotation) !== null;
  if (prefix === 'readerBookmarks:' || prefix === 'readerHistory:') {
    return parseStrictArray(raw, isLegacyLocation) !== null;
  }
  return false;
}

function cfiFallbackLocator(cfi: string): { pageNumber: number; xpath: string } {
  const match = cfi.trim().match(/^epubcfi\(\/\d+\/(\d+)(?:\[[^\]]*\])?!/i);
  const spineStep = match?.[1] ? Number(match[1]) : Number.NaN;
  const pageNumber =
    Number.isInteger(spineStep) && spineStep >= 2 ? Math.max(0, Math.floor(spineStep / 2) - 1) : 0;
  return { pageNumber, xpath: `//body/DocFragment[${pageNumber + 1}]/body` };
}

export function migrateLegacyPreferenceEntries(
  entries: Iterable<[string, unknown]>,
  activeBookIds: ReadonlySet<string>,
): LegacyStudyMigration {
  const migrated: LegacyStudyMigration = {
    annotations: [],
    bookmarks: [],
    history: [],
  };
  if (activeBookIds.size === 0) return migrated;

  const seenAnnotationIds = new Set<string>();
  const seenBookmarkIds = new Set<string>();
  const seenHistoryIds = new Set<string>();

  for (const [key, raw] of entries) {
    const separator = key.indexOf(':');
    if (separator < 0) continue;
    const prefix = key.slice(0, separator);
    const bookId = key.slice(separator + 1);
    if (!bookId || !activeBookIds.has(bookId)) continue;

    if (prefix === 'readerAnnotations') {
      const items = parseStrictArray(raw, isLegacyAnnotation);
      if (items === null) continue;
      for (const item of items) {
        const id = `${bookId}:${item.id}`;
        if (seenAnnotationIds.has(id)) continue;
        seenAnnotationIds.add(id);
        const fallback = cfiFallbackLocator(item.cfi);
        const xpath = fallback.xpath;
        migrated.annotations.push({
          id,
          bookId,
          remoteId: null,
          cfi: item.cfi,
          xpath,
          endingXPath: xpath,
          pageNumber: fallback.pageNumber,
          slotIndex: 0,
          containsSpoiler: false,
          context: item.excerpt,
          chapterTitle: item.chapter?.replace(/\s+/g, ' ').trim() || null,
          href: item.href?.trim() || null,
          percentage:
            item.percentage === undefined ? null : Math.max(0, Math.min(1, item.percentage)),
          excerpt: item.excerpt,
          note: item.note,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt?.trim() || item.createdAt,
          remoteUpdatedAt: null,
          syncState: 'pending_create',
          syncRevision: 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        });
      }
    } else if (prefix === 'readerBookmarks') {
      const items = parseStrictArray(raw, isLegacyLocation);
      if (items === null) continue;
      for (const item of items) {
        const id = `${bookId}:${item.id}`;
        if (seenBookmarkIds.has(id)) continue;
        seenBookmarkIds.add(id);
        const fallback = cfiFallbackLocator(item.cfi);
        migrated.bookmarks.push({
          id,
          bookId,
          remoteId: null,
          cfi: item.cfi,
          xpath: fallback.xpath,
          href: item.href,
          percentage: Math.max(0, Math.min(1, item.percentage)),
          pageNumber: fallback.pageNumber,
          label: item.label,
          excerpt: '',
          remoteTitle: null,
          remotePageNumber: null,
          savedAt: item.savedAt,
          updatedAt: item.updatedAt?.trim() || item.savedAt,
          syncState: 'pending_create',
          syncRevision: 1,
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
        });
      }
    } else if (prefix === 'readerHistory') {
      const items = parseStrictArray(raw, isLegacyLocation);
      if (items === null) continue;
      for (const entry of items.slice(0, MAX_HISTORY)) {
        const historyId = `${bookId}\0${entry.id}`;
        if (seenHistoryIds.has(historyId)) continue;
        seenHistoryIds.add(historyId);
        migrated.history.push({ bookId, entry });
      }
    }
  }

  return migrated;
}
