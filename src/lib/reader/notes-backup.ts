import { LOCALE_PREFERENCE_KEY, normalizeLocalePreference, t } from '../i18n/index.svelte';
import { DEFAULT_MODE, DEFAULT_THEME, isSkeletonTheme } from '../themes/themes';
import { parseReadingSpeed, serializeReadingSpeed } from './reading-time';
import {
  parseDictionarySettings,
  serializeDictionarySettings,
} from '../dictionary/dictionary-settings';
import {
  defaultAppearance,
  parseAppearance,
  serializeAppearance,
  type Appearance,
} from './appearance';
import {
  extractNormalizedWorkIsbn,
  hasConflictingNormalizedWorkChapterKeys,
  hasConflictingWorkChapterKeys,
  hasSameNormalizedChapterWorkIdentity,
  hasSameNormalizedWorkIdentity,
  hasSameWorkIdentity,
  normalizeWorkIdentity,
  normalizeWorkIdentityText,
  type NormalizedWorkIdentity,
  type WorkIdentityFields,
} from '../kavita/work-identity';
import {
  formatAnnotationDate,
  formatAnnotationPercentage,
  MAX_ANNOTATIONS,
  parseStoredAnnotationItems,
  parseStoredAnnotations,
  sortAnnotationsForExport,
  type StoredAnnotation,
} from './annotation-records';
import {
  hasCustomBookmarkLabel,
  locationLabel,
  MAX_BOOKMARKS,
  normalizeBookmarkChapter,
  normalizeBookmarkExcerpt,
  parseBookmarkItems,
  parseBookmarks,
  type StoredReaderLocation,
} from './bookmarks';
import {
  DEFAULT_READING_STATUS_FILTER,
  isReadingStatusFilter,
  resolveReadingStatusPreference,
} from '../library/reading-status';
import {
  ANNOTATIONS_PREFERENCE_PREFIX,
  BOOKMARKS_PREFERENCE_PREFIX,
  mergeNoteMetaPreferenceValue,
  mergePortableBookFields,
  NOTE_META_PREFERENCE_PREFIX,
  NOTES_BACKUP_VERSION,
  optionalPortableBookFields,
  parseBookIdCoordinates,
  parseNoteMeta,
  READING_NOTE_PREFERENCE_PREFIXES,
  READING_NOTES_BACKUP_PLACEHOLDER,
  readingNotePreferencePrefixesForServer,
  type BookNoteMetadata,
  type ParsedBookIdCoordinates,
} from './note-meta';

export const APPEARANCE_PREFERENCE_KEY = 'appearance';

export const PORTABLE_APP_PREFERENCE_KEYS = [
  'uiTheme',
  'uiMode',
  'locale',
  'syncFurthest',
  'libraryShelf',
  'librarySort',
  'libraryAuthor',
  'librarySeries',
  'libraryView',
  'libraryDownloadedOnly',
  'libraryReadingStatus',
  'libraryHideCompleted',
  'readingSpeed',
  'dictionarySettings',
  'reopenLastBook',
  'libraryRatingBadges',
] as const;

export type PortableAppPreferenceKey = (typeof PORTABLE_APP_PREFERENCE_KEYS)[number];

export const PORTABLE_STORAGE_PREFERENCE_KEYS = [
  APPEARANCE_PREFERENCE_KEY,
  ...PORTABLE_APP_PREFERENCE_KEYS.map((key) => (key === 'locale' ? LOCALE_PREFERENCE_KEY : key)),
] as const;

export const REPAIR_EXTRA_PREFERENCE_KEYS = PORTABLE_STORAGE_PREFERENCE_KEYS.filter(
  (key) => key !== 'uiTheme' && key !== 'uiMode' && key !== LOCALE_PREFERENCE_KEY,
);

export async function restorePreservedRepairPreferences(
  setPreference: (key: string, value: string) => Promise<void>,
  theme: string,
  mode: string,
  locale: string | null | undefined,
  extras: ReadonlyMap<string, string> | null,
): Promise<void> {
  const writes: Array<Promise<unknown>> = [
    setPreference('uiTheme', theme).catch(() => {}),
    setPreference('uiMode', mode).catch(() => {}),
    ...(locale ? [setPreference(LOCALE_PREFERENCE_KEY, locale).catch(() => {})] : []),
  ];
  if (extras) {
    for (const key of REPAIR_EXTRA_PREFERENCE_KEYS) {
      const value = extras.get(key);
      if (value !== undefined) writes.push(setPreference(key, value).catch(() => {}));
    }
  }
  await Promise.all(writes);
}

export {
  ANNOTATIONS_PREFERENCE_PREFIX,
  BOOKMARKS_PREFERENCE_PREFIX,
  MAX_ANNOTATIONS,
  MAX_BOOKMARKS,
  mergeNoteMetaPreferenceValue,
  NOTE_META_PREFERENCE_PREFIX,
  NOTES_BACKUP_VERSION,
  parseBookIdCoordinates,
  parseNoteMeta,
  READING_NOTE_PREFERENCE_PREFIXES,
  READING_NOTES_BACKUP_PLACEHOLDER,
  readingNotePreferencePrefixesForServer,
  type BookNoteMetadata,
  type ParsedBookIdCoordinates,
};

export interface PortableReadingState {
  cfi: string;
  xpath: string | null;
  percentage: number;
  chapterLabel?: string | null;
  localUpdatedAt: string;
}

export interface ReadingNotesBookBackup {
  bookId: string;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  fileName?: string | null;
  libraryId?: number | null;
  seriesId?: number | null;
  chapterId?: number | null;
  fileId?: number | null;
  readingState?: PortableReadingState;
  bookmarks: StoredReaderLocation[];
  annotations: StoredAnnotation[];
}

export type BackupAppPreferences = Partial<Record<PortableAppPreferenceKey, string>>;

export interface BackupPreferences {
  reader?: Appearance;
  app?: BackupAppPreferences;
}

export interface ReadingNotesBackup {
  format: 'turnleaf-reading-notes';
  version: 2 | 3 | 4 | 5;
  serverFingerprint: string;
  accountFingerprint?: string;
  originFingerprint?: string;
  exportedAt: string;
  books: ReadingNotesBookBackup[];
  preferences?: BackupPreferences;
}

export interface ReadingNotesServerBinding {
  serverFingerprint: string;
  accountFingerprint?: string;
  originFingerprint?: string;
}

export interface CatalogNotesBook {
  id: string;
  libraryId?: number | null | undefined;
  seriesId: number;
  chapterId: number;
  fileId?: number | null | undefined;
  fileName?: string | null | undefined;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null | undefined;
}

export interface StagedReadingNoteExportSource {
  stagedId: string;
  serverId: string;
  sourceBookId: string;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  fileName?: string | null;
  libraryId?: number | null;
  seriesId?: number | null;
  chapterId?: number | null;
  fileId?: number | null;
  bookmarksJson: string;
  annotationsJson: string;
  readingStateJson?: string | null;
}

export interface RemappedReadingNotesBackupResult {
  backup: ReadingNotesBackup;
  stagedBooks?: ReadingNotesBookBackup[];
  matchedBookCount: number;
  stagedBookCount: number;
  skippedBookCount: number;
}

export interface RemapReadingNotesBackupOptions {
  stageUnmatchedBooks?: boolean;
  allowLocalCoordinateFallback?: boolean;
}

export const STARTUP_RECOVERY_ORIGIN = 'https://turnleaf.local';

export interface LibraryReadingNotesMarkdownOptions {
  locale?: string;
  heading?: string;
  bookmarksHeading?: string;
  defaultChapter?: string;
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

export function parsePortableReadingState(value: unknown): PortableReadingState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.cfi !== 'string') return undefined;
  const cfi = record.cfi.trim();
  if (!cfi) return undefined;
  if (
    typeof record.percentage !== 'number' ||
    !Number.isFinite(record.percentage) ||
    record.percentage < 0 ||
    record.percentage > 1
  ) {
    return undefined;
  }
  if (typeof record.localUpdatedAt !== 'string') return undefined;
  const localUpdatedAt = record.localUpdatedAt.trim();
  if (!localUpdatedAt) return undefined;
  const xpath =
    typeof record.xpath === 'string' && record.xpath.trim() ? record.xpath.trim() : null;
  const chapterLabel =
    typeof record.chapterLabel === 'string' && record.chapterLabel.trim()
      ? record.chapterLabel.trim()
      : null;
  return {
    cfi,
    xpath,
    percentage: record.percentage,
    ...(chapterLabel !== null ? { chapterLabel } : {}),
    localUpdatedAt,
  };
}

export function mergePortableReadingState(
  existing: PortableReadingState | undefined,
  incoming: PortableReadingState | undefined,
): PortableReadingState | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  return isStrictlyNewerTimestamp(incoming.localUpdatedAt, existing.localUpdatedAt)
    ? incoming
    : existing;
}

