import type { BookRecord } from '../database/database';

export type CatalogWorkIdentityBook = Pick<
  BookRecord,
  'libraryId' | 'seriesId' | 'chapterId' | 'title' | 'author' | 'series' | 'chapterKey'
> & {
  fileId?: number | null | undefined;
  multiFileChapter?: boolean | undefined;
  remoteAvailable?: boolean | undefined;
};

export type WorkIdentityFields = Pick<
  CatalogWorkIdentityBook,
  'title' | 'author' | 'series' | 'chapterKey'
>;

export interface NormalizedWorkIdentity {
  readonly title: string;
  readonly author: string;
  readonly series: string;
  readonly chapterKey: string | null;
  readonly isbn: string | null;
}

export interface NormalizedChapterWorkIdentity {
  readonly libraryId: number;
  readonly seriesId: number;
  readonly chapterId: number;
  readonly work: NormalizedWorkIdentity;
}

export function normalizeWorkIdentityText(value: string | null | undefined): string {
  if (!value) return '';
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeWorkChapterKey(value: string | null | undefined): string | null {
  const raw = value?.trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('isbn:')) {
    const isbn = raw.slice('isbn:'.length).replace(/[\s-]+/g, '');
    return isbn ? `isbn:${isbn}` : null;
  }
  return raw;
}

export function extractNormalizedWorkIsbn(value: string | null | undefined): string | null {
  const marker = normalizeWorkChapterKey(value);
  return marker?.startsWith('isbn:') ? marker.slice('isbn:'.length) : null;
}

export function normalizeWorkIdentity(fields: WorkIdentityFields): NormalizedWorkIdentity {
  const chapterKey = normalizeWorkChapterKey(fields.chapterKey);
  const isbn = chapterKey?.startsWith('isbn:') ? chapterKey.slice('isbn:'.length) : null;
  return {
    title: normalizeWorkIdentityText(fields.title),
    author: normalizeWorkIdentityText(fields.author),
    series: normalizeWorkIdentityText(fields.series),
    chapterKey,
    isbn,
  };
}

export function hasConflictingNormalizedWorkChapterKeys(
  firstKey: string | null,
  secondKey: string | null,
): boolean {
  return Boolean(firstKey && secondKey && firstKey !== secondKey);
}

export const hasConflictingNormalizedChapterKeys = hasConflictingNormalizedWorkChapterKeys;

export function hasConflictingWorkChapterKeys(
  firstKey: string | null | undefined,
  secondKey: string | null | undefined,
): boolean {
  return hasConflictingNormalizedWorkChapterKeys(
    normalizeWorkChapterKey(firstKey),
    normalizeWorkChapterKey(secondKey),
  );
}

export function hasSameNormalizedWorkIdentity(
  first: NormalizedWorkIdentity,
  second: NormalizedWorkIdentity,
): boolean {
  if (first.chapterKey && second.chapterKey) {
    if (first.chapterKey !== second.chapterKey) return false;
    if (first.isbn !== null) return true;
  }
  if (first.author && second.author && first.author !== second.author) {
    return false;
  }
  if (first.title && first.title === second.title) {
    return !first.series || !second.series || first.series === second.series;
  }
  return Boolean(first.series && first.series === second.series && first.title === second.title);
}

export function hasSameWorkIdentity(
  first: WorkIdentityFields,
  second: WorkIdentityFields,
): boolean {
  const firstKey = normalizeWorkChapterKey(first.chapterKey);
  const secondKey = normalizeWorkChapterKey(second.chapterKey);
  if (firstKey && secondKey) {
    if (firstKey !== secondKey) return false;
    if (firstKey.startsWith('isbn:')) return true;
  }
  const firstAuthor = normalizeWorkIdentityText(first.author);
  const secondAuthor = normalizeWorkIdentityText(second.author);
  if (firstAuthor && secondAuthor && firstAuthor !== secondAuthor) {
    return false;
  }
  const firstTitle = normalizeWorkIdentityText(first.title);
  const secondTitle = normalizeWorkIdentityText(second.title);
  const firstSeries = normalizeWorkIdentityText(first.series);
  const secondSeries = normalizeWorkIdentityText(second.series);
  if (firstTitle && firstTitle === secondTitle) {
    return !firstSeries || !secondSeries || firstSeries === secondSeries;
  }
  return Boolean(firstSeries && firstSeries === secondSeries && firstTitle === secondTitle);
}

export function hasSameNormalizedChapterWorkIdentity(
  first: NormalizedChapterWorkIdentity,
  second: NormalizedChapterWorkIdentity,
): boolean {
  if (
    first.libraryId !== second.libraryId ||
    first.seriesId !== second.seriesId ||
    first.chapterId !== second.chapterId
  ) {
    return false;
  }
  return hasSameNormalizedWorkIdentity(first.work, second.work);
}

