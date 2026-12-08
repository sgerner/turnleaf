import type { BookRecord } from '../database/database';
import { t } from '../i18n/index.svelte';
import { formatBookFileSize } from '../library/book-size';

export type BookLabelTarget = Pick<
  BookRecord,
  | 'id'
  | 'title'
  | 'author'
  | 'series'
  | 'pages'
  | 'pagesRead'
  | 'localPercentage'
  | 'hasActiveLocator'
  | 'downloadPath'
  | 'downloadOutdated'
  | 'remoteAvailable'
> &
  Partial<Pick<BookRecord, 'fileSize' | 'remoteFileSize' | 'downloadedBytes'>>;

export type BookMetadataTarget = Pick<BookRecord, 'title' | 'author' | 'series'>;

export interface BookStatusOptions {
  downloadingBookId?: string | null;
  downloadPercent?: number | null;
}

export interface OpenBookLabelOptions extends BookStatusOptions {
  includeProgress?: boolean;
}

export interface ContinueReadingLabelOptions extends BookStatusOptions {
  eyebrow: string;
  unavailableOffline?: boolean | undefined;
  downloadToResume?: boolean | undefined;
}

function progressPercent(
  book: Pick<BookRecord, 'pages' | 'pagesRead' | 'localPercentage' | 'hasActiveLocator'>,
): number {
  if (book.pages <= 0) return 0;
  if (book.pages === 1) {
    if (book.hasActiveLocator) {
      return typeof book.localPercentage === 'number' && book.localPercentage > 0
        ? Math.min(99, Math.max(0, book.localPercentage * 100))
        : 0;
    }
    if (book.pagesRead >= 1) return 100;
    return typeof book.localPercentage === 'number' && book.localPercentage > 0
      ? Math.min(100, Math.max(0, book.localPercentage * 100))
      : 0;
  }
  if (book.pagesRead > 0) {
    return Math.min(100, (book.pagesRead / book.pages) * 100);
  }
  if (typeof book.localPercentage === 'number' && book.localPercentage > 0) {
    return Math.min(99, Math.max(0, book.localPercentage * 100));
  }
  return 0;
}

export function distinctBookSeries(book: Pick<BookRecord, 'title' | 'series'>): string | null {
  const series = book.series?.trim();
  if (!series) return null;
  return series.toLowerCase() !== book.title.trim().toLowerCase() ? series : null;
}

function metadataParts(book: BookMetadataTarget): string[] {
  const parts: string[] = [];
  const author = book.author?.trim();
  if (author) parts.push(t('bookLabels.byAuthor', { author }));

  const series = distinctBookSeries(book);
  if (series) parts.push(series);
  return parts;
}

function statusParts(book: BookLabelTarget, options: BookStatusOptions): string[] {
  const parts: string[] = [];
  if (book.remoteAvailable === false) {
    parts.push(t('bookLabels.removedFromServer'));
  } else if (book.downloadPath && book.downloadOutdated) {
    parts.push(t('bookLabels.updateAvailable'));
  }
  if (options.downloadingBookId === book.id) {
    parts.push(downloadProgressValueText(options.downloadPercent).toLowerCase());
  }
  return parts;
}

export function downloadProgressLabel(book: BookMetadataTarget): string {
  return [t('bookLabels.downloadProgressFor', { title: book.title }), ...metadataParts(book)].join(
    ', ',
  );
}

export function downloadProgressValueText(downloadPercent: number | null | undefined): string {
  if (downloadPercent == null) return t('bookLabels.downloadInProgress');
  const clamped = Math.max(0, Math.min(100, Math.round(downloadPercent)));
  return t('bookLabels.percentDownloaded', { percent: clamped });
}

export function openBookLabel(
  book: BookLabelTarget,
  options: OpenBookLabelOptions | boolean = {},
): string {
  const resolved: OpenBookLabelOptions =
    typeof options === 'boolean' ? { includeProgress: options } : options;
  const includeProgress = resolved.includeProgress ?? true;
  const parts = [t('bookLabels.openBook', { title: book.title }), ...metadataParts(book)];

  if (book.downloadPath) {
    parts.push(t('bookLabels.downloadedForOffline'));
  }
  parts.push(...statusParts(book, resolved));

  const progress = progressPercent(book);
  if (includeProgress && progress > 0) {
    parts.push(t('bookLabels.percentComplete', { percent: Math.round(progress) }));
  }

  const fileSize = formatBookFileSize(book);
  if (fileSize) {
    parts.push(fileSize);
  }

  return parts.join(', ');
}

export function bookActionsLabel(book: BookLabelTarget, options: BookStatusOptions = {}): string {
  const parts = [t('bookLabels.bookActionsFor', { title: book.title }), ...metadataParts(book)];
  parts.push(...statusParts(book, options));
  const fileSize = formatBookFileSize(book);
  if (fileSize) {
    parts.push(fileSize);
  }
  return parts.join(', ');
}

function splitPunctuatedSegments(text: string): string[] {
  return text
    .split(/\s*·\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function continueReadingLabel(
  book: BookLabelTarget,
  options: ContinueReadingLabelOptions,
): string {
  const parts: string[] = [
    ...splitPunctuatedSegments(options.eyebrow),
    book.title,
    ...metadataParts(book),
  ];

  if (options.unavailableOffline) {
    parts.push(...splitPunctuatedSegments(t('library.unavailableOfflineSuffix')));
  } else if (options.downloadToResume) {
    parts.push(...splitPunctuatedSegments(t('library.downloadToResumeSuffix')));
  } else if (book.downloadPath) {
    parts.push(t('bookLabels.downloadedForOffline'));
  }

  parts.push(...statusParts(book, options));

  const progress = progressPercent(book);
  if (progress > 0) {
    parts.push(t('bookLabels.percentComplete', { percent: Math.round(progress) }));
  }

  return parts.join(', ');
}