function readingStateEntries(
  readingStates:
    ReadonlyMap<string, PortableReadingState> | Record<string, PortableReadingState> | undefined,
): Iterable<[string, PortableReadingState]> {
  if (!readingStates) return [];
  return readingStates instanceof Map
    ? readingStates.entries()
    : Object.entries(readingStates).filter((entry): entry is [string, PortableReadingState] =>
        Boolean(entry[1]),
      );
}

export function collectLibraryReadingNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  knownBooks: readonly BookNoteMetadata[],
  serverId?: string,
  readingStates?: ReadonlyMap<string, PortableReadingState> | Record<string, PortableReadingState>,
  stagedNotes?: readonly StagedReadingNoteExportSource[],
): ReadingNotesBookBackup[] {
  const bookIdPrefix = serverId === undefined ? null : `${serverId}:`;
  const normalizedReadingStates = new Map<string, PortableReadingState>();
  for (const [bookId, rawState] of readingStateEntries(readingStates)) {
    if (bookIdPrefix !== null && !bookId.startsWith(bookIdPrefix)) continue;
    const parsedState = parsePortableReadingState(rawState);
    if (parsedState) {
      normalizedReadingStates.set(bookId, parsedState);
    }
  }

  const candidateIds = candidateReadingNoteBookIds(preferences, serverId);
  for (const bookId of normalizedReadingStates.keys()) {
    candidateIds.add(bookId);
  }

  const parsedCandidates: Array<{
    bookId: string;
    bookmarks: StoredReaderLocation[];
    annotations: StoredAnnotation[];
    readingState?: PortableReadingState;
  }> = [];
  const matchedIds = new Set<string>();
  for (const bookId of candidateIds) {
    const rawBookmarks = getPrefValue(preferences, bookmarksPreferenceKey(bookId));
    const bookmarks =
      rawBookmarks && rawBookmarks.trim() !== '[]' ? parseBookmarks(rawBookmarks) : [];
    const rawAnnotations = getPrefValue(preferences, annotationsPreferenceKey(bookId));
    const annotations =
      rawAnnotations && rawAnnotations.trim() !== '[]'
        ? parseStoredAnnotations(rawAnnotations)
        : [];
    const readingState = normalizedReadingStates.get(bookId);
    if (bookmarks.length === 0 && annotations.length === 0 && !readingState) continue;
    parsedCandidates.push({
      bookId,
      bookmarks,
      annotations,
      ...(readingState ? { readingState } : {}),
    });
    matchedIds.add(bookId);
  }

  const metadataById = new Map<string, BookNoteMetadata>();
  for (const book of knownBooks) {
    if (matchedIds.has(book.id)) {
      metadataById.set(book.id, book);
    }
  }

  const items: ReadingNotesBookBackup[] = [];
  const usedBookIds = new Set<string>();
  for (const {
    bookId,
    bookmarks: parsedBookmarks,
    annotations: parsedAnnotations,
    readingState,
  } of parsedCandidates) {
    const bookmarks = capBookmarks(parsedBookmarks);
    const annotations = capAnnotations(parsedAnnotations);
    if (bookmarks.length === 0 && annotations.length === 0 && !readingState) continue;
    const known = metadataById.get(bookId);
    const saved =
      !known || !known.title || known.author == null || known.series == null
        ? parseNoteMeta(getPrefValue(preferences, noteMetaPreferenceKey(bookId)))
        : null;
    const portableFields = mergePortableBookFields(
      optionalPortableBookFields(known ?? {}),
      optionalPortableBookFields(saved ?? {}),
    );
    usedBookIds.add(bookId);
    items.push({
      bookId,
      title: known?.title || saved?.title || bookId,
      author: known?.author ?? saved?.author ?? null,
      series: known?.series ?? saved?.series ?? null,
      ...portableFields,
      ...(readingState ? { readingState } : {}),
      bookmarks,
      annotations,
    });
  }

  if (stagedNotes && stagedNotes.length > 0) {
    for (const staged of stagedNotes) {
      if (serverId !== undefined && staged.serverId !== serverId) continue;
      const parsedBookmarks =
        staged.bookmarksJson && staged.bookmarksJson.trim() !== '[]'
          ? parseBookmarks(staged.bookmarksJson)
          : [];
      const parsedAnnotations =
        staged.annotationsJson && staged.annotationsJson.trim() !== '[]'
          ? parseStoredAnnotations(staged.annotationsJson)
          : [];
      let readingState: PortableReadingState | undefined;
      if (staged.readingStateJson && staged.readingStateJson.trim()) {
        try {
          readingState = parsePortableReadingState(JSON.parse(staged.readingStateJson));
        } catch {
          readingState = undefined;
        }
      }
      const bookmarks = capBookmarks(parsedBookmarks);
      const annotations = capAnnotations(parsedAnnotations);
      if (bookmarks.length === 0 && annotations.length === 0 && !readingState) continue;
      const rawSourceId =
        staged.sourceBookId.trim() || `${staged.serverId}:staged:${staged.stagedId}`;
      const exportBookId = usedBookIds.has(rawSourceId)
        ? allocateUnoccupiedStagedBookId(rawSourceId, usedBookIds)
        : rawSourceId;
      usedBookIds.add(exportBookId);
      const portableFields = optionalPortableBookFields(staged);
      const cleanTitle = staged.title.trim();
      items.push({
        bookId: exportBookId,
        title: cleanTitle || exportBookId,
        author: staged.author ?? null,
        series: staged.series ?? null,
        ...portableFields,
        ...(readingState ? { readingState } : {}),
        bookmarks,
        annotations,
      });
    }
  }

  if (items.length === 0) return [];
  return items.sort((a, b) => a.title.localeCompare(b.title) || a.bookId.localeCompare(b.bookId));
}

const MAX_PORTABLE_FILTER_TEXT = 240;

function normalizePortableShelf(value: unknown): string {
  if (typeof value !== 'string') return 'all';
  if (value === 'all' || value === 'want-to-read') return value;
  if (/^(library|reading-list|collection):[1-9]\d*$/.test(value)) return value;
  return 'all';
}

function normalizePortableSort(value: unknown, shelf: string): string {
  const isList = shelf.startsWith('reading-list:');
  if (value === 'sequence' && isList) return 'sequence';
  if (
    value === 'author' ||
    value === 'recent' ||
    value === 'added' ||
    value === 'size' ||
    value === 'rating' ||
    value === 'title'
  ) {
    return value;
  }
  return isList ? 'sequence' : 'title';
}

function normalizePortableView(value: unknown): 'grid' | 'list' {
  return value === 'list' ? 'list' : 'grid';
}

function normalizePortableBooleanString(value: unknown, fallback: boolean): 'true' | 'false' {
  if (value === 'true' || value === true) return 'true';
  if (value === 'false' || value === false) return 'false';
  return fallback ? 'true' : 'false';
}

function normalizePortableFilterText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\0\r\n]/g, '')
    .trim()
    .slice(0, MAX_PORTABLE_FILTER_TEXT);
}

function normalizePortableAppPreference(
  key: PortableAppPreferenceKey,
  value: unknown,
  resolvedShelf: string,
): string {
  switch (key) {
    case 'uiTheme':
      return typeof value === 'string' && isSkeletonTheme(value) ? value : DEFAULT_THEME;
    case 'uiMode':
      return value === 'light' || value === 'dark' || value === 'system' ? value : DEFAULT_MODE;
    case 'locale':
      return typeof value === 'string' ? normalizeLocalePreference(value) : 'system';
    case 'syncFurthest':
      return normalizePortableBooleanString(value, true);
    case 'libraryShelf':
      return normalizePortableShelf(value);
    case 'librarySort':
      return normalizePortableSort(value, resolvedShelf);
    case 'libraryAuthor':
    case 'librarySeries':
      return normalizePortableFilterText(value);
    case 'libraryView':
      return normalizePortableView(value);
    case 'libraryDownloadedOnly':
      return normalizePortableBooleanString(value, false);
    case 'libraryReadingStatus':
      return isReadingStatusFilter(value) ? value : DEFAULT_READING_STATUS_FILTER;
    case 'libraryHideCompleted':
      return normalizePortableBooleanString(value, true);
    case 'readingSpeed':
      // The learned words-per-minute samples; invalid samples are dropped.
      return serializeReadingSpeed(
        parseReadingSpeed(typeof value === 'string' ? value : JSON.stringify(value ?? null)),
      );
    case 'dictionarySettings': {
      // Online-lookup consent is device-local; only the manifest URL travels in a backup.
      const settings = parseDictionarySettings(
        typeof value === 'string' ? value : JSON.stringify(value ?? null),
      );
      return serializeDictionarySettings({ ...settings, onlineLookup: false });
    }
    case 'reopenLastBook':
    case 'libraryRatingBadges':
      return normalizePortableBooleanString(value, true);
  }
}

export function hasBackupPreferences(preferences: BackupPreferences | undefined): boolean {
  if (!preferences) return false;
  if (preferences.reader !== undefined) return true;
  if (!preferences.app) return false;
  return PORTABLE_APP_PREFERENCE_KEYS.some(
    (key) => Object.hasOwn(preferences.app!, key) && preferences.app![key] !== undefined,
  );
}

