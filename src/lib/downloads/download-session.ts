import { downloadEpub, type DownloadedBookFile, type EpubDownloadOptions } from './native-download';

let sessionSequence = 0;

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export interface EpubDownloadSession {
  runId: string;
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
  onProgress?: ((percent: number) => void) | undefined;
  serverOrigin?: string | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
  credentialEpoch?: number | undefined;
  canDispatch?: (() => boolean) | undefined;
  signal?: AbortSignal | undefined;
  onCommit?: () => void;
  archiveTarget?: EpubDownloadOptions['archiveTarget'];
}): EpubDownloadSession {
  const runId = `${Date.now().toString(36)}-${++sessionSequence}`;
  const temporaryPath = `books/${options.bookId}.${runId}.epub.partial`;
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
    credentialEpoch: options.credentialEpoch,
    canDispatch: options.canDispatch,
    archiveTarget: options.archiveTarget,
    onIrreversibleCommit: () => {
      committed = true;
      detachAbortRace?.();
      options.onCommit?.();
    },
  };
  const transferPromise = downloadEpub(
    options.downloadUrl,
    options.apiKey,
    options.bookId,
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
