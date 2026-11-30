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
  signal?: AbortSignal | undefined;
  downloadBook: (book: BookRecord, signal?: AbortSignal) => Promise<DownloadedBookResult | null>;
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
  isCancelled: () => boolean,
): Promise<BookOpenPreparationResult> {
  const downloaded = await downloadPromise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (isCancelled()) {
    probe.abort();
    await progressPromise;
    return { status: 'cancelled' };
  }
  if (!downloaded.ok || !downloaded.value) {
    probe.abort();
    await progressPromise;
    return downloaded.ok ? { status: 'download-failed' } : { status: 'read-failed' };
  }
  const progress = await progressPromise;
  if (isCancelled()) {
    probe.abort();
    return { status: 'cancelled' };
  }
  if (!progress.ok) return { status: 'progress-failed' };
  return {
    status: 'ready',
    book: downloaded.value.book,
    file: downloaded.value.file,
    local: progress.local,
    remote: progress.remote,
  };
}

function invokeSafe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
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
    signal,
    downloadBook,
    verifyDownloadedEpub,
    checkOpenProgress,
    clearMissingDownload,
    isDestroyed,
  }: PrepareBookOpenOptions,
): Promise<BookOpenPreparationResult> {
  const isCancelled = () => Boolean(signal?.aborted || isDestroyed?.());
  if (isCancelled() || (!book.downloadPath && book.remoteAvailable === false)) {
    return { status: 'cancelled' };
  }

  const probe = new AbortController();
  const abortProbe = () => probe.abort();
  if (signal) {
    if (signal.aborted) {
      probe.abort();
    } else {
      signal.addEventListener('abort', abortProbe, { once: true });
    }
  }

  const startDownload = (target: BookRecord) =>
    invokeSafe(() => (signal ? downloadBook(target, signal) : downloadBook(target)));

  const progressPromise: Promise<OpenProgressCheckResult> = invokeSafe(() =>
    checkOpenProgress(book, preferFurthest, probe),
  ).catch((error: unknown): OpenProgressCheckResult => ({ ok: false, error }));

  let completedReady = false;
  try {
    let result: BookOpenPreparationResult;
    if (!book.downloadPath) {
      result = await settleDownloadedBook(startDownload(book), progressPromise, probe, isCancelled);
    } else {
      const verification = await invokeSafe(() => verifyDownloadedEpub(book.downloadPath!)).then(
        (verified) => ({ ok: true as const, verified }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (isCancelled()) {
        probe.abort();
        await progressPromise;
        return { status: 'cancelled' };
      }
      if (!verification.ok) {
        probe.abort();
        await progressPromise;
        return { status: 'read-failed' };
      }

      if (verification.verified) {
        const progress = await progressPromise;
        if (isCancelled()) {
          probe.abort();
          return { status: 'cancelled' };
        }
        if (!progress.ok) return { status: 'progress-failed' };
        completedReady = true;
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
        if (isCancelled()) return { status: 'cancelled' };
        throw error;
      }
      if (!refreshed || refreshed.remoteAvailable === false || isCancelled()) {
        probe.abort();
        await progressPromise;
        return { status: 'cancelled' };
      }

      result = await settleDownloadedBook(
        startDownload(refreshed),
        progressPromise,
        probe,
        isCancelled,
      );
    }
    if (result.status === 'ready') {
      completedReady = true;
    }
    return result;
  } finally {
    signal?.removeEventListener('abort', abortProbe);
    if (!completedReady) {
      probe.abort();
    }
  }
}