export function collectBackupPreferences(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  overrides?: Partial<Record<PortableAppPreferenceKey, string | undefined>>,
): BackupPreferences {
  const rawAppearance = getPrefValue(preferences, APPEARANCE_PREFERENCE_KEY);
  const reader = rawAppearance ? parseAppearance(rawAppearance) : { ...defaultAppearance };
  const readAppValue = (key: PortableAppPreferenceKey): unknown => {
    const stored =
      key === 'locale'
        ? (getPrefValue(preferences, LOCALE_PREFERENCE_KEY) ?? getPrefValue(preferences, key))
        : getPrefValue(preferences, key);
    if (stored !== undefined) return stored;
    if (overrides && Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      return overrides[key];
    }
    return undefined;
  };
  const resolvedShelf = normalizePortableShelf(readAppValue('libraryShelf'));
  const app: BackupAppPreferences = {
    uiTheme: normalizePortableAppPreference('uiTheme', readAppValue('uiTheme'), resolvedShelf),
    uiMode: normalizePortableAppPreference('uiMode', readAppValue('uiMode'), resolvedShelf),
    locale: normalizePortableAppPreference('locale', readAppValue('locale'), resolvedShelf),
    syncFurthest: normalizePortableAppPreference(
      'syncFurthest',
      readAppValue('syncFurthest'),
      resolvedShelf,
    ),
    libraryShelf: resolvedShelf,
    librarySort: normalizePortableAppPreference(
      'librarySort',
      readAppValue('librarySort'),
      resolvedShelf,
    ),
    libraryAuthor: normalizePortableAppPreference(
      'libraryAuthor',
      readAppValue('libraryAuthor'),
      resolvedShelf,
    ),
    librarySeries: normalizePortableAppPreference(
      'librarySeries',
      readAppValue('librarySeries'),
      resolvedShelf,
    ),
    libraryView: normalizePortableAppPreference(
      'libraryView',
      readAppValue('libraryView'),
      resolvedShelf,
    ),
    libraryDownloadedOnly: normalizePortableAppPreference(
      'libraryDownloadedOnly',
      readAppValue('libraryDownloadedOnly'),
      resolvedShelf,
    ),
    libraryReadingStatus: resolveReadingStatusPreference(
      typeof readAppValue('libraryReadingStatus') === 'string'
        ? (readAppValue('libraryReadingStatus') as string)
        : undefined,
      typeof readAppValue('libraryHideCompleted') === 'string'
        ? (readAppValue('libraryHideCompleted') as string)
        : undefined,
    ).filter,
    libraryHideCompleted: normalizePortableAppPreference(
      'libraryHideCompleted',
      readAppValue('libraryHideCompleted'),
      resolvedShelf,
    ),
    readingSpeed: normalizePortableAppPreference(
      'readingSpeed',
      readAppValue('readingSpeed'),
      resolvedShelf,
    ),
    dictionarySettings: normalizePortableAppPreference(
      'dictionarySettings',
      readAppValue('dictionarySettings'),
      resolvedShelf,
    ),
    reopenLastBook: normalizePortableAppPreference(
      'reopenLastBook',
      readAppValue('reopenLastBook'),
      resolvedShelf,
    ),
    libraryRatingBadges: normalizePortableAppPreference(
      'libraryRatingBadges',
      readAppValue('libraryRatingBadges'),
      resolvedShelf,
    ),
  };
  return { reader, app };
}

export function parseBackupPreferences(value: unknown): BackupPreferences | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  let reader: Appearance | undefined;
  if (Object.hasOwn(record, 'reader')) {
    const rawReader = record.reader;
    if (rawReader && typeof rawReader === 'object' && !Array.isArray(rawReader)) {
      reader = parseAppearance(JSON.stringify(rawReader));
    }
  }
  let app: BackupAppPreferences | undefined;
  if (Object.hasOwn(record, 'app')) {
    const rawApp = record.app;
    if (rawApp && typeof rawApp === 'object' && !Array.isArray(rawApp)) {
      const appRecord = rawApp as Record<string, unknown>;
      const resolvedShelf = Object.hasOwn(appRecord, 'libraryShelf')
        ? normalizePortableShelf(appRecord.libraryShelf)
        : 'all';
      const parsedApp: BackupAppPreferences = {};
      let hasAnyAppKey = false;
      for (const key of PORTABLE_APP_PREFERENCE_KEYS) {
        if (!Object.hasOwn(appRecord, key) || appRecord[key] === undefined) continue;
        parsedApp[key] = normalizePortableAppPreference(key, appRecord[key], resolvedShelf);
        hasAnyAppKey = true;
      }
      if (hasAnyAppKey) {
        app = parsedApp;
      }
    }
  }
  if (!reader && !app) return undefined;
  return {
    ...(reader ? { reader } : {}),
    ...(app ? { app } : {}),
  };
}

export function buildPortablePreferencesUpdates(
  preferences: BackupPreferences | undefined,
): Map<string, string> {
  const updates = new Map<string, string>();
  if (!preferences) return updates;
  if (preferences.reader) {
    updates.set(
      APPEARANCE_PREFERENCE_KEY,
      serializeAppearance(parseAppearance(JSON.stringify(preferences.reader))),
    );
  }
  if (preferences.app) {
    const appRecord = preferences.app;
    const resolvedShelf = Object.hasOwn(appRecord, 'libraryShelf')
      ? normalizePortableShelf(appRecord.libraryShelf)
      : 'all';
    for (const key of PORTABLE_APP_PREFERENCE_KEYS) {
      if (!Object.hasOwn(appRecord, key) || appRecord[key] === undefined) continue;
      const storageKey = key === 'locale' ? LOCALE_PREFERENCE_KEY : key;
      updates.set(storageKey, normalizePortableAppPreference(key, appRecord[key], resolvedShelf));
    }
  }
  return updates;
}

export function resolvePortablePreferencesRestore(
  preferences: BackupPreferences | undefined,
  wantsPreferences: boolean,
): {
  updates: Map<string, string>;
  hasUpdates: boolean;
  outcomeFields: {
    restoredPreferences?: boolean;
    restoredReaderPreferences?: boolean;
    restoredAppPreferences?: boolean;
  };
} {
  const updates = wantsPreferences
    ? buildPortablePreferencesUpdates(preferences)
    : new Map<string, string>();
  if (updates.size === 0) {
    return { updates, hasUpdates: false, outcomeFields: {} };
  }
  const restoredReaderPreferences = updates.has(APPEARANCE_PREFERENCE_KEY);
  const restoredAppPreferences = [...updates.keys()].some(
    (key) => key !== APPEARANCE_PREFERENCE_KEY,
  );
  return {
    updates,
    hasUpdates: true,
    outcomeFields: {
      restoredPreferences: true,
      restoredReaderPreferences,
      restoredAppPreferences,
    },
  };
}

export async function buildStartupRecoveryBackupJson(params: {
  savedServer: { id: string; baseUrl: string } | null;
  savedBooks: readonly BookNoteMetadata[];
  notePreferences: ReadonlyMap<string, string> | Record<string, string> | null;
  bindingAndPortablePreferences: ReadonlyMap<string, string> | null;
  readingStates: ReadonlyMap<string, PortableReadingState> | null;
  loadAllReadingStates?: () => Promise<ReadonlyMap<string, PortableReadingState> | null>;
  stagedNotes?: readonly StagedReadingNoteExportSource[] | null;
  loadAllStagedNotes?: () => Promise<readonly StagedReadingNoteExportSource[] | null>;
  recoverableStartupNotes: readonly ReadingNotesBookBackup[] | null;
  fallbackAppPreferences: Partial<BackupAppPreferences>;
  bindingPreferenceKey: string;
  parseServerIdentityBinding: (
    raw: string,
    serverId?: string,
  ) => {
    serverId: string;
    accountKey: string | null;
    libraryFingerprint: string;
    corrupted?: boolean;
  } | null;
}): Promise<string | null> {
  const {
    savedServer,
    savedBooks,
    notePreferences,
    bindingAndPortablePreferences,
    readingStates,
    loadAllReadingStates,
    stagedNotes,
    loadAllStagedNotes,
    recoverableStartupNotes,
    fallbackAppPreferences,
    bindingPreferenceKey,
    parseServerIdentityBinding,
  } = params;
  const backupPreferences = collectBackupPreferences(
    bindingAndPortablePreferences ?? {},
    fallbackAppPreferences,
  );
  let items =
    notePreferences || readingStates || stagedNotes
      ? collectLibraryReadingNotes(
          notePreferences ?? {},
          savedBooks,
          savedServer?.id,
          readingStates ?? undefined,
          stagedNotes ?? undefined,
        )
      : [...(recoverableStartupNotes ?? [])];
  if (items.length === 0 && (notePreferences || loadAllReadingStates || loadAllStagedNotes)) {
    const [allReadingStates, allStagedNotes] = await Promise.all([
      loadAllReadingStates
        ? savedServer
          ? loadAllReadingStates()
          : Promise.resolve(readingStates)
        : Promise.resolve(null),
      loadAllStagedNotes
        ? savedServer
          ? loadAllStagedNotes()
          : Promise.resolve(stagedNotes ?? null)
        : Promise.resolve(null),
    ]);
    items = collectLibraryReadingNotes(
      notePreferences ?? {},
      savedBooks,
      undefined,
      allReadingStates ?? undefined,
      allStagedNotes ?? undefined,
    );
  }
  if (items.length === 0 && !backupPreferences) return null;
  const bindingRaw = bindingAndPortablePreferences?.get(bindingPreferenceKey);
  let parsedBinding =
    savedServer && bindingRaw !== undefined
      ? parseServerIdentityBinding(bindingRaw, savedServer.id)
      : null;
  if (!parsedBinding && !savedServer && bindingRaw !== undefined) {
    const candidateNamespaces = [
      ...new Set(
        items
          .map((item) => parseBookIdCoordinates(item.bookId)?.namespace ?? null)
          .filter((namespace): namespace is string => Boolean(namespace)),
      ),
    ];
    const unverifiedBinding = parseServerIdentityBinding(bindingRaw);
    if (
      unverifiedBinding &&
      !unverifiedBinding.corrupted &&
      (candidateNamespaces.length === 0 || candidateNamespaces.includes(unverifiedBinding.serverId))
    ) {
      parsedBinding = unverifiedBinding;
    }
  }
  const identity =
    parsedBinding &&
    !parsedBinding.corrupted &&
    (parsedBinding.accountKey || parsedBinding.libraryFingerprint.trim())
      ? {
          accountKey: parsedBinding.accountKey,
          libraryFingerprint: parsedBinding.libraryFingerprint,
        }
      : undefined;
  const serverBinding = await createReadingNotesServerBinding(
    savedServer?.baseUrl ?? 'https://turnleaf.local',
    identity,
  );
  return serializeReadingNotesBackup(items, serverBinding, undefined, backupPreferences);
}

