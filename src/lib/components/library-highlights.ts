import { parseStoredAnnotations, type StoredAnnotation } from '../reader/annotation-records';
import { ANNOTATIONS_PREFERENCE_PREFIX } from '../reader/note-meta';
import type { ReadingNotesBookBackup } from '../reader/notes-backup';
import { normalizeLibrarySearch } from './library-search';

export interface LibraryHighlightItem {
  key: string;
  bookId: string;
  bookTitle: string;
  bookAuthor: string | null;
  bookSeries: string | null;
  annotation: StoredAnnotation;
  chapter: string | null;
  excerpt: string;
  note: string;
  savedAt: string;
  savedTimestamp: number;
  searchableText: string;
}

export interface HighlightBookOption {
  bookId: string;
  title: string;
  count: number;
}

export interface LibraryHighlightFilterOptions {
  queryTerms: readonly string[];
  bookId?: string;
  withNotesOnly?: boolean;
}

export interface VariableVirtualWindow {
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

export const HIGHLIGHT_CARD_GAP_PX = 12;

function parseTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function countHighlightsInPreferences(
  preferences: ReadonlyMap<string, string>,
  serverId: string,
): number {
  const serverPrefix = `${ANNOTATIONS_PREFERENCE_PREFIX}${serverId}:`;
  let count = 0;
  for (const [key, raw] of preferences) {
    if (!key.startsWith(serverPrefix)) continue;
    count += parseStoredAnnotations(raw).length;
  }
  return count;
}

export function flattenReadingNotesHighlights(
  items: readonly ReadingNotesBookBackup[],
): LibraryHighlightItem[] {
  const flattened: LibraryHighlightItem[] = [];
  for (const book of items) {
    if (!book.annotations.length) continue;
    const bookTitle = book.title.replace(/\s+/g, ' ').trim() || book.bookId;
    for (const annotation of book.annotations) {
      const chapter = annotation.chapter?.replace(/\s+/g, ' ').trim() || null;
      const excerpt = annotation.excerpt.replace(/\s+/g, ' ').trim();
      const note = annotation.note.trim();
      const savedAt = (annotation.updatedAt?.trim() || annotation.createdAt.trim()) ?? '';
      flattened.push({
        key: `${book.bookId}:${annotation.id}`,
        bookId: book.bookId,
        bookTitle,
        bookAuthor: book.author,
        bookSeries: book.series,
        annotation,
        chapter,
        excerpt,
        note,
        savedAt,
        savedTimestamp: parseTimestamp(savedAt),
        searchableText: normalizeLibrarySearch(`${excerpt} ${note} ${chapter ?? ''} ${bookTitle}`),
      });
    }
  }

  flattened.sort((a, b) => {
    if (b.savedTimestamp !== a.savedTimestamp) {
      return b.savedTimestamp - a.savedTimestamp;
    }
    if (b.savedAt !== a.savedAt) {
      return b.savedAt.localeCompare(a.savedAt);
    }
    const titleDiff = a.bookTitle.localeCompare(b.bookTitle);
    if (titleDiff !== 0) return titleDiff;
    return a.key.localeCompare(b.key);
  });

  return flattened;
}

export function filterLibraryHighlights(
  items: readonly LibraryHighlightItem[],
  options: LibraryHighlightFilterOptions,
): LibraryHighlightItem[] {
  const { queryTerms, bookId = '', withNotesOnly = false } = options;
  return items.filter((item) => {
    if (bookId && item.bookId !== bookId) return false;
    if (withNotesOnly && item.note.length === 0) return false;
    if (queryTerms.length > 0 && !queryTerms.every((term) => item.searchableText.includes(term))) {
      return false;
    }
    return true;
  });
}

export function highlightBookOptions(
  items: readonly LibraryHighlightItem[],
  collator: Intl.Collator,
): HighlightBookOption[] {
  const byId = new Map<string, HighlightBookOption>();
  for (const item of items) {
    const existing = byId.get(item.bookId);
    if (existing) {
      existing.count += 1;
    } else {
      byId.set(item.bookId, {
        bookId: item.bookId,
        title: item.bookTitle,
        count: 1,
      });
    }
  }
  return [...byId.values()].sort(
    (a, b) => collator.compare(a.title, b.title) || a.bookId.localeCompare(b.bookId),
  );
}

export function groupHighlightsForMarkdownExport(
  items: readonly LibraryHighlightItem[],
): ReadingNotesBookBackup[] {
  const byBook = new Map<string, ReadingNotesBookBackup>();
  for (const item of items) {
    let entry = byBook.get(item.bookId);
    if (!entry) {
      entry = {
        bookId: item.bookId,
        title: item.bookTitle,
        author: item.bookAuthor,
        series: item.bookSeries,
        bookmarks: [],
        annotations: [],
      };
      byBook.set(item.bookId, entry);
    }
    entry.annotations.push(item.annotation);
  }
  return [...byBook.values()];
}

export function estimateHighlightCardHeight(
  item: Pick<LibraryHighlightItem, 'excerpt' | 'note'>,
  hasOfflineNotice = false,
): number {
  const excerptLines = Math.max(1, Math.min(8, Math.ceil(item.excerpt.length / 68)));
  const noteLines = item.note ? Math.max(1, Math.min(5, Math.ceil(item.note.length / 68))) : 0;
  const basePx = 112;
  const excerptPx = excerptLines * 24;
  const notePx = noteLines > 0 ? 24 + noteLines * 20 : 0;
  const offlinePx = hasOfflineNotice ? 32 : 0;
  return basePx + excerptPx + notePx + offlinePx;
}

export function calculateVariableVirtualWindow(
  heights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 3,
  gapPx = HIGHLIGHT_CARD_GAP_PX,
): VariableVirtualWindow {
  const count = heights.length;
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
    };
  }

  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewport = Math.max(
    200,
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800,
  );
  const safeOverscan = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : 0));
  const safeGap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);

  const offsets = new Array<number>(count);
  let totalHeightPx = 0;
  for (let i = 0; i < count; i += 1) {
    offsets[i] = totalHeightPx;
    const h = Math.max(48, Number.isFinite(heights[i]) ? heights[i]! : 160);
    totalHeightPx += h + (i < count - 1 ? safeGap : 0);
  }

  let firstVisible = 0;
  while (firstVisible < count - 1) {
    const bottom = offsets[firstVisible]! + Math.max(48, heights[firstVisible]!);
    if (bottom >= safeScrollTop) break;
    firstVisible += 1;
  }

  const viewportBottom = safeScrollTop + safeViewport;
  let lastVisible = firstVisible;
  while (lastVisible < count - 1 && offsets[lastVisible]! < viewportBottom) {
    lastVisible += 1;
  }

  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(count, lastVisible + 1 + safeOverscan);

  const topSpacerPx = offsets[startIndex]!;
  let renderedHeight = 0;
  for (let i = startIndex; i < endIndex; i += 1) {
    const h = Math.max(48, Number.isFinite(heights[i]) ? heights[i]! : 160);
    renderedHeight += h + (i < endIndex - 1 ? safeGap : 0);
  }
  const trailingGap = endIndex < count ? safeGap : 0;
  const bottomSpacerPx = Math.max(0, totalHeightPx - topSpacerPx - renderedHeight - trailingGap);

  return {
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx,
  };
}
