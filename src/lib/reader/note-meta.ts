export const BOOKMARKS_PREFERENCE_PREFIX = 'readerBookmarks:';
export const ANNOTATIONS_PREFERENCE_PREFIX = 'readerAnnotations:';
export const NOTE_META_PREFERENCE_PREFIX = 'readerNoteMeta:';
export const NOTES_BACKUP_VERSION = 5;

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

export interface PortableBookFields {
  chapterKey?: string | null;
  fileName?: string | null;
  libraryId?: number | null;
  seriesId?: number | null;
  chapterId?: number | null;
  fileId?: number | null;
}

export interface BookNoteMetadata extends PortableBookFields {
  id: string;
  title: string;
  author: string | null;
  series: string | null;
}

export const READING_NOTES_BACKUP_PLACEHOLDER = `{"format":"turnleaf-reading-notes","version":${NOTES_BACKUP_VERSION},"serverFingerprint":"${'0'.repeat(64)}","books":[]}`;

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeOptionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function optionalPortableBookFields(source: {
  chapterKey?: unknown;
  fileName?: unknown;
  libraryId?: unknown;
  seriesId?: unknown;
  chapterId?: unknown;
  fileId?: unknown;
}): PortableBookFields {
  const chapterKey = normalizeOptionalString(source.chapterKey);
  const fileName = normalizeOptionalString(source.fileName);
  const libraryId = normalizeOptionalInt(source.libraryId);
  const seriesId = normalizeOptionalInt(source.seriesId);
  const chapterId = normalizeOptionalInt(source.chapterId);
  const fileId = normalizeOptionalInt(source.fileId);
  return {
    ...(chapterKey !== undefined ? { chapterKey } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
    ...(libraryId !== undefined ? { libraryId } : {}),
    ...(seriesId !== undefined ? { seriesId } : {}),
    ...(chapterId !== undefined ? { chapterId } : {}),
    ...(fileId !== undefined ? { fileId } : {}),
  };
}

export function mergePortableBookFields(
  first: PortableBookFields,
  second: PortableBookFields,
): PortableBookFields {
  return optionalPortableBookFields({
    chapterKey: first.chapterKey ?? second.chapterKey,
    fileName: first.fileName ?? second.fileName,
    libraryId: first.libraryId ?? second.libraryId,
    seriesId: first.seriesId ?? second.seriesId,
    chapterId: first.chapterId ?? second.chapterId,
    fileId: first.fileId ?? second.fileId,
  });
}

export function parseNoteMeta(raw: string | undefined): Omit<BookNoteMetadata, 'id'> | null {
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
      ...optionalPortableBookFields(record),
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
  const existing = parseNoteMeta(existingRaw);
  const incoming = parseNoteMeta(incomingRaw);
  if (!existing) return incoming ? JSON.stringify(incoming) : existingRaw;
  if (!incoming) return JSON.stringify(existing);
  const portableFields = mergePortableBookFields(
    optionalPortableBookFields(existing),
    optionalPortableBookFields(incoming),
  );
  return JSON.stringify({
    title: existing.title || incoming.title,
    author: existing.author ?? incoming.author ?? null,
    series: existing.series ?? incoming.series ?? null,
    ...portableFields,
  });
}

export interface ParsedBookIdCoordinates {
  namespace: string;
  seriesId: number;
  chapterId: number;
  fileId: number | null;
}

export function parseBookIdCoordinates(bookId: string): ParsedBookIdCoordinates | null {
  const baseId = bookId.trim().replace(/:(?:offline|staged)(?:-\d+)?$/, '');
  const withFile = /^(.*):(\d+):(\d+):(\d+)$/.exec(baseId);
  if (withFile) {
    return {
      namespace: withFile[1]!,
      seriesId: Number(withFile[2]),
      chapterId: Number(withFile[3]),
      fileId: Number(withFile[4]),
    };
  }
  const withoutFile = /^(.*):(\d+):(\d+)$/.exec(baseId);
  if (withoutFile) {
    return {
      namespace: withoutFile[1]!,
      seriesId: Number(withoutFile[2]),
      chapterId: Number(withoutFile[3]),
      fileId: null,
    };
  }
  return null;
}
