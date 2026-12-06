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

export function normalizeWorkIdentityText(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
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

export function hasConflictingWorkChapterKeys(
  firstKey: string | null | undefined,
  secondKey: string | null | undefined,
): boolean {
  const normalizedFirst = normalizeWorkChapterKey(firstKey);
  const normalizedSecond = normalizeWorkChapterKey(secondKey);
  return Boolean(normalizedFirst && normalizedSecond && normalizedFirst !== normalizedSecond);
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
