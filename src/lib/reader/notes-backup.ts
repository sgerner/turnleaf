import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { t } from '../i18n/index.svelte';
import {
  clampAnnotationPercentage,
  normalizeAnnotationLocationMetadata,
  parseAnnotations,
  type AnnotationLocationMetadata,
  type StoredAnnotation,
} from './annotation-storage';
import { parseBookmarks, type StoredReaderLocation } from './bookmarks';

export const BOOKMARKS_PREFERENCE_PREFIX = 'readerBookmarks:';
export const ANNOTATIONS_PREFERENCE_PREFIX = 'readerAnnotations:';
export const NOTE_META_PREFERENCE_PREFIX = 'readerNoteMeta:';
export const SALVAGED_NOTES_RECOVERY_FILE = 'salvaged-reading-notes-recovery.json';
export const SALVAGED_NOTES_RECOVERY_STORAGE_KEY = 'turnleaf_salvaged_notes_recovery_v1';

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
  version: 1;
  exportedAt: string;
  books: ReadingNotesBookBackup[];
}

export interface ExportDocumentResult {
  ok: boolean;
  message: string;
  fallbackText: string;
}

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

function parseNoteMeta(raw: string | undefined): Omit<BookNoteMetadata, 'id'> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.title !== 'string' || !record.title.trim()) return null;
    return {
      title: record.title.trim(),
      author: typeof record.author === 'string' && record.author.trim() ? record.author : null,
      series: typeof record.series === 'string' && record.series.trim() ? record.series : null,
    };
  } catch {
    return null;
  }
}

function getPrefValue(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  key: string,
): string | undefined {
  if (preferences instanceof Map) {
    return (preferences as ReadonlyMap<string, string>).get(key);
  }
  const value = (preferences as Record<string, string>)[key];
  return typeof value === 'string' ? value : undefined;
}

function prefEntries(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
): Iterable<[string, string]> {
  if (preferences instanceof Map) {
    return (preferences as ReadonlyMap<string, string>).entries();
  }
  return Object.entries(preferences).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
}

export function hasSavedNotesInPreferences(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  bookId: string,
): boolean {
  const bookmarks = parseBookmarks(
    getPrefValue(preferences, bookmarksPreferenceKey(bookId)) ?? null,
  );
  if (bookmarks.length > 0) return true;
  const annotations = parseAnnotations(
    getPrefValue(preferences, annotationsPreferenceKey(bookId)) ?? null,
  );
  return annotations.length > 0;
}

export function bookIdsWithSavedNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
): Set<string> {
  const candidateIds = new Set<string>();
  for (const [key] of prefEntries(preferences)) {
    if (key.startsWith(BOOKMARKS_PREFERENCE_PREFIX)) {
      const id = key.slice(BOOKMARKS_PREFERENCE_PREFIX.length);
      if (id) candidateIds.add(id);
    } else if (key.startsWith(ANNOTATIONS_PREFERENCE_PREFIX)) {
      const id = key.slice(ANNOTATIONS_PREFERENCE_PREFIX.length);
      if (id) candidateIds.add(id);
    }
  }
  const retained = new Set<string>();
  for (const id of candidateIds) {
    if (hasSavedNotesInPreferences(preferences, id)) {
      retained.add(id);
    }
  }
  return retained;
}