export function hasSameChapterWorkIdentity(
  first: CatalogWorkIdentityBook,
  second: CatalogWorkIdentityBook,
): boolean {
  if (
    first.libraryId !== second.libraryId ||
    first.seriesId !== second.seriesId ||
    first.chapterId !== second.chapterId
  ) {
    return false;
  }
  return hasSameWorkIdentity(first, second);
}

export interface CatalogWorkIndexBook {
  readonly id: string;
  readonly libraryId?: number | null | undefined;
  readonly seriesId: number;
  readonly chapterId: number;
  readonly fileId?: number | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly title: string;
  readonly author: string | null;
  readonly series: string | null;
  readonly chapterKey?: string | null | undefined;
}

export interface IndexedCatalogWorkBook<TBook extends CatalogWorkIndexBook = CatalogWorkIndexBook> {
  readonly book: TBook;
  readonly index: number;
  readonly work: NormalizedWorkIdentity;
  readonly normalizedFileName: string;
}

export interface CatalogWorkIndex<TBook extends CatalogWorkIndexBook = CatalogWorkIndexBook> {
  readonly count: number;
  readonly byId: ReadonlyMap<string, IndexedCatalogWorkBook<TBook>>;
  readonly byFileId: ReadonlyMap<number, readonly IndexedCatalogWorkBook<TBook>[]>;
  readonly bySeriesChapter: ReadonlyMap<string, readonly IndexedCatalogWorkBook<TBook>[]>;
  readonly byLibrarySeriesChapter: ReadonlyMap<string, readonly IndexedCatalogWorkBook<TBook>[]>;
  readonly byIsbn: ReadonlyMap<string, readonly IndexedCatalogWorkBook<TBook>[]>;
  readonly byTitle: ReadonlyMap<string, readonly IndexedCatalogWorkBook<TBook>[]>;
  readonly byEmptyTitleSeries: ReadonlyMap<string, readonly IndexedCatalogWorkBook<TBook>[]>;
}

function pushCatalogWorkBucket<K, TBook extends CatalogWorkIndexBook>(
  map: Map<K, IndexedCatalogWorkBook<TBook>[]>,
  key: K,
  item: IndexedCatalogWorkBook<TBook>,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(item);
  } else {
    map.set(key, [item]);
  }
}

export function buildCatalogWorkIndex<TBook extends CatalogWorkIndexBook>(
  books: readonly TBook[],
): CatalogWorkIndex<TBook> {
  const byId = new Map<string, IndexedCatalogWorkBook<TBook>>();
  const byFileId = new Map<number, IndexedCatalogWorkBook<TBook>[]>();
  const bySeriesChapter = new Map<string, IndexedCatalogWorkBook<TBook>[]>();
  const byLibrarySeriesChapter = new Map<string, IndexedCatalogWorkBook<TBook>[]>();
  const byIsbn = new Map<string, IndexedCatalogWorkBook<TBook>[]>();
  const byTitle = new Map<string, IndexedCatalogWorkBook<TBook>[]>();
  const byEmptyTitleSeries = new Map<string, IndexedCatalogWorkBook<TBook>[]>();

  for (let index = 0; index < books.length; index += 1) {
    const book = books[index]!;
    const work = normalizeWorkIdentity({
      title: book.title,
      author: book.author,
      series: book.series,
      chapterKey: book.chapterKey ?? null,
    });
    const normalizedFileName = normalizeWorkIdentityText(book.fileName);
    const indexed: IndexedCatalogWorkBook<TBook> = { book, index, work, normalizedFileName };

    if (!byId.has(book.id)) {
      byId.set(book.id, indexed);
    }
    if (book.fileId != null) {
      pushCatalogWorkBucket(byFileId, book.fileId, indexed);
    }
    pushCatalogWorkBucket(bySeriesChapter, `${book.seriesId}:${book.chapterId}`, indexed);
    if (book.libraryId != null) {
      pushCatalogWorkBucket(
        byLibrarySeriesChapter,
        `${book.libraryId}:${book.seriesId}:${book.chapterId}`,
        indexed,
      );
    }
    if (work.isbn !== null) {
      pushCatalogWorkBucket(byIsbn, work.isbn, indexed);
    }
    if (work.title) {
      pushCatalogWorkBucket(byTitle, work.title, indexed);
    } else if (work.series) {
      pushCatalogWorkBucket(byEmptyTitleSeries, work.series, indexed);
    }
  }

  return {
    count: books.length,
    byId,
    byFileId,
    bySeriesChapter,
    byLibrarySeriesChapter,
    byIsbn,
    byTitle,
    byEmptyTitleSeries,
  };
}