export function serializeReadingNotesBackup(
  books: readonly ReadingNotesBookBackup[],
  serverFingerprintOrBinding: string | ReadingNotesServerBinding,
  exportedAt = new Date().toISOString(),
  preferences?: BackupPreferences,
): string {
  const binding: ReadingNotesServerBinding =
    typeof serverFingerprintOrBinding === 'string'
      ? { serverFingerprint: serverFingerprintOrBinding }
      : serverFingerprintOrBinding;
  if (!SERVER_FINGERPRINT_PATTERN.test(binding.serverFingerprint)) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  if (
    binding.accountFingerprint !== undefined &&
    !SERVER_FINGERPRINT_PATTERN.test(binding.accountFingerprint)
  ) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  if (
    binding.originFingerprint !== undefined &&
    !SERVER_FINGERPRINT_PATTERN.test(binding.originFingerprint)
  ) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }

  const normalizedPreferences = parseBackupPreferences(preferences);
  const payload: ReadingNotesBackup = {
    format: 'turnleaf-reading-notes',
    version: NOTES_BACKUP_VERSION,
    serverFingerprint: binding.serverFingerprint,
    ...(binding.accountFingerprint ? { accountFingerprint: binding.accountFingerprint } : {}),
    ...(binding.originFingerprint ? { originFingerprint: binding.originFingerprint } : {}),
    exportedAt,
    books: [...books],
    ...(normalizedPreferences ? { preferences: normalizedPreferences } : {}),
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
  if (
    root.format !== 'turnleaf-reading-notes' ||
    (root.version !== 2 &&
      root.version !== 3 &&
      root.version !== 4 &&
      root.version !== NOTES_BACKUP_VERSION)
  ) {
    throw new Error(t('notesBackup.error.unsupportedFormat'));
  }
  if (
    typeof root.serverFingerprint !== 'string' ||
    !SERVER_FINGERPRINT_PATTERN.test(root.serverFingerprint)
  ) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  const accountFingerprint =
    typeof root.accountFingerprint === 'string' &&
    SERVER_FINGERPRINT_PATTERN.test(root.accountFingerprint)
      ? root.accountFingerprint
      : undefined;
  if (root.accountFingerprint !== undefined && accountFingerprint === undefined) {
    throw new Error(t('notesBackup.error.invalidServerFingerprint'));
  }
  const originFingerprint =
    typeof root.originFingerprint === 'string' &&
    SERVER_FINGERPRINT_PATTERN.test(root.originFingerprint)
      ? root.originFingerprint
      : undefined;
  if (root.originFingerprint !== undefined && originFingerprint === undefined) {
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

    const bookmarks = entry.bookmarks ? parseBookmarkItems(entry.bookmarks) : [];
    const annotations = entry.annotations ? parseStoredAnnotationItems(entry.annotations) : [];
    const readingState = parsePortableReadingState(entry.readingState);
    if (bookmarks.length === 0 && annotations.length === 0 && !readingState) continue;
    const title =
      typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : bookId;
    const author =
      typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : null;
    const series =
      typeof entry.series === 'string' && entry.series.trim() ? entry.series.trim() : null;
    const portableFields = optionalPortableBookFields(entry);
    const existing = byId.get(bookId);
    const mergedReadingState = mergePortableReadingState(existing?.readingState, readingState);
    byId.set(
      bookId,
      existing
        ? {
            bookId,
            title: existing.title !== bookId ? existing.title : title,
            author: existing.author ?? author,
            series: existing.series ?? series,
            ...mergePortableBookFields(existing, portableFields),
            ...(mergedReadingState ? { readingState: mergedReadingState } : {}),
            bookmarks: mergeBookmarks(existing.bookmarks, bookmarks),
            annotations: mergeAnnotations(existing.annotations, annotations),
          }
        : {
            bookId,
            title,
            author,
            series,
            ...portableFields,
            ...(readingState ? { readingState } : {}),
            bookmarks,
            annotations,
          },
    );
  }

  const preferences = Object.hasOwn(root, 'preferences')
    ? parseBackupPreferences(root.preferences)
    : undefined;

  return {
    format: 'turnleaf-reading-notes',
    version: root.version,
    serverFingerprint: root.serverFingerprint,
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(originFingerprint ? { originFingerprint } : {}),
    exportedAt:
      typeof root.exportedAt === 'string' && root.exportedAt.trim()
        ? root.exportedAt
        : new Date().toISOString(),
    books: [...byId.values()],
    ...(preferences ? { preferences } : {}),
  };
}

