import {
  downloadEpub,
  type BeforeTransferCheck,
  type DownloadedBookFile,
  type EpubDownloadSession,
} from './native-download';

let sessionSequence = 0;

function createSessionAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export function isDownloadAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'AbortError')
  );
}

export type { EpubDownloadSession };

export function beginEpubDownloadSession(options: {
  downloadUrl: string;
  apiKey: string;
  bookId: string;
  onProgress?: ((percent: number) => void) | undefined;
  serverOrigin?: string | undefined;
  signal?: AbortSignal | undefined;
  beforeTransfer?: BeforeTransferCheck | undefined;
}): EpubDownloadSession {
  const runId = `${Date.now().toString(36)}-${++sessionSequence}`;
  const temporaryPath = `books/${options.bookId}.${runId}.epub.partial`;
  const controller = new AbortController();

  let detachParentSignal: (() => void) | null = null;
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      const forwardAbort = () => controller.abort();
      options.signal.addEventListener('abort', forwardAbort, { once: true });
      detachParentSignal = () => options.signal?.removeEventListener('abort', forwardAbort);
    }
  }

  let detachAbortRace: (() => void) | null = null;
  const abortRace = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) {
      reject(createSessionAbortError());
      return;
    }
    const onAbort = () => reject(createSessionAbortError());
    controller.signal.addEventListener('abort', onAbort, { once: true });
    detachAbortRace = () => controller.signal.removeEventListener('abort', onAbort);
  });

  const transferPromise = downloadEpub(
    options.downloadUrl,
    options.apiKey,
    options.bookId,
    (percent) => {
      if (!controller.signal.aborted) options.onProgress?.(percent);
    },
    options.serverOrigin,
    {
      signal: controller.signal,
      runId,
      ...(options.beforeTransfer ? { beforeTransfer: options.beforeTransfer } : {}),
    },
  );
  // Prevent unhandled rejection when abortRace wins before a mocked downloadEpub settles.
  void transferPromise.catch(() => {});

  const result: Promise<DownloadedBookFile> = Promise.race([transferPromise, abortRace]).finally(
    () => {
      detachAbortRace?.();
      detachParentSignal?.();
    },
  );

  return {
    runId,
    temporaryPath,
    signal: controller.signal,
    result,
    abort: () => controller.abort(),
  };
}
