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
