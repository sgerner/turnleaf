/**
 * Reopens the book that was open when the app was last closed or killed.
 *
 * The library records the open book while the reader is mounted and clears
 * the record when the reader is closed normally, so a record that survives
 * to the next launch means the app went away mid-book.
 */
export const LAST_OPEN_BOOK_PREFERENCE_KEY = 'lastOpenBook';
export const REOPEN_LAST_BOOK_PREFERENCE_KEY = 'reopenLastBook';

export interface LastOpenBook {
  serverId: string;
  bookId: string;
}

export function serializeLastOpenBook(record: LastOpenBook): string {
  return JSON.stringify({ v: 1, serverId: record.serverId, bookId: record.bookId });
}

export function parseLastOpenBook(value: string | null | undefined): LastOpenBook | null {
  if (!value) return null;
  try {
    const raw = JSON.parse(value) as Partial<Record<keyof LastOpenBook, unknown>>;
    if (typeof raw.serverId !== 'string' || typeof raw.bookId !== 'string') return null;
    if (!raw.serverId || !raw.bookId) return null;
    return { serverId: raw.serverId, bookId: raw.bookId };
  } catch {
    return null;
  }
}

/** Defaults on; only an explicit "false" turns it off. */
export function parseReopenLastBookSetting(value: string | null | undefined): boolean {
  return value !== 'false';
}

export interface ReopenCandidate {
  id: string;
  serverId: string;
  downloadPath?: string | null | undefined;
  remoteAvailable?: boolean | null | undefined;
}

/**
 * The book to reopen, or null when it is gone: not in this server's library,
 * or neither downloaded nor still on a reachable server.
 */
export function resolveReopenBook<T extends ReopenCandidate>(
  record: LastOpenBook | null,
  books: readonly T[],
  context: { serverId: string; offline: boolean },
): T | null {
  if (!record || record.serverId !== context.serverId) return null;
  const book = books.find((candidate) => candidate.id === record.bookId);
  if (!book || book.serverId !== context.serverId) return null;
  if (book.downloadPath) return book;
  if (book.remoteAvailable === false || context.offline) return null;
  return book;
}

let attempted = false;

/** Reopening happens at most once per app launch, even if the library remounts. */
export function claimLaunchReopen(): boolean {
  if (attempted) return false;
  attempted = true;
  return true;
}

export function resetLaunchReopenForTests(): void {
  attempted = false;
}
