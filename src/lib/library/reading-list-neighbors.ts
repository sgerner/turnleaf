import type { BookRecord } from '../database/database';
import type { StoredReadingListShelf } from '../database/shelves';
import { sortLibraryBooks } from './series-metadata';

export const READING_LIST_NEIGHBOR_WINDOW = 7;
const NEIGHBORS_BEFORE_CURRENT = 2;

export interface ReadingListNeighborEntry {
  book: BookRecord;
  position: number;
  current: boolean;
}

export interface ReadingListNeighbors {
  listId: number;
  title: string;
  total: number;
  currentPosition: number;
  entries: ReadingListNeighborEntry[];
}

/**
 * Groups the locally synced Reading Lists that contain `bookId`, in list order, with a bounded
 * window of the other saved books around it. Lists where the book has no saved neighbors are
 * omitted so the Book actions sheet can hide the section entirely.
 */
export function deriveReadingListNeighbors(
  bookId: string,
  readingLists: readonly Pick<StoredReadingListShelf, 'id' | 'title'>[],
  memberships: ReadonlyMap<number, ReadonlyMap<string, number>>,
  booksById: ReadonlyMap<string, BookRecord>,
  locale?: string,
  windowSize = READING_LIST_NEIGHBOR_WINDOW,
): ReadingListNeighbors[] {
  const groups: ReadingListNeighbors[] = [];
  const seenListIds = new Set<number>();
  const limit = Math.max(1, Math.floor(windowSize));

  for (const list of readingLists) {
    if (seenListIds.has(list.id)) continue;
    seenListIds.add(list.id);
    const membership = memberships.get(list.id);
    if (!membership?.has(bookId) || membership.size < 2) continue;

    const members: BookRecord[] = [];
    for (const memberId of membership.keys()) {
      const member = booksById.get(memberId);
      if (member) members.push(member);
    }
    if (members.length < 2) continue;

    const ordered = sortLibraryBooks(members, 'sequence', locale, membership);
    const currentIndex = ordered.findIndex((member) => member.id === bookId);
    if (currentIndex < 0) continue;

    const maxStart = Math.max(0, ordered.length - limit);
    const start = Math.min(Math.max(0, currentIndex - NEIGHBORS_BEFORE_CURRENT), maxStart);
    const entries = ordered.slice(start, start + limit).map((member, offset) => ({
      book: member,
      position: start + offset + 1,
      current: member.id === bookId,
    }));

    groups.push({
      listId: list.id,
      title: list.title,
      total: ordered.length,
      currentPosition: currentIndex + 1,
      entries,
    });
  }

  return groups;
}