export function collectLibraryReadingNotes(
  preferences: ReadonlyMap<string, string> | Record<string, string>,
  knownBooks: readonly BookNoteMetadata[],
): ReadingNotesBookBackup[] {
  const metadataById = new Map<string, BookNoteMetadata>();
  for (const book of knownBooks) {
    metadataById.set(book.id, book);
  }

  const ids = bookIdsWithSavedNotes(preferences);
  const items: ReadingNotesBookBackup[] = [];
  for (const bookId of ids) {
    const bookmarks = parseBookmarks(
      getPrefValue(preferences, bookmarksPreferenceKey(bookId)) ?? null,
    );
    const annotations = parseAnnotations(
      getPrefValue(preferences, annotationsPreferenceKey(bookId)) ?? null,
    );
    if (bookmarks.length === 0 && annotations.length === 0) continue;
    const known = metadataById.get(bookId);
    const savedMeta = parseNoteMeta(getPrefValue(preferences, noteMetaPreferenceKey(bookId)));
    items.push({
      bookId,
      title: known?.title || savedMeta?.title || bookId,
      author: known?.author ?? savedMeta?.author ?? null,
      series: known?.series ?? savedMeta?.series ?? null,
      bookmarks,
      annotations,
    });
  }

  return items.sort((a, b) => a.title.localeCompare(b.title) || a.bookId.localeCompare(b.bookId));
}

function formatAnnotationBackupHeading(annotation: StoredAnnotation): string {
  const details: string[] = [];
  if (annotation.chapter) details.push(annotation.chapter);
  if (typeof annotation.percentage === 'number' && Number.isFinite(annotation.percentage)) {
    details.push(`${Math.round(clampAnnotationPercentage(annotation.percentage) * 100)}%`);
  }
  details.push(annotation.createdAt);
  return details.join(' · ');
}

