export interface ReaderPreferenceKeys {
  bookmarks: `readerBookmarks:${string}`;
  history: `readerHistory:${string}`;
  annotations: `readerAnnotations:${string}`;
  noteMeta: `readerNoteMeta:${string}`;
}

export function readerPreferenceKeys(bookId: string): ReaderPreferenceKeys {
  return {
    bookmarks: `readerBookmarks:${bookId}`,
    history: `readerHistory:${bookId}`,
    annotations: `readerAnnotations:${bookId}`,
    noteMeta: `readerNoteMeta:${bookId}`,
  };
}

export function parseStoredArray<T>(
  raw: string | null,
  isItem: (value: unknown) => value is T,
  limit?: number,
): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items = parsed.filter(isItem);
    return limit === undefined ? items : items.slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}
