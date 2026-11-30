import type { BookRecord, StoredReadingState } from '../database/database';
import type { DownloadedBookFile } from '../downloads/native-download';
import type { KavitaProgress } from '../kavita/types';

export interface DownloadedBookResult {
  book: BookRecord;
  file: DownloadedBookFile;
}

export type OpenProgressCheckResult =
  | {
      ok: true;
      local: StoredReadingState | null;
      remote: KavitaProgress | null;
    }
  | {
      ok: false;
      error: unknown;
    };

export type BookOpenPreparationResult =
  | {
      status: 'ready';
      book: BookRecord;
      file: DownloadedBookFile;
      local: StoredReadingState | null;
      remote: KavitaProgress | null;
    }
  | { status: 'download-failed' }
  | { status: 'read-failed' }
  | { status: 'progress-failed' }
  | { status: 'cancelled' };

export interface PrepareBookOpenOptions {
  preferFurthest?: boolean | undefined;
  downloadBook: (book: BookRecord) => Promise<DownloadedBookResult | null>;
  verifyDownloadedEpub: (relativePath: string) => Promise<DownloadedBookFile | null>;
  checkOpenProgress: (
    book: BookRecord,
    force?: boolean,
    probe?: AbortController,
  ) => Promise<OpenProgressCheckResult>;
  clearMissingDownload: (book: BookRecord) => Promise<BookRecord | null>;
  isDestroyed?: (() => boolean) | undefined;
}

async function settleDownloadedBook(
  downloadPromise: Promise<DownloadedBookResult | null>,
  progressPromise: Promise<OpenProgressCheckResult>,
  probe: AbortController,
  isDestroyed?: () => boolean,
): Promise<BookOpenPreparationResult> {
  const downloaded = await downloadPromise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (!downloaded.ok || !downloaded.value) {
    probe.abort();
    await progressPromise;
    return downloaded.ok ? { status: 'download-failed' } : { status: 'read-failed' };
  }
  if (isDestroyed?.()) {
    probe.abort();
    await progressPromise;
    return { status: 'cancelled' };
  }
  const progress = await progressPromise;
  if (!progress.ok) return { status: 'progress-failed' };
  return {
    status: 'ready',
    book: downloaded.value.book,
    file: downloaded.value.file,
    local: progress.local,
    remote: progress.remote,
  };
}

/**
 * Prepare a book for opening by running remote/local progress resolution in
 * parallel with either the initial EPUB download (reusing the already-validated
 * DownloadedBookFile) or verifyDownloadedEpub for an existing local path.
 */
export async function prepareBookOpen(
  book: BookRecord,
  {
    preferFurthest,
    downloadBook,
    verifyDownloadedEpub,
    checkOpenProgress,
    clearMissingDownload,
    isDestroyed,
  }: PrepareBookOpenOptions,
): Promise<BookOpenPreparationResult> {
  if (!book.downloadPath && book.remoteAvailable === false) {
    return { status: 'cancelled' };
  }

  const probe = new AbortController();
  const progressPromise = checkOpenProgress(book, preferFurthest, probe);

  if (!book.downloadPath) {
    return settleDownloadedBook(downloadBook(book), progressPromise, probe, isDestroyed);
  }

  const verification = await verifyDownloadedEpub(book.downloadPath).then(
    (verified) => ({ ok: true as const, verified }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (!verification.ok) {
    probe.abort();
    await progressPromise;
    return { status: 'read-failed' };
  }
  if (isDestroyed?.()) {
    probe.abort();
    await progressPromise;
    return { status: 'cancelled' };
  }

  if (verification.verified) {
    const progress = await progressPromise;
    if (!progress.ok) return { status: 'progress-failed' };
    return {
      status: 'ready',
      book,
      file: verification.verified,
      local: progress.local,
      remote: progress.remote,
    };
  }

  let refreshed: BookRecord | null;
  try {
    refreshed = await clearMissingDownload(book);
  } catch (error) {
    probe.abort();
    await progressPromise;
    throw error;
  }
  if (!refreshed || refreshed.remoteAvailable === false || isDestroyed?.()) {
    probe.abort();
    await progressPromise;
    return { status: 'cancelled' };
  }

  return settleDownloadedBook(downloadBook(refreshed), progressPromise, probe, isDestroyed);
}