function isLocalTurnleafNamespace(namespace: string): boolean {
  return namespace === 'primary' || /^server_[a-z0-9_-]+$/i.test(namespace);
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

function resolveStageableSourceBookId(
  entry: ReadingNotesBookBackup,
  serverId: string,
  cachedParsedCoords?: ParsedBookIdCoordinates | null,
): string | null {
  const trimmedId = entry.bookId.trim();
  const parsed =
    cachedParsedCoords !== undefined && trimmedId === entry.bookId
      ? cachedParsedCoords
      : parseBookIdCoordinates(trimmedId);
  if (trimmedId.startsWith(`${serverId}:`)) {
    return trimmedId;
  }
  if (
    parsed !== null &&
    isLocalTurnleafNamespace(parsed.namespace) &&
    isLocalTurnleafNamespace(serverId)
  ) {
    const suffix = trimmedId.slice(parsed.namespace.length + 1);
    return `${serverId}:${suffix}`;
  }
  return null;
}

function resolveStageableBookTargetId(
  entry: ReadingNotesBookBackup,
  serverId: string,
  catalogIds: ReadonlySet<string>,
  occupiedIds: Set<string>,
  cachedParsedCoords?: ParsedBookIdCoordinates | null,
): string | null {
  const candidateId = resolveStageableSourceBookId(entry, serverId, cachedParsedCoords);
  if (!candidateId) return null;
  if (catalogIds.has(candidateId)) {
    return allocateUnoccupiedStagedBookId(candidateId, occupiedIds);
  }
  occupiedIds.add(candidateId);
  return candidateId;
}

export function canMergeStagedReadingNotes(
  left: {
    sourceBookId: string;
    title: string;
    author: string | null;
    series: string | null;
    chapterKey?: string | null;
    fileName?: string | null;
  },
  right: {
    sourceBookId: string;
    title: string;
    author: string | null;
    series: string | null;
    chapterKey?: string | null;
    fileName?: string | null;
  },
): boolean {
  const leftNormalizedId = left.sourceBookId.trim().replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  const rightNormalizedId = right.sourceBookId.trim().replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  const leftTitle =
    left.title.trim() !== '' &&
    left.title.trim() !== left.sourceBookId.trim() &&
    left.title.trim() !== leftNormalizedId
      ? left.title
      : '';
  const rightTitle =
    right.title.trim() !== '' &&
    right.title.trim() !== right.sourceBookId.trim() &&
    right.title.trim() !== rightNormalizedId
      ? right.title
      : '';
  const leftWork: WorkIdentityFields = {
    title: leftTitle,
    author: left.author,
    series: left.series,
    chapterKey: left.chapterKey ?? null,
  };
  const rightWork: WorkIdentityFields = {
    title: rightTitle,
    author: right.author,
    series: right.series,
    chapterKey: right.chapterKey ?? null,
  };
  if (hasConflictingWorkChapterKeys(leftWork.chapterKey, rightWork.chapterKey)) {
    return false;
  }
  const leftFileName = normalizeWorkIdentityText(left.fileName);
  const rightFileName = normalizeWorkIdentityText(right.fileName);
  if (leftFileName && rightFileName && leftFileName !== rightFileName) {
    return false;
  }
  const leftHasMeta = Boolean(
    extractNormalizedWorkIsbn(leftWork.chapterKey) || normalizeWorkIdentityText(leftWork.title),
  );
  const rightHasMeta = Boolean(
    extractNormalizedWorkIsbn(rightWork.chapterKey) || normalizeWorkIdentityText(rightWork.title),
  );
  if (leftHasMeta && rightHasMeta) {
    return hasSameWorkIdentity(leftWork, rightWork);
  }
  if (!leftHasMeta && !rightHasMeta) {
    return leftNormalizedId !== '' && leftNormalizedId === rightNormalizedId;
  }
  return false;
}

function toWorkIdentityFields(entry: ReadingNotesBookBackup): WorkIdentityFields {
  const hasRealTitle = entry.title.trim() !== '' && entry.title.trim() !== entry.bookId.trim();
  return {
    title: hasRealTitle ? entry.title : '',
    author: entry.author,
    series: entry.series,
    chapterKey: entry.chapterKey ?? null,
  };
}

function hasPortableWorkMetadata(entry: ReadingNotesBookBackup): boolean {
  const work = normalizeWorkIdentity(toWorkIdentityFields(entry));
  return Boolean(work.isbn || work.title);
}

function toCandidateWorkIdentity(candidate: CatalogNotesBook): WorkIdentityFields {
  return {
    title: candidate.title,
    author: candidate.author,
    series: candidate.series,
    chapterKey: candidate.chapterKey ?? null,
  };
}

interface IndexedCatalogBook {
  readonly book: CatalogNotesBook;
  readonly index: number;
  readonly work: NormalizedWorkIdentity;
  readonly normalizedFileName: string;
}

interface CatalogLookupIndex {
  readonly count: number;
  readonly byId: ReadonlyMap<string, IndexedCatalogBook>;
  readonly byFileId: ReadonlyMap<number, readonly IndexedCatalogBook[]>;
  readonly bySeriesChapter: ReadonlyMap<string, readonly IndexedCatalogBook[]>;
  readonly byIsbn: ReadonlyMap<string, readonly IndexedCatalogBook[]>;
  readonly byTitle: ReadonlyMap<string, readonly IndexedCatalogBook[]>;
  readonly byEmptyTitleSeries: ReadonlyMap<string, readonly IndexedCatalogBook[]>;
}

interface PreparedBackupEntry {
  readonly entry: ReadingNotesBookBackup;
  readonly parsedCoords: ParsedBookIdCoordinates | null;
  readonly seriesId: number | null;
  readonly chapterId: number | null;
  readonly fileId: number | null;
  readonly libraryId: number | null;
  readonly work: NormalizedWorkIdentity;
  readonly normalizedFileName: string;
  readonly workKey: string | null;
  readonly hasPortableMetadata: boolean;
}

function pushBucket<K>(map: Map<K, IndexedCatalogBook[]>, key: K, item: IndexedCatalogBook): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(item);
  } else {
    map.set(key, [item]);
  }
}

function compositeBackupWorkKey(
  work: NormalizedWorkIdentity,
  normalizedFileName: string,
): string | null {
  if (!work.title && !normalizedFileName) return null;
  return `${work.title}\0${work.series}\0${work.author}\0${work.chapterKey ?? ''}\0${normalizedFileName}`;
}

function buildCatalogLookupIndex(catalogBooks: readonly CatalogNotesBook[]): CatalogLookupIndex {
  const byId = new Map<string, IndexedCatalogBook>();
  const byFileId = new Map<number, IndexedCatalogBook[]>();
  const bySeriesChapter = new Map<string, IndexedCatalogBook[]>();
  const byIsbn = new Map<string, IndexedCatalogBook[]>();
  const byTitle = new Map<string, IndexedCatalogBook[]>();
  const byEmptyTitleSeries = new Map<string, IndexedCatalogBook[]>();

  for (let index = 0; index < catalogBooks.length; index += 1) {
    const book = catalogBooks[index]!;
    const work = normalizeWorkIdentity(toCandidateWorkIdentity(book));
    const normalizedFileName = normalizeWorkIdentityText(book.fileName);
    const indexed: IndexedCatalogBook = { book, index, work, normalizedFileName };
    if (!byId.has(book.id)) {
      byId.set(book.id, indexed);
    }
    if (book.fileId != null) {
      pushBucket(byFileId, book.fileId, indexed);
    }
    pushBucket(bySeriesChapter, `${book.seriesId}:${book.chapterId}`, indexed);
    if (work.isbn !== null) {
      pushBucket(byIsbn, work.isbn, indexed);
    }
    if (work.title) {
      pushBucket(byTitle, work.title, indexed);
    } else if (work.series) {
      pushBucket(byEmptyTitleSeries, work.series, indexed);
    }
  }

  return {
    count: catalogBooks.length,
    byId,
    byFileId,
    bySeriesChapter,
    byIsbn,
    byTitle,
    byEmptyTitleSeries,
  };
}

function prepareBackupEntry(entry: ReadingNotesBookBackup): PreparedBackupEntry {
  const parsedCoords = parseBookIdCoordinates(entry.bookId);
  const work = normalizeWorkIdentity(toWorkIdentityFields(entry));
  const normalizedFileName = normalizeWorkIdentityText(entry.fileName);
  return {
    entry,
    parsedCoords,
    seriesId: entry.seriesId ?? parsedCoords?.seriesId ?? null,
    chapterId: entry.chapterId ?? parsedCoords?.chapterId ?? null,
    fileId: entry.fileId ?? parsedCoords?.fileId ?? null,
    libraryId: entry.libraryId ?? null,
    work,
    normalizedFileName,
    workKey: compositeBackupWorkKey(work, normalizedFileName),
    hasPortableMetadata: Boolean(work.isbn || work.title),
  };
}

function matchesIndexedCatalogWork(
  prepared: PreparedBackupEntry,
  candidate: IndexedCatalogBook,
  allowMetadataFreeFallback: boolean,
): boolean {
  if (
    hasConflictingNormalizedWorkChapterKeys(prepared.work.chapterKey, candidate.work.chapterKey)
  ) {
    return false;
  }
  if (!prepared.hasPortableMetadata) {
    return allowMetadataFreeFallback;
  }
  return hasSameNormalizedWorkIdentity(prepared.work, candidate.work);
}

function mergeCatalogCandidateBuckets(
  first: readonly IndexedCatalogBook[] | undefined,
  second: readonly IndexedCatalogBook[] | undefined,
): readonly IndexedCatalogBook[] {
  if (!first || first.length === 0) return second ?? [];
  if (!second || second.length === 0) return first;
  const merged: IndexedCatalogBook[] = [];
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) {
    const left = first[i]!;
    const right = second[j]!;
    if (left.index < right.index) {
      merged.push(left);
      i += 1;
    } else if (right.index < left.index) {
      merged.push(right);
      j += 1;
    } else {
      merged.push(left);
      i += 1;
      j += 1;
    }
  }
  while (i < first.length) {
    merged.push(first[i]!);
    i += 1;
  }
  while (j < second.length) {
    merged.push(second[j]!);
    j += 1;
  }
  return merged;
}

