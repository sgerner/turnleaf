import type { BookRecord } from '../database/database';
import { t } from '../i18n/index.svelte';

export type BookLabelTarget = Pick<
  BookRecord,
  | 'id'
  | 'title'
  | 'author'
  | 'series'
  | 'pages'
  | 'pagesRead'
  | 'downloadPath'
  | 'downloadOutdated'
  | 'remoteAvailable'
>;

export type BookMetadataTarget = Pick<BookRecord, 'title' | 'author' | 'series'>;

export interface BookStatusOptions {
  downloadingBookId?: string | null | undefined;
  downloadPercent?: number | null | undefined;
  offline?: boolean | undefined;
}

export interface OpenBookLabelOptions extends BookStatusOptions {
  includeProgress?: boolean | undefined;
  cancelActiveDownload?: boolean | undefined;
}

function progressPercent(book: Pick<BookRecord, 'pages' | 'pagesRead'>): number {
  return book.pages > 0 ? Math.min(100, (book.pagesRead / book.pages) * 100) : 0;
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
  } else if (options.offline && !book.downloadPath) {
    parts.push(t('bookLabels.unavailableOffline'));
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
  const action =
    resolved.cancelActiveDownload && resolved.downloadingBookId === book.id
      ? t('bookLabels.cancelDownloadFor', { title: book.title })
      : t('bookLabels.openBook', { title: book.title });
  const parts = [action, ...metadataParts(book)];

  if (book.downloadPath) {
    parts.push(t('bookLabels.downloadedForOffline'));
  }
  parts.push(...statusParts(book, resolved));

  const progress = progressPercent(book);
  if (includeProgress && progress > 0) {
    parts.push(t('bookLabels.percentComplete', { percent: Math.round(progress) }));
  }

  return parts.join(', ');
}

export function bookActionsLabel(book: BookLabelTarget, options: BookStatusOptions = {}): string {
  return [
    t('bookLabels.bookActionsFor', { title: book.title }),
    ...metadataParts(book),
    ...statusParts(book, options),
  ].join(', ');
}