export function bookReadingNotesMarkdown(
  title: string,
  bookmarks: readonly StoredReaderLocation[],
  annotations: readonly StoredAnnotation[],
  metadata?: { author?: string | null; series?: string | null },
): string {
  const lines = [`# Reading notes for ${title}`, ''];
  if (metadata?.author) lines.push(`Author: ${metadata.author}`);
  if (metadata?.series) lines.push(`Series: ${metadata.series}`);
  if (metadata?.author || metadata?.series) lines.push('');

  if (bookmarks.length > 0) {
    lines.push('## Bookmarks', '');
    for (const bookmark of bookmarks) {
      const percent = Math.round(Math.max(0, Math.min(1, bookmark.percentage)) * 100);
      const label = bookmark.label.replaceAll('\n', ' ').trim() || `${percent}%`;
      lines.push(`- **${label}** (${percent}% · ${bookmark.savedAt}) — \`${bookmark.cfi}\``);
    }
    lines.push('');
  }

  if (annotations.length > 0) {
    lines.push('## Highlights and notes', '');
    for (const annotation of annotations) {
      lines.push(
        `### ${formatAnnotationBackupHeading(annotation)}`,
        '',
        `> ${annotation.excerpt.replaceAll('\n', ' ')}`,
        '',
      );
      if (annotation.note) lines.push(annotation.note, '');
    }
  }

  if (bookmarks.length === 0 && annotations.length === 0) {
    lines.push('No saved bookmarks or highlights.', '');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function serializeReadingNotesBackup(
  books: readonly ReadingNotesBookBackup[],
  exportedAt = new Date().toISOString(),
): string {
  const payload: ReadingNotesBackup = {
    format: 'turnleaf-reading-notes',
    version: 1,
    exportedAt,
    books: [...books],
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function readingNotesBackupMarkdown(
  books: readonly ReadingNotesBookBackup[],
  exportedAt = new Date().toISOString(),
): string {
  const lines = ['# Turnleaf Reading Notes', '', `Exported: ${exportedAt}`, ''];
  if (books.length === 0) {
    lines.push('No saved bookmarks or highlights.', '');
    return `${lines.join('\n').trim()}\n`;
  }

  for (const book of books) {
    lines.push(`## ${book.title}`, '');
    if (book.author) lines.push(`Author: ${book.author}`);
    if (book.series) lines.push(`Series: ${book.series}`);
    if (book.author || book.series) lines.push('');

    if (book.bookmarks.length > 0) {
      lines.push('### Bookmarks', '');
      for (const bookmark of book.bookmarks) {
        const percent = Math.round(Math.max(0, Math.min(1, bookmark.percentage)) * 100);
        const label = bookmark.label.replaceAll('\n', ' ').trim() || `${percent}%`;
        lines.push(`- **${label}** (${percent}% · ${bookmark.savedAt}) — \`${bookmark.cfi}\``);
      }
      lines.push('');
    }

    if (book.annotations.length > 0) {
      lines.push('### Highlights and notes', '');
      for (const annotation of book.annotations) {
        lines.push(
          `#### ${formatAnnotationBackupHeading(annotation)}`,
          '',
          `> ${annotation.excerpt.replaceAll('\n', ' ')}`,
          '',
        );
        if (annotation.note) lines.push(annotation.note, '');
      }
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

export function parseReadingNotesBackup(raw: string): ReadingNotesBackup {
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
  if (root.format !== 'turnleaf-reading-notes' || root.version !== 1) {
    throw new Error(t('notesBackup.error.unsupportedFormat'));
  }
  if (!Array.isArray(root.books)) {
    throw new Error(t('notesBackup.error.missingBooks'));
  }

  const byId = new Map<string, ReadingNotesBookBackup>();
  for (const item of root.books) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(t('notesBackup.error.invalidBookEntry'));
    }
    const entry = item as Record<string, unknown>;
    if (!isValidBookId(entry.bookId)) {
      throw new Error(t('notesBackup.error.invalidBookId'));
    }
    const bookId = entry.bookId.trim();
    if (entry.bookmarks !== undefined && !Array.isArray(entry.bookmarks)) {
      throw new Error(t('notesBackup.error.bookmarksNotArray', { bookId }));
    }
    if (entry.annotations !== undefined && !Array.isArray(entry.annotations)) {
      throw new Error(t('notesBackup.error.annotationsNotArray', { bookId }));
    }

    const bookmarks = parseBookmarks(JSON.stringify(entry.bookmarks ?? []));
    const annotations = parseAnnotations(JSON.stringify(entry.annotations ?? []));
    if (bookmarks.length === 0 && annotations.length === 0) continue;

    const title =
      typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : bookId;
    const author =
      typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : null;
    const series =
      typeof entry.series === 'string' && entry.series.trim() ? entry.series.trim() : null;

    const existing = byId.get(bookId);
    if (existing) {
      byId.set(bookId, {
        bookId,
        title: existing.title !== bookId ? existing.title : title,
        author: existing.author ?? author,
        series: existing.series ?? series,
        bookmarks: mergeBookmarks(existing.bookmarks, bookmarks),
        annotations: mergeAnnotations(existing.annotations, annotations),
      });
    } else {
      byId.set(bookId, {
        bookId,
        title,
        author,
        series,
        bookmarks,
        annotations,
      });
    }
  }

  return {
    format: 'turnleaf-reading-notes',
    version: 1,
    exportedAt:
      typeof root.exportedAt === 'string' && root.exportedAt.trim()
        ? root.exportedAt
        : new Date().toISOString(),
    books: [...byId.values()],
  };
}

export function mergeBookmarks(
  existing: readonly StoredReaderLocation[],
  incoming: readonly StoredReaderLocation[],
): StoredReaderLocation[] {
  const merged = new Map<string, StoredReaderLocation>();
  for (const item of incoming) merged.set(item.id, item);
  for (const item of existing) {
    if (!merged.has(item.id)) merged.set(item.id, item);
  }
  return [...merged.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export function mergeAnnotations(
  existing: readonly StoredAnnotation[],
  incoming: readonly StoredAnnotation[],
): StoredAnnotation[] {
  const byCfi = new Map<string, StoredAnnotation>();
  for (const item of existing) byCfi.set(item.cfi, item);
  for (const item of incoming) {
    const prev = byCfi.get(item.cfi);
    if (!prev) {
      byCfi.set(item.cfi, item);
      continue;
    }
    const prevHasNote = prev.note.trim().length > 0;
    const itemHasNote = item.note.trim().length > 0;
    const incomingNewerOrEqual = item.createdAt >= prev.createdAt;
    const primary = incomingNewerOrEqual ? item : prev;
    const secondary = incomingNewerOrEqual ? prev : item;
    const note = itemHasNote && prevHasNote ? primary.note : itemHasNote ? item.note : prev.note;
    const mergedMeta: AnnotationLocationMetadata = {
      ...normalizeAnnotationLocationMetadata(secondary),
      ...normalizeAnnotationLocationMetadata(primary),
    };
    byCfi.set(item.cfi, {
      id: primary.id,
      cfi: primary.cfi,
      excerpt: primary.excerpt,
      note,
      createdAt: primary.createdAt,
      ...mergedMeta,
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
    const currentAnnotations = parseAnnotations(
      getPrefValue(existingPreferences, annotationsPreferenceKey(book.bookId)) ?? null,
    );
    const nextBookmarks = mergeBookmarks(currentBookmarks, book.bookmarks);
    const nextAnnotations = mergeAnnotations(currentAnnotations, book.annotations);
    if (nextBookmarks.length === 0 && nextAnnotations.length === 0) continue;

    restoredBookCount += 1;
    if (nextBookmarks.length > 0) {
      updates.set(bookmarksPreferenceKey(book.bookId), JSON.stringify(nextBookmarks));
    }
    if (nextAnnotations.length > 0) {
      updates.set(annotationsPreferenceKey(book.bookId), JSON.stringify(nextAnnotations));
    }
    if ((book.title && book.title !== book.bookId) || book.author || book.series) {
      updates.set(
        noteMetaPreferenceKey(book.bookId),
        JSON.stringify({
          title: book.title || book.bookId,
          author: book.author,
          series: book.series,
        }),
      );
    }
  }

  return { updates, restoredBookCount };
}

export function safeExportSlug(title: string): string {
  return title.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'book';
}

export async function copyTextWithExecFallback(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }

  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }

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

export async function exportTextDocument(options: {
  filename: string;
  content: string;
  mimeType: string;
  copy?: boolean;
  copiedLabel?: string;
}): Promise<ExportDocumentResult> {
  const {
    filename,
    content,
    mimeType,
    copy = false,
    copiedLabel = t('notesBackup.copiedToClipboard'),
  } = options;

  if (copy) {
    const copied = await copyTextWithExecFallback(content);
    if (copied) {
      return { ok: true, message: copiedLabel, fallbackText: '' };
    }
    return {
      ok: false,
      message: t('notesBackup.clipboardUnavailable'),
      fallbackText: content,
    };
  }

  try {
    if (Capacitor.isNativePlatform()) {
      await Filesystem.writeFile({
        path: filename,
        data: content,
        directory: Directory.Documents,
        encoding: Encoding.UTF8,
      });
      return {
        ok: true,
        message: t('reader.annotations.savedToDocuments', { filename }),
        fallbackText: '',
      };
    }

    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return {
      ok: true,
      message: t('notesBackup.downloadedFile', { filename }),
      fallbackText: '',
    };
  } catch {
    const copied = await copyTextWithExecFallback(content);
    return {
      ok: false,
      message: copied
        ? t('notesBackup.documentsFailedCopied')
        : t('notesBackup.documentsFailedFallback'),
      fallbackText: content,
    };
  }
}

export function mergeReadingNotesBookBackups(
  existing: readonly ReadingNotesBookBackup[],
  incoming: readonly ReadingNotesBookBackup[],
): ReadingNotesBookBackup[] {
  const byId = new Map<string, ReadingNotesBookBackup>();
  for (const item of existing) {
    if (item.bookmarks.length === 0 && item.annotations.length === 0) continue;
    byId.set(item.bookId, {
      ...item,
      bookmarks: [...item.bookmarks],
      annotations: [...item.annotations],
    });
  }
  for (const item of incoming) {
    if (item.bookmarks.length === 0 && item.annotations.length === 0) continue;
    const prev = byId.get(item.bookId);
    if (!prev) {
      byId.set(item.bookId, {
        ...item,
        bookmarks: [...item.bookmarks],
        annotations: [...item.annotations],
      });
      continue;
    }
    byId.set(item.bookId, {
      bookId: item.bookId,
      title: item.title && item.title !== item.bookId ? item.title : prev.title,
      author: item.author ?? prev.author,
      series: item.series ?? prev.series,
      bookmarks: mergeBookmarks(prev.bookmarks, item.bookmarks),
      annotations: mergeAnnotations(prev.annotations, item.annotations),
    });
  }
  return [...byId.values()].sort(
    (a, b) => a.title.localeCompare(b.title) || a.bookId.localeCompare(b.bookId),
  );
}

let stubbedNativeRecoveryFallback: string | null = null;

function isUnavailableWebFilesystemError(error: unknown): boolean {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'UNAVAILABLE'
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /doesn't support IndexedDB|not implemented on/i.test(message);
}

function hasNativeFilesystemRecovery(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    typeof Filesystem?.writeFile === 'function' &&
    typeof Filesystem?.readFile === 'function'
  );
}

function hasBrowserLocalStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.localStorage?.setItem === 'function' &&
    typeof window.localStorage?.getItem === 'function'
  );
}

export async function writeDurableReadingNotesRecovery(
  books: readonly ReadingNotesBookBackup[],
  exportedAt = new Date().toISOString(),
): Promise<ReadingNotesBackup> {
  const serialized = serializeReadingNotesBackup(books, exportedAt);
  const backup = parseReadingNotesBackup(serialized);
  if (backup.books.length === 0) {
    return backup;
  }
  if (Capacitor.isNativePlatform()) {
    if (hasNativeFilesystemRecovery()) {
      try {
        await Filesystem.writeFile({
          path: SALVAGED_NOTES_RECOVERY_FILE,
          data: serialized,
          directory: Directory.Data,
          encoding: Encoding.UTF8,
        });
        return backup;
      } catch (error) {
        if (!isUnavailableWebFilesystemError(error)) {
          throw error;
        }
      }
    }
    if (hasBrowserLocalStorage()) {
      window.localStorage.setItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY, serialized);
      return backup;
    }
    stubbedNativeRecoveryFallback = serialized;
    return backup;
  }
  if (hasBrowserLocalStorage()) {
    window.localStorage.setItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY, serialized);
    return backup;
  }
  throw new Error('Durable recovery storage is unavailable.');
}

export async function readDurableReadingNotesRecovery(): Promise<ReadingNotesBackup | null> {
  try {
    let raw: string | null = null;
    if (Capacitor.isNativePlatform()) {
      if (hasNativeFilesystemRecovery()) {
        try {
          const result = await Filesystem.readFile({
            path: SALVAGED_NOTES_RECOVERY_FILE,
            directory: Directory.Data,
            encoding: Encoding.UTF8,
          });
          raw = typeof result.data === 'string' ? result.data : null;
        } catch (error) {
          if (isUnavailableWebFilesystemError(error) && hasBrowserLocalStorage()) {
            raw = window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
          } else {
            return null;
          }
        }
      } else if (hasBrowserLocalStorage()) {
        raw = window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
      } else {
        raw = stubbedNativeRecoveryFallback;
      }
    } else if (hasBrowserLocalStorage()) {
      raw = window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
    }
    if (!raw || !raw.trim()) return null;
    const backup = parseReadingNotesBackup(raw);
    return backup.books.length > 0 ? backup : null;
  } catch {
    return null;
  }
}

export async function clearDurableReadingNotesRecovery(): Promise<void> {
  stubbedNativeRecoveryFallback = null;
  if (hasNativeFilesystemRecovery() && typeof Filesystem?.deleteFile === 'function') {
    await Filesystem.deleteFile({
      path: SALVAGED_NOTES_RECOVERY_FILE,
      directory: Directory.Data,
    }).catch(() => undefined);
  }
  if (typeof window !== 'undefined' && typeof window.localStorage?.removeItem === 'function') {
    try {
      window.localStorage.removeItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
    } catch {
      // Ignore unavailable storage during cleanup.
    }
  }
}