function findCoordinateCatalogBook(
  prepared: PreparedBackupEntry,
  serverId: string,
  catalogIndex: CatalogLookupIndex,
  allowMetadataFreeFallback = true,
  allowLocalCoordinateFallback = false,
): CatalogNotesBook | null {
  if (catalogIndex.count === 0) return null;
  const { entry, parsedCoords, seriesId, chapterId, fileId, libraryId } = prepared;
  const isLocalPair =
    parsedCoords !== null &&
    (parsedCoords.namespace === serverId ||
      (isLocalTurnleafNamespace(parsedCoords.namespace) && isLocalTurnleafNamespace(serverId)));
  const allowExactMetadataFree =
    allowMetadataFreeFallback ||
    (allowLocalCoordinateFallback && isLocalTurnleafNamespace(serverId));
  const sameOrRotatedNamespace =
    (allowMetadataFreeFallback || allowLocalCoordinateFallback) && isLocalPair;

  // 1. Exact bookId in the target server namespace.
  if (entry.bookId.startsWith(`${serverId}:`)) {
    const exact = catalogIndex.byId.get(entry.bookId);
    if (exact && matchesIndexedCatalogWork(prepared, exact, allowExactMetadataFree)) {
      return exact.book;
    }
  }

  // 2. Exact fileId match (preferring same seriesId + chapterId) with compatible work identity.
  if (fileId !== null) {
    const fileBucket = catalogIndex.byFileId.get(fileId);
    if (fileBucket && fileBucket.length > 0) {
      const fileMatches = fileBucket.filter((candidate) =>
        matchesIndexedCatalogWork(prepared, candidate, sameOrRotatedNamespace),
      );
      if (fileMatches.length === 1) return fileMatches[0]!.book;
      if (fileMatches.length > 1 && seriesId !== null && chapterId !== null) {
        const chapterFileMatch = fileMatches.find(
          (candidate) =>
            candidate.book.seriesId === seriesId && candidate.book.chapterId === chapterId,
        );
        if (chapterFileMatch) return chapterFileMatch.book;
      }
    }
  }

  // 3. Same library/series/chapter via hasSameChapterWorkIdentity or seriesId + chapterId.
  if (seriesId !== null && chapterId !== null) {
    const seriesChapterBucket = catalogIndex.bySeriesChapter.get(`${seriesId}:${chapterId}`);
    if (seriesChapterBucket && seriesChapterBucket.length > 0) {
      if (libraryId !== null && prepared.hasPortableMetadata) {
        const chapterIdentityMatches = seriesChapterBucket.filter(
          (candidate) =>
            candidate.book.libraryId != null &&
            hasSameNormalizedChapterWorkIdentity(
              {
                libraryId,
                seriesId,
                chapterId,
                work: prepared.work,
              },
              {
                libraryId: candidate.book.libraryId,
                seriesId: candidate.book.seriesId,
                chapterId: candidate.book.chapterId,
                work: candidate.work,
              },
            ),
        );
        if (chapterIdentityMatches.length === 1) return chapterIdentityMatches[0]!.book;
      }

      const seriesChapterMatches = seriesChapterBucket.filter((candidate) =>
        matchesIndexedCatalogWork(prepared, candidate, sameOrRotatedNamespace),
      );
      if (seriesChapterMatches.length === 1) return seriesChapterMatches[0]!.book;
    }
  }

  return null;
}

function findPortableWorkCatalogBook(
  prepared: PreparedBackupEntry,
  catalogIndex: CatalogLookupIndex,
  unmatchedWorkKeyCounts: ReadonlyMap<string, number>,
  claimedWorkTargetIds: ReadonlySet<string>,
): CatalogNotesBook | null {
  if (catalogIndex.count === 0 || !prepared.hasPortableMetadata) return null;
  const { seriesId, chapterId, work, workKey, normalizedFileName } = prepared;
  const hasIsbn = work.isbn !== null;
  const duplicateBackupWork =
    !hasIsbn && workKey !== null && (unmatchedWorkKeyCounts.get(workKey) ?? 0) > 1;

  const isbnCandidates = hasIsbn ? catalogIndex.byIsbn.get(work.isbn) : undefined;
  const secondaryCandidates = work.title
    ? catalogIndex.byTitle.get(work.title)
    : work.series
      ? catalogIndex.byEmptyTitleSeries.get(work.series)
      : undefined;
  const candidates = mergeCatalogCandidateBuckets(isbnCandidates, secondaryCandidates);
  if (candidates.length === 0) return null;

  const workMatches: IndexedCatalogBook[] = [];
  for (const candidate of candidates) {
    if (claimedWorkTargetIds.has(candidate.book.id)) continue;
    if (hasConflictingNormalizedWorkChapterKeys(work.chapterKey, candidate.work.chapterKey)) {
      continue;
    }
    if (hasSameNormalizedWorkIdentity(work, candidate.work)) {
      workMatches.push(candidate);
    }
  }
  if (workMatches.length === 1 && !duplicateBackupWork) {
    return workMatches[0]!.book;
  }
  if (workMatches.length >= 1) {
    if (normalizedFileName) {
      const narrowedByFileName = workMatches.filter(
        (candidate) => candidate.normalizedFileName === normalizedFileName,
      );
      if (narrowedByFileName.length === 1 && !duplicateBackupWork) {
        return narrowedByFileName[0]!.book;
      }
    }
    if (chapterId !== null) {
      const narrowedByChapter = workMatches.filter(
        (candidate) => candidate.book.chapterId === chapterId,
      );
      if (narrowedByChapter.length === 1) return narrowedByChapter[0]!.book;
    }
    if (seriesId !== null && !duplicateBackupWork) {
      const narrowedBySeries = workMatches.filter(
        (candidate) => candidate.book.seriesId === seriesId,
      );
      if (narrowedBySeries.length === 1) return narrowedBySeries[0]!.book;
    }
  }
  return null;
}

export function remapReadingNotesBackupForCatalog(
  backup: ReadingNotesBackup,
  serverId: string,
  catalogBooks: readonly CatalogNotesBook[],
  options?: RemapReadingNotesBackupOptions,
): RemappedReadingNotesBackupResult {
  const stageUnmatchedBooks = options?.stageUnmatchedBooks ?? true;
  const allowLocalCoordinateFallback = options?.allowLocalCoordinateFallback ?? false;
  const bookIdPrefix = `${serverId}:`;
  const scopedCatalogBooks = catalogBooks.filter(
    (candidate) => !candidate.id.includes(':') || candidate.id.startsWith(bookIdPrefix),
  );
  const catalogIndex = buildCatalogLookupIndex(scopedCatalogBooks);
  const catalogIds = new Set(scopedCatalogBooks.map((candidate) => candidate.id));
  const occupiedIds = new Set(catalogIds);

  const preparedEntries = backup.books.map(prepareBackupEntry);
  const coordinateMatched = new Map<PreparedBackupEntry, CatalogNotesBook>();
  const unmatchedWorkKeyCounts = new Map<string, number>();
  for (const prepared of preparedEntries) {
    const matched = findCoordinateCatalogBook(
      prepared,
      serverId,
      catalogIndex,
      stageUnmatchedBooks,
      allowLocalCoordinateFallback,
    );
    if (matched) {
      coordinateMatched.set(prepared, matched);
      continue;
    }
    if (prepared.work.isbn === null && prepared.workKey !== null) {
      unmatchedWorkKeyCounts.set(
        prepared.workKey,
        (unmatchedWorkKeyCounts.get(prepared.workKey) ?? 0) + 1,
      );
    }
  }

  const claimedWorkTargetIds = new Set<string>(
    [...coordinateMatched.values()].map((candidate) => candidate.id),
  );
  const byTargetId = new Map<string, ReadingNotesBookBackup>();
  const stagedBooks: ReadingNotesBookBackup[] = [];
  const matchedTargetIds = new Set<string>();
  const stagedTargetIds = new Set<string>();
  let skippedBookCount = 0;

  for (const prepared of preparedEntries) {
    const { entry, parsedCoords } = prepared;
    let matched = coordinateMatched.get(prepared) ?? null;
    if (!matched) {
      matched = findPortableWorkCatalogBook(
        prepared,
        catalogIndex,
        unmatchedWorkKeyCounts,
        claimedWorkTargetIds,
      );
      if (matched) {
        claimedWorkTargetIds.add(matched.id);
      }
    }
    if (matched) {
      matchedTargetIds.add(matched.id);
      const remappedEntry: ReadingNotesBookBackup = {
        bookId: matched.id,
        title: matched.title || entry.title,
        author: matched.author ?? entry.author,
        series: matched.series ?? entry.series,
        ...mergePortableBookFields(optionalPortableBookFields(matched), entry),
        ...(entry.readingState ? { readingState: entry.readingState } : {}),
        bookmarks: entry.bookmarks,
        annotations: entry.annotations,
      };
      const existing = byTargetId.get(matched.id);
      const mergedReadingState = mergePortableReadingState(
        existing?.readingState,
        remappedEntry.readingState,
      );
      byTargetId.set(
        matched.id,
        existing
          ? {
              ...remappedEntry,
              ...(mergedReadingState ? { readingState: mergedReadingState } : {}),
              bookmarks: mergeBookmarks(existing.bookmarks, remappedEntry.bookmarks),
              annotations: mergeAnnotations(existing.annotations, remappedEntry.annotations),
            }
          : remappedEntry,
      );
      continue;
    }

    const stagedSourceBookId = stageUnmatchedBooks
      ? resolveStageableSourceBookId(entry, serverId, parsedCoords)
      : null;
    const stagedTargetId = stageUnmatchedBooks
      ? resolveStageableBookTargetId(entry, serverId, catalogIds, occupiedIds, parsedCoords)
      : null;
    if (!stagedTargetId || !stagedSourceBookId) {
      skippedBookCount += 1;
      continue;
    }

    stagedTargetIds.add(stagedTargetId);
    const inferredCoords = parsedCoords
      ? optionalPortableBookFields({
          seriesId: parsedCoords.seriesId,
          chapterId: parsedCoords.chapterId,
          fileId: parsedCoords.fileId ?? undefined,
        })
      : {};
    const trimmedTitle = entry.title.trim();
    const stagedPortableFields = mergePortableBookFields(
      optionalPortableBookFields(entry),
      inferredCoords,
    );
    const stagedEntry: ReadingNotesBookBackup = {
      bookId: stagedTargetId,
      title: trimmedTitle && trimmedTitle !== entry.bookId.trim() ? entry.title : stagedTargetId,
      author: entry.author,
      series: entry.series,
      ...stagedPortableFields,
      ...(entry.readingState ? { readingState: entry.readingState } : {}),
      bookmarks: entry.bookmarks,
      annotations: entry.annotations,
    };
    stagedBooks.push({
      bookId: stagedSourceBookId,
      title:
        trimmedTitle && trimmedTitle !== entry.bookId.trim() ? entry.title : stagedSourceBookId,
      author: entry.author,
      series: entry.series,
      ...stagedPortableFields,
      ...(entry.readingState ? { readingState: entry.readingState } : {}),
      bookmarks: entry.bookmarks,
      annotations: entry.annotations,
    });
    const existing = byTargetId.get(stagedTargetId);
    const mergedReadingState = mergePortableReadingState(
      existing?.readingState,
      stagedEntry.readingState,
    );
    byTargetId.set(
      stagedTargetId,
      existing
        ? {
            bookId: stagedTargetId,
            title: existing.title !== stagedTargetId ? existing.title : stagedEntry.title,
            author: existing.author ?? stagedEntry.author,
            series: existing.series ?? stagedEntry.series,
            ...mergePortableBookFields(existing, stagedEntry),
            ...(mergedReadingState ? { readingState: mergedReadingState } : {}),
            bookmarks: mergeBookmarks(existing.bookmarks, stagedEntry.bookmarks),
            annotations: mergeAnnotations(existing.annotations, stagedEntry.annotations),
          }
        : stagedEntry,
    );
  }

  return {
    backup: {
      ...backup,
      books: [...byTargetId.values()],
    },
    stagedBooks,
    matchedBookCount: matchedTargetIds.size,
    stagedBookCount: stagedTargetIds.size,
    skippedBookCount,
  };
}

