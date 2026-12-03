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
    localVerified?: Promise<boolean>,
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

function createVerificationGate(): {
  promise: Promise<boolean>;
  resolve: (verified: boolean) => void;
} {
  let resolve!: (verified: boolean) => void;
  const promise = new Promise<boolean>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Prepare a book for opening by running remote/local progress resolution in
 * parallel with either the initial EPUB download (reusing the already-validated
 * DownloadedBookFile) or verifyDownloadedEpub for an existing local path.
 * The offline probe timeout is armed only after verifyDownloadedEpub confirms a
 * local file, and remapped missing downloads re-probe the refreshed book.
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

  let probe = new AbortController();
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
  const startProgress = (
    target: BookRecord,
    targetProbe: AbortController,
    localVerified?: Promise<boolean>,
  ): Promise<OpenProgressCheckResult> =>
    invokeSafe(() =>
      localVerified
        ? checkOpenProgress(target, preferFurthest, targetProbe, localVerified)
        : checkOpenProgress(target, preferFurthest, targetProbe),
    ).catch((error: unknown): OpenProgressCheckResult => ({ ok: false, error }));

  let verificationGate: ReturnType<typeof createVerificationGate> | null = null;
  let completedReady = false;
  try {
    let result: BookOpenPreparationResult;
    if (!book.downloadPath) {
      const progressPromise = startProgress(book, probe);
      result = await settleDownloadedBook(startDownload(book), progressPromise, probe, isCancelled);
    } else {
      verificationGate = createVerificationGate();
      let progressPromise = startProgress(book, probe, verificationGate.promise);
      const verification = await invokeSafe(() => verifyDownloadedEpub(book.downloadPath!)).then(
        (verified) => ({ ok: true as const, verified }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (isCancelled()) {
        verificationGate.resolve(false);
        probe.abort();
        await progressPromise;
        return { status: 'cancelled' };
      }
      if (!verification.ok) {
        verificationGate.resolve(false);
        probe.abort();
        await progressPromise;
        return { status: 'read-failed' };
      }

      if (verification.verified) {
        verificationGate.resolve(true);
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

      verificationGate.resolve(false);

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

      if (refreshed.id !== book.id || refreshed.chapterId !== book.chapterId) {
        probe.abort();
        await progressPromise;
        if (isCancelled()) {
          return { status: 'cancelled' };
        }
        probe = new AbortController();
        if (signal?.aborted) {
          probe.abort();
        }
        progressPromise = startProgress(refreshed, probe);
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
    verificationGate?.resolve(false);
    signal?.removeEventListener('abort', abortProbe);
    if (!completedReady) {
      probe.abort();
    }
  }
}
