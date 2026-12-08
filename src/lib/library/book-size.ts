import type { BookRecord } from '../database/database';
import { getResolvedLocale, t } from '../i18n/index.svelte';

const BYTES_PER_KILOBYTE = 1024;
const BYTES_PER_MEGABYTE = 1_048_576;

const megabyteFormatters = new Map<string, Intl.NumberFormat>();
const kilobyteFormatters = new Map<string, Intl.NumberFormat>();

export type BookSizeTarget = Pick<BookRecord, 'downloadPath'> &
  Partial<Pick<BookRecord, 'fileSize' | 'remoteFileSize' | 'downloadedBytes'>>;

function positiveByteCount(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function getMegabyteFormatter(locale: string): Intl.NumberFormat {
  let formatter = megabyteFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    megabyteFormatters.set(locale, formatter);
  }
  return formatter;
}

function getKilobyteFormatter(locale: string): Intl.NumberFormat {
  let formatter = kilobyteFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 0,
    });
    kilobyteFormatters.set(locale, formatter);
  }
  return formatter;
}

export function resolveBookSizeBytes(book: BookSizeTarget): number | null {
  if (book.downloadPath) {
    return (
      positiveByteCount(book.downloadedBytes) ??
      positiveByteCount(book.fileSize) ??
      positiveByteCount(book.remoteFileSize)
    );
  }
  return (
    positiveByteCount(book.fileSize) ??
    positiveByteCount(book.remoteFileSize) ??
    positiveByteCount(book.downloadedBytes)
  );
}

export function formatBookSize(bytes: number | null | undefined, locale?: string): string | null {
  const validBytes = positiveByteCount(bytes);
  if (validBytes === null) return null;
  const resolvedLocale = locale ?? getResolvedLocale();
  if (validBytes >= BYTES_PER_MEGABYTE) {
    return t('settings.megabytes', {
      value: getMegabyteFormatter(resolvedLocale).format(validBytes / BYTES_PER_MEGABYTE),
    });
  }
  const kilobytes = Math.max(1, Math.round(validBytes / BYTES_PER_KILOBYTE));
  return t('settings.kilobytes', {
    value: getKilobyteFormatter(resolvedLocale).format(kilobytes),
  });
}

export function formatBookFileSize(book: BookSizeTarget, locale?: string): string | null {
  return formatBookSize(resolveBookSizeBytes(book), locale);
}