export function filterReadingNotesBackupForServer(
  backup: ReadingNotesBackup,
  serverId: string,
  catalogBooks?: readonly CatalogNotesBook[],
  options?: RemapReadingNotesBackupOptions,
): ReadingNotesBackup {
  if (catalogBooks !== undefined) {
    return remapReadingNotesBackupForCatalog(backup, serverId, catalogBooks, options).backup;
  }
  const bookIdPrefix = `${serverId}:`;
  return {
    ...backup,
    books: backup.books.filter((book) => book.bookId.startsWith(bookIdPrefix)),
  };
}

function normalizeServerUrls(baseUrl: string): { normalizedUrl: string; normalizedOrigin: string } {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return {
      normalizedUrl: url.href.replace(/\/+$/, ''),
      normalizedOrigin: url.origin.toLowerCase(),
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

export async function createReadingNotesServerFingerprint(
  baseUrl: string,
  identity?: { accountKey?: string | null | undefined; libraryFingerprint?: string | undefined },
): Promise<string> {
  const { normalizedUrl } = normalizeServerUrls(baseUrl);
  const accountKey = identity?.accountKey?.trim() ?? '';
  const identityValue = accountKey ? `account\0${accountKey}` : `url\0${normalizedUrl}`;
  return sha256Hex(identityValue);
}

export async function createReadingNotesServerBinding(
  baseUrl: string,
  identity?: { accountKey?: string | null | undefined; libraryFingerprint?: string | undefined },
): Promise<ReadingNotesServerBinding> {
  const { normalizedUrl, normalizedOrigin } = normalizeServerUrls(baseUrl);
  const accountKey = identity?.accountKey?.trim() ?? '';
  const originFingerprint = await sha256Hex(`origin\0${normalizedOrigin}`);
  if (accountKey) {
    const accountFingerprint = await sha256Hex(`account\0${accountKey}`);
    return {
      serverFingerprint: accountFingerprint,
      accountFingerprint,
      originFingerprint,
    };
  }
  const serverFingerprint = await sha256Hex(`url\0${normalizedUrl}`);
  return {
    serverFingerprint,
    originFingerprint,
  };
}

export async function isStartupRecoveryReadingNotesBackup(
  backup: Pick<
    ReadingNotesBackup,
    'serverFingerprint' | 'accountFingerprint' | 'originFingerprint'
  >,
): Promise<boolean> {
  if (backup.accountFingerprint) {
    return false;
  }
  const [recoveryUrlHash, recoveryOriginHash] = await Promise.all([
    sha256Hex(`url\0${STARTUP_RECOVERY_ORIGIN}`),
    sha256Hex(`origin\0${STARTUP_RECOVERY_ORIGIN}`),
  ]);
  return (
    backup.serverFingerprint === recoveryUrlHash || backup.originFingerprint === recoveryOriginHash
  );
}

export async function isCompatibleReadingNotesBackupServer(
  backup: Pick<
    ReadingNotesBackup,
    'serverFingerprint' | 'accountFingerprint' | 'originFingerprint'
  >,
  baseUrl: string,
  identity?: { accountKey?: string | null | undefined; libraryFingerprint?: string | undefined },
): Promise<boolean> {
  const { normalizedUrl, normalizedOrigin } = normalizeServerUrls(baseUrl);
  const accountKey = identity?.accountKey?.trim() ?? '';
  const libraryFingerprint = identity?.libraryFingerprint?.trim() ?? '';

  const currentAccountHash = accountKey ? await sha256Hex(`account\0${accountKey}`) : null;
  if (backup.accountFingerprint && currentAccountHash) {
    return backup.accountFingerprint === currentAccountHash;
  }

  const acceptable = new Set<string>([
    await sha256Hex(`url\0${normalizedUrl}`),
    await sha256Hex(`url\0${normalizedOrigin}`),
    await sha256Hex(`origin\0${normalizedOrigin}`),
  ]);
  if (currentAccountHash) {
    acceptable.add(currentAccountHash);
  }
  if (accountKey || libraryFingerprint) {
    acceptable.add(
      await sha256Hex(
        `account-libraries\0${identity?.accountKey ?? ''}\0${identity?.libraryFingerprint ?? ''}`,
      ),
    );
  }

  const backupCandidates = [
    backup.serverFingerprint,
    backup.accountFingerprint,
    backup.originFingerprint,
  ].filter((item): item is string => typeof item === 'string' && item.length > 0);
  return backupCandidates.some((candidate) => acceptable.has(candidate));
}

export function isStrictlyNewerTimestamp(candidate: string, baseline: string): boolean {
  const candidateTime = Date.parse(candidate);
  const baselineTime = Date.parse(baseline);
  if (Number.isFinite(candidateTime) && Number.isFinite(baselineTime)) {
    return candidateTime > baselineTime;
  }
  return candidate > baseline;
}

function capBookmarks(items: StoredReaderLocation[]): StoredReaderLocation[] {
  const sortedNewestFirst = [...items].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  if (sortedNewestFirst.length <= MAX_BOOKMARKS) return sortedNewestFirst;
  const prioritized = [...sortedNewestFirst].sort((a, b) => {
    const customDiff = Number(hasCustomBookmarkLabel(b)) - Number(hasCustomBookmarkLabel(a));
    if (customDiff !== 0) return customDiff;
    const timeB = b.updatedAt ?? b.savedAt;
    const timeA = a.updatedAt ?? a.savedAt;
    if (isStrictlyNewerTimestamp(timeB, timeA)) return 1;
    if (isStrictlyNewerTimestamp(timeA, timeB)) return -1;
    return b.savedAt.localeCompare(a.savedAt);
  });
  return prioritized.slice(0, MAX_BOOKMARKS).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

function capAnnotations(items: StoredAnnotation[]): StoredAnnotation[] {
  const sortedChronological = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (sortedChronological.length <= MAX_ANNOTATIONS) return sortedChronological;
  const prioritized = [...sortedChronological].sort((a, b) => {
    const noteDiff = Number(b.note.trim().length > 0) - Number(a.note.trim().length > 0);
    if (noteDiff !== 0) return noteDiff;
    const timeB = b.updatedAt ?? b.createdAt;
    const timeA = a.updatedAt ?? a.createdAt;
    if (isStrictlyNewerTimestamp(timeB, timeA)) return 1;
    if (isStrictlyNewerTimestamp(timeA, timeB)) return -1;
    return b.createdAt.localeCompare(a.createdAt);
  });
  return prioritized
    .slice(0, MAX_ANNOTATIONS)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
    const existingTime = previous.updatedAt ?? previous.savedAt;
    const incomingTime = item.updatedAt ?? item.savedAt;
    const incomingNewer = isStrictlyNewerTimestamp(incomingTime, existingTime);
    const existingChapter = normalizeBookmarkChapter(previous.chapter);
    const incomingChapter = normalizeBookmarkChapter(item.chapter);
    const existingExcerpt = normalizeBookmarkExcerpt(previous.excerpt);
    const incomingExcerpt = normalizeBookmarkExcerpt(item.excerpt);
    if (incomingNewer) {
      const updatedAt = item.updatedAt ?? previous.updatedAt;
      const chapter = incomingChapter ?? existingChapter;
      const excerpt = incomingExcerpt ?? existingExcerpt;
      merged.set(item.id, {
        id: previous.id,
        cfi: item.cfi || previous.cfi,
        href: item.href || previous.href,
        percentage: item.percentage,
        label: item.label,
        savedAt: previous.savedAt,
        ...(updatedAt ? { updatedAt } : {}),
        ...(chapter ? { chapter } : {}),
        ...(excerpt ? { excerpt } : {}),
      });
    } else if ((!existingChapter && incomingChapter) || (!existingExcerpt && incomingExcerpt)) {
      const chapter = existingChapter ?? incomingChapter;
      const excerpt = existingExcerpt ?? incomingExcerpt;
      const label =
        !hasCustomBookmarkLabel(previous) && chapter
          ? locationLabel(previous.percentage, previous.href, 'current page', chapter)
          : previous.label;
      merged.set(item.id, {
        ...previous,
        label,
        ...(chapter ? { chapter } : {}),
        ...(excerpt ? { excerpt } : {}),
      });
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
    const existingTime = previous.updatedAt ?? previous.createdAt;
    const incomingTime = item.updatedAt ?? item.createdAt;
    const incomingNewer = isStrictlyNewerTimestamp(incomingTime, existingTime);
    const note = incomingNewer
      ? item.updatedAt || item.note.trim()
        ? item.note
        : previous.note
      : previous.note.trim()
        ? previous.note
        : item.note;
    const updatedAt = incomingNewer
      ? (item.updatedAt ?? previous.updatedAt)
      : (previous.updatedAt ?? item.updatedAt);
    const href = incomingNewer ? (item.href ?? previous.href) : (previous.href ?? item.href);
    const chapter = incomingNewer
      ? (item.chapter ?? previous.chapter)
      : (previous.chapter ?? item.chapter);
    const percentage = incomingNewer
      ? (item.percentage ?? previous.percentage)
      : (previous.percentage ?? item.percentage);
    byCfi.set(item.cfi, {
      id: previous.id,
      cfi: previous.cfi,
      excerpt: previous.excerpt || item.excerpt,
      note,
      createdAt: previous.createdAt,
      ...(updatedAt ? { updatedAt } : {}),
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
    left.savedAt === right.savedAt &&
    left.updatedAt === right.updatedAt &&
    left.chapter === right.chapter &&
    left.excerpt === right.excerpt
  );
}

function isSameAnnotationRecord(left: StoredAnnotation, right: StoredAnnotation): boolean {
  return (
    left.id === right.id &&
    left.cfi === right.cfi &&
    left.excerpt === right.excerpt &&
    left.note === right.note &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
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
    const currentMeta = parseNoteMeta(existingMetaRaw);
    const portableFields = mergePortableBookFields(
      optionalPortableBookFields(currentMeta ?? {}),
      optionalPortableBookFields(book),
    );
    const meta = {
      title: currentMeta?.title ?? book.title,
      author: currentMeta?.author ?? book.author,
      series: currentMeta?.series ?? book.series,
      ...portableFields,
    };
    if (
      (meta.title && meta.title !== book.bookId) ||
      meta.author ||
      meta.series ||
      Object.keys(portableFields).length > 0
    ) {
      const serializedMeta = JSON.stringify(meta);
      const metaUnchanged =
        serializedMeta === existingMetaRaw ||
        (currentMeta !== null &&
          currentMeta.title === meta.title &&
          currentMeta.author === meta.author &&
          currentMeta.series === meta.series &&
          currentMeta.chapterKey === meta.chapterKey &&
          currentMeta.fileName === meta.fileName &&
          currentMeta.libraryId === meta.libraryId &&
          currentMeta.seriesId === meta.seriesId &&
          currentMeta.chapterId === meta.chapterId &&
          currentMeta.fileId === meta.fileId);
      if (!metaUnchanged) {
        updates.set(noteMetaKey, serializedMeta);
      }
    }
  }
  return { updates, restoredBookCount };
}

export function libraryReadingNotesMarkdown(
  books: readonly ReadingNotesBookBackup[],
  options: LibraryReadingNotesMarkdownOptions = {},
): string {
  const heading = options.heading?.replace(/\s+/g, ' ').trim() || 'Reading notes';
  const bookmarksHeading = options.bookmarksHeading?.replace(/\s+/g, ' ').trim() || 'Bookmarks';
  const defaultChapter = options.defaultChapter?.replace(/\s+/g, ' ').trim() || 'Highlights';
  const lines: string[] = [`# ${heading}`, ''];

  const nonEmptyBooks = [...books]
    .filter((book) => book.bookmarks.length > 0 || book.annotations.length > 0)
    .sort((a, b) => a.title.localeCompare(b.title) || a.bookId.localeCompare(b.bookId));

  nonEmptyBooks.forEach((book, bookIndex) => {
    if (bookIndex > 0) {
      lines.push('---', '');
    }
    const cleanTitle = book.title.replace(/\s+/g, ' ').trim() || book.bookId;
    lines.push(`## ${cleanTitle}`, '');

    const bylineParts = [book.author?.trim(), book.series?.trim()].filter((part): part is string =>
      Boolean(part),
    );
    if (bylineParts.length > 0) {
      lines.push(`*${bylineParts.join(' · ')}*`, '');
    }

    if (book.bookmarks.length > 0) {
      lines.push(`### ${bookmarksHeading}`, '');
      const sortedBookmarks = [...book.bookmarks].sort(
        (a, b) => a.percentage - b.percentage || a.savedAt.localeCompare(b.savedAt),
      );
      for (const item of sortedBookmarks) {
        const chapter = normalizeBookmarkChapter(item.chapter);
        const rawLabel =
          !hasCustomBookmarkLabel(item) && chapter
            ? locationLabel(item.percentage, item.href, 'current page', chapter)
            : item.label;
        const cleanLabel = rawLabel.replace(/\s+/g, ' ').trim();
        const metaParts: string[] = [];
        if (chapter && !cleanLabel.toLowerCase().includes(chapter.toLowerCase())) {
          metaParts.push(chapter);
        }
        const progress = formatAnnotationPercentage(item.percentage);
        if (progress && !cleanLabel.includes(progress)) {
          metaParts.push(progress);
        }
        const dateLabel = formatAnnotationDate(item.updatedAt ?? item.savedAt, options.locale);
        if (dateLabel) metaParts.push(dateLabel);
        lines.push(
          metaParts.length > 0
            ? `- **${cleanLabel}** *(${metaParts.join(' · ')})*`
            : `- **${cleanLabel}**`,
        );
        const cleanExcerpt = normalizeBookmarkExcerpt(item.excerpt);
        if (cleanExcerpt) {
          lines.push(`  > ${cleanExcerpt}`);
        }
      }
      lines.push('');
    }

    if (book.annotations.length > 0) {
      const sortedAnnotations = sortAnnotationsForExport(book.annotations);
      let activeChapter: string | null = null;
      for (const annotation of sortedAnnotations) {
        const chapterHeading =
          annotation.chapter?.replace(/\s+/g, ' ').trim() || defaultChapter || 'Highlights';
        if (chapterHeading !== activeChapter) {
          lines.push(`### ${chapterHeading}`, '');
          activeChapter = chapterHeading;
        }
        const metaParts: string[] = [];
        const progress = formatAnnotationPercentage(annotation.percentage);
        if (progress) metaParts.push(progress);
        const dateLabel = formatAnnotationDate(
          annotation.updatedAt ?? annotation.createdAt,
          options.locale,
        );
        if (dateLabel) metaParts.push(dateLabel);
        if (metaParts.length > 0) {
          lines.push(`*${metaParts.join(' · ')}*`);
        }
        lines.push(`> ${annotation.excerpt.replace(/\s+/g, ' ').trim()}`);
        if (annotation.note.trim()) {
          lines.push('', annotation.note.trim());
        }
        lines.push('');
      }
    }
  });

  return `${lines.join('\n').trimEnd()}\n`;
}

export function createNotesExportFileName(
  extension: 'json' | 'md',
  now: Date = new Date(),
): string {
  return `turnleaf-reading-notes-${now.toISOString().slice(0, 10)}.${extension}`;
}

export function hasPotentialServerNotesBooks(
  backup: ReadingNotesBackup,
  serverId: string,
): boolean {
  return backup.books.some((entry) => {
    if (entry.bookId.startsWith(`${serverId}:`)) return true;
    const parsed = parseBookIdCoordinates(entry.bookId);
    if (
      parsed &&
      isLocalTurnleafNamespace(parsed.namespace) &&
      isLocalTurnleafNamespace(serverId)
    ) {
      return true;
    }
    return hasPortableWorkMetadata(entry);
  });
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
