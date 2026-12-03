import type { BookRecord } from '../database/database';
import { sortLibraryBooks } from './series-metadata';

function isAvailable(book: BookRecord, offline: boolean): boolean {
  return Boolean(book.downloadPath) || (!offline && book.remoteAvailable !== false);
}

export function selectContinueBook(
  books: readonly BookRecord[],
  offline: boolean,
): BookRecord | null {
  let latest: BookRecord | null = null;
  let inProgress: BookRecord | null = null;
  for (const book of books) {
    if (book.pages <= 0 || book.pagesRead <= 0) continue;
    if (book.pagesRead < book.pages) {
      if (!isAvailable(book, offline)) continue;
      if (!inProgress || (book.lastReadAt ?? '') > (inProgress.lastReadAt ?? '')) {
        inProgress = book;
      }
    }
    if (book.lastReadAt && (!latest || book.lastReadAt > (latest.lastReadAt ?? ''))) latest = book;
  }
  if (!latest || latest.pagesRead < latest.pages) return inProgress;

  const completed = latest;
  const peers = sortLibraryBooks(
    books.filter(
      (book) => book.serverId === completed.serverId && book.seriesId === completed.seriesId,
    ),
    'title',
  );
  const after = peers.findIndex((book) => book.id === completed.id);
  return (
    peers
      .slice(after + 1)
      .find(
        (book) =>
          book.chapterId !== completed.chapterId &&
          book.pagesRead === 0 &&
          isAvailable(book, offline),
      ) ?? inProgress
  );
}
