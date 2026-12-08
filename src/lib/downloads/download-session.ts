import { createTokenizedBookFileId } from './book-paths';
import { downloadEpub, type DownloadedBookFile, type EpubDownloadOptions } from './native-download';

let sessionSequence = 0;

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export interface EpubDownloadSession {
  runId: string;
  targetPath: string;
  temporaryPath: string;
  signal: AbortSignal;
  readonly committed: boolean;
  result: Promise<DownloadedBookFile>;
  abort: () => void;
}

export function beginEpubDownloadSession(options: {
  downloadUrl: string;
  apiKey: string;
  bookId: string;
  downloadToken?: string | undefined;
  tokenizePath?: boolean | undefined;
  onProgress?: ((percent: number) => void) | undefined;
  serverOrigin?: string | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
  signal?: AbortSignal | undefined;
  onCommit?: () => void;
  archiveTarget?: EpubDownloadOptions['archiveTarget'];
  siblingTargets?: EpubDownloadOptions['siblingTargets'];
}): EpubDownloadSession {
  const runId = `${Date.now().toString(36)}-${++sessionSequence}`;
  const resolvedBookId =
    options.downloadToken !== undefined
      ? createTokenizedBookFileId(options.bookId, options.downloadToken)
      : options.tokenizePath
        ? createTokenizedBookFileId(options.bookId)
        : options.bookId;
  const targetPath = `books/${resolvedBookId}.epub`;
  const temporaryPath = `books/${resolvedBookId}.${runId}.epub.partial`;
  const controller = new AbortController();
  let committed = false;

  let detachParentSignal: (() => void) | null = null;
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      const forwardAbort = () => {
        if (!committed) controller.abort();
      };
      options.signal.addEventListener('abort', forwardAbort, { once: true });
      detachParentSignal = () => options.signal?.removeEventListener('abort', forwardAbort);
    }
  }

  let detachAbortRace: (() => void) | null = null;
  const abortRace = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) {
      reject(createAbortError());
      return;
    }
    const onAbort = () => {
      if (!committed) reject(createAbortError());
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    detachAbortRace = () => controller.signal.removeEventListener('abort', onAbort);
  });

  const downloadOptions: EpubDownloadOptions = {
    runId,
    archiveTarget: options.archiveTarget,
    siblingTargets: options.siblingTargets,
    onIrreversibleCommit: () => {
      committed = true;
      detachAbortRace?.();
      options.onCommit?.();
    },
  };
  const transferPromise = downloadEpub(
    options.downloadUrl,
    options.apiKey,
    resolvedBookId,
    (percent) => {
      if (!controller.signal.aborted) options.onProgress?.(percent);
    },
    options.serverOrigin,
    options.beforeTransfer,
    controller.signal,
    downloadOptions,
  );
  void transferPromise.catch(() => {});

  const result = Promise.race([transferPromise, abortRace]).finally(() => {
    detachAbortRace?.();
    detachParentSignal?.();
  });

  return {
    runId,
    targetPath,
    temporaryPath,
    signal: controller.signal,
    get committed() {
      return committed;
    },
    result,
    abort: () => {
      if (!committed) controller.abort();
    },
  };
}
