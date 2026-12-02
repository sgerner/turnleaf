import { Capacitor } from '@capacitor/core';
import { FileTransfer } from '@capacitor/file-transfer';
import {
  Directory,
  Filesystem,
  type GetUriResult,
  type ReadFileResult,
  type ReaddirResult,
  type StatResult,
  type WriteFileResult,
} from '@capacitor/filesystem';
import { recordDiagnostic } from '../diagnostics/log';
import {
  advanceRedirect,
  assertSafeTransferTarget,
  createRedirectState,
  KavitaError,
  nativeHeader,
} from '../kavita/redirects';
import { EpubValidationError, validateEpubArchive } from './epub-validation';
import { assertSafeBookFileId, isServerBookDownloadPath, isServerBookFileName } from './book-paths';

export { isServerBookDownloadPath, isServerBookFileName };

const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
export const EPUB_DOWNLOAD_ENDPOINT = '/api/Download/chapter';
export const EPUB_CONNECT_TIMEOUT_MS = 10_000;
export const EPUB_READ_TIMEOUT_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);
let interruptedDownloadCleanup: Promise<void> | undefined;
let transferAttemptCounter = 0;
let pathOwnerCounter = 0;
let clearedIntentWatermark = 0;
const clearedServerWatermarks = new Map<string, number>();
const latestIntentByPath = new Map<string, number>();
const committedOwnerByPath = new Map<string, number>();
const bookFileLocks = new Map<string, Promise<void>>();
let activeBulkClear: Promise<void> | null = null;

interface AttemptState {
  readonly id: number;
  readonly path: string;
  pendingOp: Promise<unknown> | null;
  disposed: boolean;
  committed: boolean;
}

async function waitForBookFileLocks(): Promise<void> {
  while (bookFileLocks.size > 0) {
    await Promise.all([...bookFileLocks.values()]);
  }
}

async function withBookFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  while (activeBulkClear) {
    await activeBulkClear.catch(() => {});
  }
  const previous = bookFileLocks.get(path) ?? Promise.resolve();
  const result = previous.then(work, work);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  bookFileLocks.set(path, settled);
  void settled.finally(() => {
    if (bookFileLocks.get(path) === settled) {
      bookFileLocks.delete(path);
    }
  });
  return result;
}

function runAttemptOp<T>(attempt: AttemptState, op: Promise<T>, signal?: AbortSignal): Promise<T> {
  const tracked = op.finally(() => {
    if (attempt.pendingOp === tracked) {
      attempt.pendingOp = null;
    }
  });
  tracked.catch(() => {});
  attempt.pendingOp = tracked;
  return raceWithAbort(tracked, signal);
}

async function disposeAttempt(attempt: AttemptState | null): Promise<void> {
  if (!attempt || attempt.disposed || attempt.committed) return;
  attempt.disposed = true;
  const deletePartial = () => {
    if (attempt.committed) return Promise.resolve();
    return deleteDataFileQuietly(attempt.path);
  };
  if (attempt.pendingOp) {
    void attempt.pendingOp.then(deletePartial, deletePartial);
    return;
  }
  await deletePartial();
}

export class EpubTransferError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly connectionFailed: boolean,
    readonly transportDenied = false,
    readonly timedOut = false,
  ) {
    super('The EPUB transfer failed.');
  }
}

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isTimeoutFailure(error: unknown): boolean {
  const failure = error as {
    code?: unknown;
    message?: unknown;
    data?: { exception?: unknown };
  } | null;
  const text = `${typeof failure?.message === 'string' ? failure.message : ''} ${
    typeof failure?.data?.exception === 'string' ? failure.data.exception : ''
  }`;
  return /timed?\s*out|timeout/i.test(text);
}

function statDataPath(path: string): Promise<StatResult> {
  return Filesystem.stat({ path, directory: Directory.Data });
}

function getDataUri(path: string): Promise<GetUriResult> {
  return Filesystem.getUri({ path, directory: Directory.Data });
}

function readDataFile(path: string, offset: number, length: number): Promise<ReadFileResult> {
  return Filesystem.readFile({ path, directory: Directory.Data, offset, length });
}

function writeDataFile(path: string, data: string): Promise<WriteFileResult> {
  return Filesystem.writeFile({ path, directory: Directory.Data, data });
}

function renameDataPath(from: string, to: string): Promise<void> {
  return Filesystem.rename({ from, to, directory: Directory.Data });
}

function deleteDataFile(path: string): Promise<void> {
  return Filesystem.deleteFile({ path, directory: Directory.Data });
}

function deleteDataFileQuietly(path: string): Promise<void> {
  return deleteDataFile(path).catch(() => {});
}

function mkdirDataDirectory(path: string): Promise<void> {
  return Filesystem.mkdir({ path, directory: Directory.Data, recursive: true });
}

function readdirDataDirectory(path: string): Promise<ReaddirResult> {
  return Filesystem.readdir({ path, directory: Directory.Data });
}

function rmdirDataDirectory(path: string): Promise<void> {
  return Filesystem.rmdir({ path, directory: Directory.Data, recursive: true });
}

async function resolveDataFileUrls(
  path: string,
): Promise<{ nativeUri: string; webViewUrl: string }> {
  const { uri } = await getDataUri(path);
  return {
    nativeUri: uri,
    webViewUrl: Capacitor.convertFileSrc(uri),
  };
}

function decodeNativeBytes(data: string | Blob): Uint8Array {
  if (typeof data !== 'string') throw new Error('The native EPUB could not be inspected.');
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function readNativeRange(path: string, offset: number, length: number): Promise<Uint8Array> {
  const result = await readDataFile(path, offset, length);
  const bytes = decodeNativeBytes(result.data);
  if (bytes.length !== length) throw new Error('The native EPUB read was incomplete.');
  return bytes;
}

function assertSafeBookId(bookId: string): void {
  assertSafeBookFileId(bookId);
}

function assertSafeBookPath(path: string): void {
  const segments = path.split('/');
  if (
    !path.startsWith(`${BOOK_DIRECTORY}/`) ||
    segments.some((segment) => !segment || segment === '.' || segment === '..') ||
    path.includes('\\') ||
    segments.at(-1)?.toLowerCase().endsWith('.epub') !== true
  ) {
    throw new Error('Invalid downloaded EPUB path.');
  }
}

function safeCoverNamespace(value: string): string {
  const normalized = value.replace(/[^a-z0-9_-]+/gi, '_').replace(/^\.+|\.+$/g, '');
  return normalized.slice(0, 80) || 'default';
}

export interface DownloadedBookFile {
  relativePath: string;
  nativeUri: string;
  webViewUrl: string;
  size: number;
  transferredSize?: number;
  ownerToken?: number | undefined;
}

export interface DownloadEpubOptions {
  signal?: AbortSignal | undefined;
  preserveExistingOnAbort?: boolean | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
}

export interface LocalBookFile {
  relativePath: string;
  size: number;
}

export function bookDownloadPath(bookId: string): string | null {
  const fileId = bookId.replaceAll(':', '-');
  try {
    assertSafeBookId(fileId);
  } catch {
    return null;
  }
  return `${BOOK_DIRECTORY}/${fileId}.epub`;
}

export async function listDownloadedEpubs(): Promise<LocalBookFile[] | null> {
  if (!Capacitor.isNativePlatform()) return null;
  while (activeBulkClear) {
    await activeBulkClear.catch(() => {});
  }
  await waitForBookFileLocks();
  try {
    const { files } = await readdirDataDirectory(BOOK_DIRECTORY);
    const epubs: LocalBookFile[] = [];
    for (const file of files) {
      if (
        file.type !== 'file' ||
        file.name.endsWith(PARTIAL_SUFFIX) ||
        !file.name.toLowerCase().endsWith('.epub')
      ) {
        continue;
      }
      const relativePath = `${BOOK_DIRECTORY}/${file.name}`;
      try {
        assertSafeBookPath(relativePath);
      } catch {
        continue;
      }
      epubs.push({
        relativePath,
        size: Number.isFinite(file.size) && file.size > 0 ? file.size : 0,
      });
    }
    return epubs;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return [];
    throw error;
  }
}

async function ensureDataDirectory(path: string): Promise<void> {
  const existing = await statDataPath(path).catch(() => null);
  if (existing?.type === 'directory') return;
  try {
    await mkdirDataDirectory(path);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'OS-PLUG-FILE-0010') throw error;
  }
}

async function stagePartialFile<T = void>(options: {
  directory: string;
  finalPath: string;
  clearExistingPartial?: boolean;
  transfer: (temporaryUri: string, temporaryPath: string) => Promise<void>;
  verify: (stat: StatResult, temporaryPath: string) => Promise<T> | T;
  publish?: (temporaryPath: string, verified: T) => Promise<T>;
}): Promise<T> {
  const temporaryPath = `${options.finalPath}${PARTIAL_SUFFIX}`;
  await ensureDataDirectory(options.directory);
  if (options.clearExistingPartial) {
    await deleteDataFileQuietly(temporaryPath);
  }
  const destination = await getDataUri(temporaryPath);
  try {
    await options.transfer(destination.uri, temporaryPath);
    const stat = await statDataPath(temporaryPath);
    const verified = await options.verify(stat, temporaryPath);
    if (options.publish) {
      return await options.publish(temporaryPath, verified);
    }
    await renameDataPath(temporaryPath, options.finalPath);
    return verified;
  } catch (error) {
    await deleteDataFileQuietly(temporaryPath);
    throw error;
  }
}

export function cleanupInterruptedEpubDownloads(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve();
  // Each native transfer waits for the same startup pass before writing a partial file.
  interruptedDownloadCleanup ??= (async () => {
    try {
      const { files } = await readdirDataDirectory(BOOK_DIRECTORY);
      for (const file of files) {
        if (file.type !== 'file' || !file.name.endsWith(`.epub${PARTIAL_SUFFIX}`)) continue;
        const path = `${BOOK_DIRECTORY}/${file.name}`;
        await deleteDataFileQuietly(path);
      }
    } catch {
      // The books directory may not exist yet. Cleanup must never block a new transfer.
    }
  })();
  return interruptedDownloadCleanup;
}

interface NativeTransferFailure {
  code?: unknown;
  data?: {
    code?: unknown;
    httpStatus?: unknown;
    headers?: unknown;
  };
}

function readTransferFailure(error: unknown): {
  code: string | undefined;
  status: number | undefined;
  headers: Record<string, unknown> | null;
} {
  const failure = error as NativeTransferFailure | null;
  const code =
    typeof failure?.code === 'string'
      ? failure.code
      : typeof failure?.data?.code === 'string'
        ? failure.data.code
        : undefined;
  const httpStatus = failure?.data?.httpStatus;
  const status =
    typeof httpStatus === 'number' &&
    Number.isInteger(httpStatus) &&
    httpStatus >= 100 &&
    httpStatus <= 599
      ? httpStatus
      : undefined;
  const headers =
    failure?.data?.headers && typeof failure.data.headers === 'object'
      ? (failure.data.headers as Record<string, unknown>)
      : null;
  return { code, status, headers };
}

async function downloadFileWithRedirects(options: {
  initialUrl: string;
  normalizedInitialUrl: string;
  serverOrigin: string;
  path: string;
  apiKey: string;
  progress?: boolean;
  connectTimeout?: number;
  readTimeout?: number;
  signal?: AbortSignal | undefined;
  isAborted?: (() => boolean) | undefined;
  onHop?: ((url: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
}): Promise<void> {
  const aborted = () => Boolean(options.signal?.aborted) || options.isAborted?.() === true;
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (aborted()) throw new DOMException('Aborted', 'AbortError');
    if (options.beforeTransfer && !(await options.beforeTransfer(options.signal))) {
      if (aborted()) throw new DOMException('Aborted', 'AbortError');
      throw new EpubTransferError(undefined, true, true);
    }
    if (aborted()) throw new DOMException('Aborted', 'AbortError');
    options.onHop?.(redirects.currentUrl);
    try {
      await FileTransfer.downloadFile({
        url: redirects.currentUrl,
        path: options.path,
        headers: { 'x-api-key': options.apiKey },
        disableRedirects: true,
        ...(options.progress ? { progress: true } : {}),
        ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
        ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
      });
      if (aborted()) throw new DOMException('Aborted', 'AbortError');
      return;
    } catch (error) {
      if (aborted()) throw new DOMException('Aborted', 'AbortError');
      const { code, status, headers } = readTransferFailure(error);
      if (code === 'OS-PLUG-FLTR-0010' && status !== undefined && status >= 300 && status < 400) {
        const nextUrl = advanceRedirect(redirects, status, nativeHeader(headers, 'location'));
        if (nextUrl) continue;
      }
      throw error;
    }
  }
}

export async function downloadEpub(
  downloadUrl: string,
  apiKey: string,
  bookId: string,
  onProgress?: (percent: number) => void,
  serverOrigin?: string,
  optionsOrBeforeTransfer?:
    DownloadEpubOptions | ((signal?: AbortSignal) => Promise<boolean> | boolean),
): Promise<DownloadedBookFile> {
  const options: DownloadEpubOptions | undefined =
    typeof optionsOrBeforeTransfer === 'function'
      ? { beforeTransfer: optionsOrBeforeTransfer }
      : optionsOrBeforeTransfer;
  const signal = options?.signal;
  const beforeTransfer = options?.beforeTransfer;
  if (!Capacitor.isNativePlatform()) throw new Error('Downloads require the native application.');
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita download address.',
  );
  assertSafeBookId(bookId);
  throwIfAborted(signal);

  const finalPath = `${BOOK_DIRECTORY}/${bookId}.epub`;
  pathOwnerCounter += 1;
  const ownerToken = pathOwnerCounter;
  latestIntentByPath.set(finalPath, ownerToken);
  const isClearedIntent = (): boolean => {
    if (ownerToken < clearedIntentWatermark) return true;
    for (const [clearedServerId, watermark] of clearedServerWatermarks) {
      if (ownerToken < watermark && isServerBookDownloadPath(finalPath, clearedServerId)) {
        return true;
      }
    }
    return false;
  };
  const isCurrentIntent = () =>
    !isClearedIntent() && latestIntentByPath.get(finalPath) === ownerToken;
  const throwIfCancelled = () => {
    if (signal?.aborted || !isCurrentIntent()) throw createAbortError();
  };

  let currentAttempt: AttemptState | null = null;
  let activeHopUrl = target.url;
  let listener: { remove: () => Promise<void> } | null = null;
  let listenerDisposed = false;

  try {
    await raceWithAbort(cleanupInterruptedEpubDownloads(), signal);
    throwIfCancelled();
    await raceWithAbort(ensureDataDirectory(BOOK_DIRECTORY), signal);
    throwIfCancelled();

    if (onProgress && typeof FileTransfer.addListener === 'function') {
      const registration = FileTransfer.addListener('progress', (event) => {
        if (
          !listenerDisposed &&
          !signal?.aborted &&
          isCurrentIntent() &&
          currentAttempt !== null &&
          !currentAttempt.disposed &&
          event.type === 'download' &&
          event.url === activeHopUrl &&
          event.lengthComputable &&
          event.contentLength > 0 &&
          Number.isFinite(event.bytes)
        ) {
          onProgress(
            Math.max(0, Math.min(100, Math.floor((event.bytes / event.contentLength) * 100))),
          );
        }
      }).then(
        async (handle) => {
          if (listenerDisposed || signal?.aborted || !isCurrentIntent()) {
            await handle.remove().catch(() => {});
            return null;
          }
          listener = handle;
          return handle;
        },
        () => null,
      );
      listener = await raceWithAbort(registration, signal);
      throwIfCancelled();
    }

    for (let attempt = 0; ; attempt += 1) {
      throwIfCancelled();
      transferAttemptCounter += 1;
      const attemptId = transferAttemptCounter;
      const attemptPath = `${BOOK_DIRECTORY}/${bookId}.${Date.now().toString(36)}-${attemptId}.epub${PARTIAL_SUFFIX}`;
      const attemptState: AttemptState = {
        id: attemptId,
        path: attemptPath,
        pendingOp: null,
        disposed: false,
        committed: false,
      };
      currentAttempt = attemptState;

      try {
        const destination = await raceWithAbort(getDataUri(attemptPath), signal);
        throwIfCancelled();
        await runAttemptOp(
          attemptState,
          downloadFileWithRedirects({
            initialUrl: target.url,
            normalizedInitialUrl: target.normalizedUrl,
            serverOrigin: target.serverOrigin,
            path: destination.uri,
            apiKey,
            progress: Boolean(listener),
            connectTimeout: EPUB_CONNECT_TIMEOUT_MS,
            readTimeout: EPUB_READ_TIMEOUT_MS,
            signal,
            isAborted: () => signal?.aborted === true || !isCurrentIntent(),
            onHop: (url) => {
              activeHopUrl = url;
            },
            beforeTransfer,
          }),
          signal,
        );
        throwIfCancelled();
        break;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted || !isCurrentIntent()) {
          throw createAbortError();
        }
        if (error instanceof KavitaError || error instanceof EpubTransferError) throw error;
        const { code, status } = readTransferFailure(error);
        const timedOut = status === undefined && isTimeoutFailure(error);
        const connectionFailed = code === 'OS-PLUG-FLTR-0008';
        const retryable =
          status === undefined ? connectionFailed || timedOut : RETRYABLE_HTTP_STATUSES.has(status);
        if (attempt > 0 || !retryable) {
          if (timedOut) {
            recordDiagnostic({
              category: 'download',
              endpoint: EPUB_DOWNLOAD_ENDPOINT,
              detail: 'download-timeout',
            });
          }
          throw new EpubTransferError(status, connectionFailed, false, timedOut);
        }

        await disposeAttempt(attemptState);
        currentAttempt = null;
        recordDiagnostic({
          category: 'download',
          endpoint: EPUB_DOWNLOAD_ENDPOINT,
          status,
          detail: 'download-retry',
        });
        await delayWithAbort(750, signal);
      }
    }

    if (!currentAttempt) throw createAbortError();
    const verifiedAttempt = currentAttempt;
    const verifiedPath = verifiedAttempt.path;
    throwIfCancelled();
    const stat = await runAttemptOp(verifiedAttempt, statDataPath(verifiedPath), signal);
    if (stat.type !== 'file') throw new EpubValidationError('Kavita did not return an EPUB file.');
    const readRange = (offset: number, length: number) =>
      readNativeRange(verifiedPath, offset, length);
    const repaired = await runAttemptOp(
      verifiedAttempt,
      validateEpubArchive(stat.size, readRange, true),
      signal,
    );
    if (repaired) {
      throwIfCancelled();
      let binary = '';
      for (let offset = 0; offset < repaired.length; offset += 8192) {
        binary += String.fromCharCode(...repaired.subarray(offset, offset + 8192));
      }
      await runAttemptOp(verifiedAttempt, writeDataFile(verifiedPath, btoa(binary)), signal);
      const written = await runAttemptOp(verifiedAttempt, statDataPath(verifiedPath), signal);
      if (written.type !== 'file' || written.size !== repaired.length) {
        throw new Error('The repaired EPUB could not be saved.');
      }
      await runAttemptOp(verifiedAttempt, validateEpubArchive(written.size, readRange), signal);
    }
    throwIfCancelled();
    let committedResult: DownloadedBookFile | null = null;
    const commitOp = withBookFileLock(finalPath, async () => {
      throwIfCancelled();
      const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
      throwIfCancelled();

      const previousCommittedOwner = committedOwnerByPath.get(finalPath);
      const backupPath = options?.preserveExistingOnAbort
        ? `${BOOK_DIRECTORY}/${bookId}.${ownerToken}.backup.epub${PARTIAL_SUFFIX}`
        : null;
      let backedUp = false;

      const restoreOrClearBackup = async (): Promise<void> => {
        if (!backupPath || !backedUp) return;
        backedUp = false;
        if (isClearedIntent()) {
          await deleteDataFileQuietly(finalPath);
          await deleteDataFileQuietly(backupPath);
          if (committedOwnerByPath.get(finalPath) === ownerToken) {
            committedOwnerByPath.delete(finalPath);
          }
          return;
        }
        await deleteDataFileQuietly(finalPath);
        try {
          await renameDataPath(backupPath, finalPath);
          if (previousCommittedOwner !== undefined) {
            committedOwnerByPath.set(finalPath, previousCommittedOwner);
          } else {
            committedOwnerByPath.delete(finalPath);
          }
        } catch {
          await deleteDataFileQuietly(backupPath);
        }
      };

      if (backupPath) {
        const existing = await statDataPath(finalPath).catch(() => null);
        if (existing?.type === 'file') {
          throwIfCancelled();
          try {
            await renameDataPath(finalPath, backupPath);
            backedUp = true;
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code !== 'OS-PLUG-FILE-0008') {
              throw error;
            }
          }
          if (signal?.aborted || !isCurrentIntent()) {
            await restoreOrClearBackup();
            throw createAbortError();
          }
        }
      }

      try {
        await renameDataPath(verifiedPath, finalPath);
      } catch (error) {
        await restoreOrClearBackup();
        throw error;
      }
      verifiedAttempt.committed = true;

      if (signal?.aborted || !isCurrentIntent()) {
        if (backedUp) {
          await restoreOrClearBackup();
        } else {
          await deleteDataFileQuietly(finalPath);
          if (committedOwnerByPath.get(finalPath) === ownerToken) {
            committedOwnerByPath.delete(finalPath);
          }
        }
        throw createAbortError();
      }

      committedOwnerByPath.set(finalPath, ownerToken);
      const result: DownloadedBookFile = {
        relativePath: finalPath,
        nativeUri,
        webViewUrl,
        size: repaired?.length ?? stat.size,
        transferredSize: stat.size,
        ownerToken,
      };
      committedResult = result;
      if (backupPath && backedUp) {
        backedUp = false;
        await deleteDataFileQuietly(backupPath);
      }
      return result;
    });
    try {
      return await runAttemptOp(verifiedAttempt, commitOp, signal);
    } catch (error) {
      if (committedResult && isAbortError(error)) {
        await commitOp;
        return committedResult;
      }
      throw error;
    }
  } catch (error) {
    await disposeAttempt(currentAttempt);
    if (isAbortError(error)) {
      recordDiagnostic({
        category: 'download',
        endpoint: EPUB_DOWNLOAD_ENDPOINT,
        detail: 'download-cancelled',
      });
    }
    throw error;
  } finally {
    listenerDisposed = true;
    await listener?.remove().catch(() => {});
  }
}

export async function verifyDownloadedEpub(
  relativePath: string,
): Promise<DownloadedBookFile | null> {
  try {
    assertSafeBookPath(relativePath);
  } catch {
    return null;
  }
  return withBookFileLock(relativePath, async () => {
    try {
      const stat = await statDataPath(relativePath);
      if (stat.type !== 'file') return null;
      await validateEpubArchive(stat.size, (offset, length) =>
        readNativeRange(relativePath, offset, length),
      );
      const { nativeUri, webViewUrl } = await resolveDataFileUrls(relativePath);
      return {
        relativePath,
        nativeUri,
        webViewUrl,
        size: stat.size,
      };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return null;
      if (!(error instanceof EpubValidationError)) throw error;
      await deleteDataFileQuietly(relativePath);
      committedOwnerByPath.delete(relativePath);
      return null;
    }
  });
}

export async function deleteDownloadedEpub(
  relativePath: string,
  expectedOwnerToken?: number,
): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  assertSafeBookPath(relativePath);
  if (expectedOwnerToken === undefined) {
    pathOwnerCounter += 1;
    latestIntentByPath.set(relativePath, pathOwnerCounter);
  }
  await withBookFileLock(relativePath, async () => {
    if (
      expectedOwnerToken !== undefined &&
      committedOwnerByPath.get(relativePath) !== expectedOwnerToken
    ) {
      return;
    }
    try {
      await deleteDataFile(relativePath);
      committedOwnerByPath.delete(relativePath);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') {
        committedOwnerByPath.delete(relativePath);
      }
      throw error;
    }
  });
}

const COVER_SLOT_KEY_PATTERN = /^s(\d+)-v(\d+)-c(\d+)\.([a-z]+)(?:--([a-z0-9_-]+))?$/i;

export interface ResolvedCoverCacheKey {
  fileName: string;
  slotPrefix: string | null;
  seriesId: number | null;
}

export type BeforeTransferCallback = (signal?: AbortSignal) => Promise<boolean> | boolean;
export type ResolveCurrentCoverKeyCallback = (
  slotPrefix: string,
) => number | string | null | undefined;

export interface CacheCoverOptions {
  offlineFallback?: boolean;
  beforeTransfer?: BeforeTransferCallback | undefined;
  resolveCurrentCoverKey?: ResolveCurrentCoverKeyCallback | undefined;
}

function safeCoverToken(value: string): string {
  const normalized = value.replace(/[^a-z0-9_-]+/gi, '_').replace(/^\.+|\.+$/g, '');
  if (!normalized) throw new Error('Invalid cover cache key.');
  return normalized.slice(0, 96);
}

export function resolveCoverCacheKey(coverKey: number | string): ResolvedCoverCacheKey {
  if (typeof coverKey === 'number') {
    if (!Number.isSafeInteger(coverKey) || coverKey < 0) {
      throw new Error('Invalid cover cache key.');
    }
    return {
      fileName: `${coverKey}.img`,
      slotPrefix: null,
      seriesId: coverKey,
    };
  }
  const trimmed = coverKey.trim();
  if (!trimmed) throw new Error('Invalid cover cache key.');
  const slotMatch = COVER_SLOT_KEY_PATTERN.exec(trimmed);
  if (slotMatch) {
    const seriesId = Number(slotMatch[1]);
    const volumeId = Number(slotMatch[2]);
    const chapterId = Number(slotMatch[3]);
    const rawRev = slotMatch[5] ?? null;
    if (
      Number.isSafeInteger(seriesId) &&
      Number.isSafeInteger(volumeId) &&
      Number.isSafeInteger(chapterId)
    ) {
      const slotPrefix = `s${seriesId}-v${volumeId}-c${chapterId}`;
      const rev = rawRev ? safeCoverToken(rawRev) : null;
      const fileName = rev ? `${slotPrefix}--${rev}.img` : `${slotPrefix}.img`;
      return {
        fileName,
        slotPrefix,
        seriesId: seriesId > 0 ? seriesId : null,
      };
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric) && numeric >= 0) {
      return {
        fileName: `${numeric}.img`,
        slotPrefix: null,
        seriesId: numeric,
      };
    }
  }
  const seriesMatch = /^s(\d+)-/i.exec(trimmed);
  const seriesId =
    seriesMatch && Number.isSafeInteger(Number(seriesMatch[1])) && Number(seriesMatch[1]) > 0
      ? Number(seriesMatch[1])
      : null;
  const separatorMatch = /^(.*?)(?:--|:|@)(.+)$/.exec(trimmed);
  if (separatorMatch && separatorMatch[1] && separatorMatch[2]) {
    const slotPrefix = safeCoverToken(separatorMatch[1]);
    const rev = safeCoverToken(separatorMatch[2]);
    return {
      fileName: `${slotPrefix}--${rev}.img`,
      slotPrefix,
      seriesId,
    };
  }
  const slotPrefix = safeCoverToken(trimmed);
  return {
    fileName: `${slotPrefix}.img`,
    slotPrefix,
    seriesId,
  };
}

function isSameCoverSlotFile(entryName: string, slotPrefix: string): boolean {
  return (
    entryName === `${slotPrefix}.img` ||
    (entryName.startsWith(`${slotPrefix}--`) &&
      entryName.endsWith('.img') &&
      !entryName.endsWith(`.img${PARTIAL_SUFFIX}`))
  );
}

const MAX_CONCURRENT_COVER_TRANSFERS = 6;

interface CoverTransferSubscriber {
  signal: AbortSignal | undefined;
  resolve: (url: string) => void;
  reject: (reason?: unknown) => void;
  cleanup?: (() => void) | undefined;
}

interface CoverTransferEntry {
  path: string;
  slotRevision: number;
  resolveCurrentCoverKey: ResolveCurrentCoverKeyCallback | undefined;
  subscribers: Set<CoverTransferSubscriber>;
  started: boolean;
  closing: boolean;
  aborted: boolean;
  work?: Promise<void> | undefined;
  execute: (isAborted: () => boolean) => Promise<string>;
}

interface CoverSlotState {
  authoritativeFileName: string;
  authoritativeRevision: number;
  publishedFileName: string | null;
  publishedRevision: number;
  pendingCommits: number;
  tail: Promise<void>;
}

const coverTransfers = new Map<string, CoverTransferEntry>();
const pendingCoverTransfers: CoverTransferEntry[] = [];
const activeCoverTransfers = new Set<Promise<void>>();
const coverSlots = new Map<string, CoverSlotState>();

function getOrCreateCoverSlot(slotKey: string, fileName: string): CoverSlotState {
  let slot = coverSlots.get(slotKey);
  if (!slot) {
    slot = {
      authoritativeFileName: fileName,
      authoritativeRevision: 1,
      publishedFileName: null,
      publishedRevision: 0,
      pendingCommits: 0,
      tail: Promise.resolve(),
    };
    coverSlots.set(slotKey, slot);
  }
  return slot;
}

function syncCoverSlotAuthority(
  slot: CoverSlotState,
  slotPrefix: string,
  resolveCurrentCoverKey?: ResolveCurrentCoverKeyCallback,
): string {
  if (resolveCurrentCoverKey) {
    try {
      const liveKey = resolveCurrentCoverKey(slotPrefix);
      if (liveKey !== null && liveKey !== undefined && String(liveKey).trim() !== '') {
        const resolved = resolveCoverCacheKey(liveKey);
        if (resolved.fileName !== slot.authoritativeFileName) {
          slot.authoritativeFileName = resolved.fileName;
          slot.authoritativeRevision += 1;
        }
        return slot.authoritativeFileName;
      }
    } catch {
      // Keep the latest slot revision recorded by cacheCover.
    }
  }
  return slot.authoritativeFileName;
}

function claimCoverSlotRevision(
  slotKey: string,
  slotPrefix: string,
  fileName: string,
  resolveCurrentCoverKey?: ResolveCurrentCoverKeyCallback,
): number {
  const slot = getOrCreateCoverSlot(slotKey, fileName);
  if (resolveCurrentCoverKey) {
    try {
      const liveKey = resolveCurrentCoverKey(slotPrefix);
      if (liveKey !== null && liveKey !== undefined && String(liveKey).trim() !== '') {
        const resolved = resolveCoverCacheKey(liveKey);
        if (resolved.fileName !== slot.authoritativeFileName) {
          slot.authoritativeFileName = resolved.fileName;
          slot.authoritativeRevision += 1;
        }
        return resolved.fileName === fileName ? slot.authoritativeRevision : 0;
      }
    } catch {
      // Fall back to monotonic call-order slot tracking.
    }
  }
  if (slot.authoritativeFileName !== fileName) {
    slot.authoritativeFileName = fileName;
    slot.authoritativeRevision += 1;
  }
  return slot.authoritativeRevision;
}

function markCoverSlotPublished(slotKey: string, fileName: string, revision: number): void {
  const slot = getOrCreateCoverSlot(slotKey, fileName);
  if (revision >= slot.publishedRevision) {
    slot.publishedRevision = revision;
    slot.publishedFileName = fileName;
  }
}

function withCoverSlotLock<T>(
  slotKey: string,
  fileName: string,
  fn: (slot: CoverSlotState) => Promise<T>,
): Promise<T> {
  const slot = getOrCreateCoverSlot(slotKey, fileName);
  slot.pendingCommits += 1;
  const run = slot.tail.then(async () => {
    try {
      return await fn(slot);
    } finally {
      slot.pendingCommits = Math.max(0, slot.pendingCommits - 1);
    }
  });
  slot.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function deleteSupersededCovers(
  directory: string,
  activeFileName: string,
  slotPrefix: string,
  getProtectedFileNames?: () => ReadonlySet<string>,
): Promise<void> {
  if (typeof Filesystem.readdir !== 'function') return;
  const listing = await readdirDataDirectory(directory).catch(() => null);
  if (!listing?.files) return;
  for (const file of listing.files) {
    const protectedNames = getProtectedFileNames?.();
    if (
      file.type !== 'file' ||
      file.name === activeFileName ||
      protectedNames?.has(file.name) ||
      !isSameCoverSlotFile(file.name, slotPrefix)
    ) {
      continue;
    }
    await deleteDataFileQuietly(`${directory}/${file.name}`);
  }
}

async function findOfflineCachedCover(
  directory: string,
  requestedFileName: string,
  slotPrefix: string | null,
  seriesId: number | null,
): Promise<string | null> {
  if (slotPrefix && typeof Filesystem.readdir === 'function') {
    const listing = await readdirDataDirectory(directory).catch(() => null);
    if (listing?.files) {
      const matches = listing.files
        .filter(
          (file) =>
            file.type === 'file' &&
            file.size > 0 &&
            file.name !== requestedFileName &&
            isSameCoverSlotFile(file.name, slotPrefix),
        )
        .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || b.name.localeCompare(a.name));
      const best = matches[0];
      if (best) {
        if (best.uri) return Capacitor.convertFileSrc(best.uri);
        const fallbackUri = await getDataUri(`${directory}/${best.name}`).catch(() => null);
        if (fallbackUri?.uri) return Capacitor.convertFileSrc(fallbackUri.uri);
      }
    }
  }
  if (seriesId !== null) {
    const legacyName = `${seriesId}.img`;
    if (legacyName !== requestedFileName) {
      const legacyPath = `${directory}/${legacyName}`;
      const legacy = await statDataPath(legacyPath).catch(() => null);
      if (legacy?.type === 'file' && legacy.size > 0) {
        if (legacy.uri) return Capacitor.convertFileSrc(legacy.uri);
        const legacyUri = await getDataUri(legacyPath).catch(() => null);
        if (legacyUri?.uri) return Capacitor.convertFileSrc(legacyUri.uri);
      }
    }
  }
  return null;
}

function pumpCoverTransfers(): void {
  while (
    activeCoverTransfers.size < MAX_CONCURRENT_COVER_TRANSFERS &&
    pendingCoverTransfers.length > 0
  ) {
    const next = pendingCoverTransfers.shift();
    if (!next) return;
    const hasLiveSubscriber =
      !next.aborted && [...next.subscribers].some((sub) => !sub.signal?.aborted);
    if (!hasLiveSubscriber) {
      next.closing = true;
      if (coverTransfers.get(next.path) === next) coverTransfers.delete(next.path);
      for (const sub of next.subscribers) {
        sub.cleanup?.();
        sub.reject(new DOMException('Aborted', 'AbortError'));
      }
      next.subscribers.clear();
      continue;
    }
    next.started = true;
    const isAborted = () =>
      next.aborted || [...next.subscribers].every((sub) => Boolean(sub.signal?.aborted));
    const work = Promise.resolve()
      .then(() => next.execute(isAborted))
      .then(
        (url) => {
          for (const sub of next.subscribers) {
            sub.cleanup?.();
            if (next.aborted || sub.signal?.aborted) {
              sub.reject(new DOMException('Aborted', 'AbortError'));
            } else {
              sub.resolve(url);
            }
          }
        },
        (error: unknown) => {
          for (const sub of next.subscribers) {
            sub.cleanup?.();
            if (next.aborted || sub.signal?.aborted) {
              sub.reject(new DOMException('Aborted', 'AbortError'));
            } else {
              sub.reject(error);
            }
          }
        },
      )
      .finally(() => {
        next.subscribers.clear();
        activeCoverTransfers.delete(work);
        if (coverTransfers.get(next.path) === next) coverTransfers.delete(next.path);
        pumpCoverTransfers();
      });
    next.work = work;
    activeCoverTransfers.add(work);
  }
}

async function readCachedCoverFile(path: string, signal?: AbortSignal): Promise<string | null> {
  const valid = await statDataPath(path).catch(() => null);
  if (!valid || valid.type !== 'file' || valid.size === 0) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (valid.uri) return Capacitor.convertFileSrc(valid.uri);
  const { webViewUrl } = await resolveDataFileUrls(path);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return webViewUrl;
}

async function verifySerializedSlotCacheHit(options: {
  slotKey: string;
  slotPrefix: string;
  directory: string;
  fileName: string;
  path: string;
  slotRevision: number;
  signal: AbortSignal | undefined;
  cleanupSuperseded: boolean;
  resolveCurrentCoverKey: ResolveCurrentCoverKeyCallback | undefined;
}): Promise<string | null> {
  return withCoverSlotLock(options.slotKey, options.fileName, async (slot) => {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const authoritativeFileName = syncCoverSlotAuthority(
      slot,
      options.slotPrefix,
      options.resolveCurrentCoverKey,
    );
    const effectiveRevision =
      authoritativeFileName === options.fileName
        ? Math.max(options.slotRevision, slot.authoritativeRevision)
        : options.slotRevision;
    if (
      effectiveRevision < slot.authoritativeRevision &&
      authoritativeFileName !== options.fileName
    ) {
      const existingAuthoritative = await readCachedCoverFile(
        `${options.directory}/${authoritativeFileName}`,
        options.signal,
      );
      if (existingAuthoritative !== null) {
        markCoverSlotPublished(options.slotKey, authoritativeFileName, slot.authoritativeRevision);
        return existingAuthoritative;
      }
    }
    const cached = await readCachedCoverFile(options.path, options.signal);
    if (cached === null) return null;
    markCoverSlotPublished(options.slotKey, options.fileName, effectiveRevision);
    if (options.cleanupSuperseded && authoritativeFileName === options.fileName) {
      await deleteSupersededCovers(options.directory, options.fileName, options.slotPrefix, () => {
        const latestAuthoritative = syncCoverSlotAuthority(
          slot,
          options.slotPrefix,
          options.resolveCurrentCoverKey,
        );
        return new Set(
          [options.fileName, latestAuthoritative, slot.publishedFileName].filter(
            (value): value is string => Boolean(value),
          ),
        );
      });
    }
    return cached;
  });
}

export async function cacheCover(
  downloadUrl: string | readonly string[],
  apiKey: string,
  coverKey: number | string,
  signal?: AbortSignal,
  cacheNamespace = 'default',
  allowDownload: boolean | (() => boolean | Promise<boolean>) = true,
  serverOrigin?: string,
  beforeTransferOrOptions?: BeforeTransferCallback | CacheCoverOptions | undefined,
  resolveCurrentCoverKeyArg?: ResolveCurrentCoverKeyCallback | undefined,
): Promise<string> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const options: CacheCoverOptions | undefined =
    typeof beforeTransferOrOptions === 'function'
      ? { beforeTransfer: beforeTransferOrOptions }
      : beforeTransferOrOptions;
  const beforeTransfer = options?.beforeTransfer;
  const resolveCurrentCoverKey = resolveCurrentCoverKeyArg ?? options?.resolveCurrentCoverKey;
  const candidateUrls = typeof downloadUrl === 'string' ? [downloadUrl] : [...downloadUrl];
  if (candidateUrls.length === 0) {
    throw new Error('Invalid Kavita cover address.');
  }
  const targets = candidateUrls.map((url) =>
    assertSafeTransferTarget(url, serverOrigin, 'Invalid Kavita cover address.'),
  );
  const { fileName, slotPrefix, seriesId } = resolveCoverCacheKey(coverKey);
  const namespace = safeCoverNamespace(cacheNamespace);
  const directory = `covers/${namespace}`;
  const path = `${directory}/${fileName}`;
  const slotKey = slotPrefix ? `${directory}/${slotPrefix}` : null;
  const slotRevision =
    slotKey && slotPrefix
      ? claimCoverSlotRevision(slotKey, slotPrefix, fileName, resolveCurrentCoverKey)
      : 0;

  const existingSlot = slotKey ? coverSlots.get(slotKey) : undefined;
  const needsSerializedCacheCheck =
    Boolean(slotKey && slotPrefix) &&
    Boolean(
      (existingSlot && existingSlot.pendingCommits > 0) ||
      (allowDownload !== false &&
        existingSlot?.publishedFileName &&
        existingSlot.publishedFileName !== fileName),
    );

  if (!needsSerializedCacheCheck) {
    const cached = await readCachedCoverFile(path, signal);
    if (cached !== null) {
      if (slotKey && slotPrefix) {
        const postStatSlot = getOrCreateCoverSlot(slotKey, fileName);
        if (postStatSlot.pendingCommits > 0) {
          const verifiedCached = await verifySerializedSlotCacheHit({
            slotKey,
            slotPrefix,
            directory,
            fileName,
            path,
            slotRevision,
            signal,
            cleanupSuperseded: allowDownload !== false,
            resolveCurrentCoverKey,
          });
          if (verifiedCached !== null) return verifiedCached;
        } else {
          const authoritativeFileName = syncCoverSlotAuthority(
            postStatSlot,
            slotPrefix,
            resolveCurrentCoverKey,
          );
          if (
            slotRevision >= postStatSlot.authoritativeRevision &&
            authoritativeFileName === fileName
          ) {
            markCoverSlotPublished(slotKey, fileName, slotRevision);
          }
          return cached;
        }
      } else {
        return cached;
      }
    }
  } else if (slotKey && slotPrefix) {
    const verifiedCached = await verifySerializedSlotCacheHit({
      slotKey,
      slotPrefix,
      directory,
      fileName,
      path,
      slotRevision,
      signal,
      cleanupSuperseded: allowDownload !== false,
      resolveCurrentCoverKey,
    });
    if (verifiedCached !== null) return verifiedCached;
  }

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const canDownload = typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!canDownload) {
    if (options?.offlineFallback !== false) {
      const fallback = await findOfflineCachedCover(directory, fileName, slotPrefix, seriesId);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (fallback) return fallback;
    }
    throw new Error('Offline');
  }

  const closingEntry = coverTransfers.get(path);
  if (closingEntry) {
    closingEntry.slotRevision = Math.max(closingEntry.slotRevision, slotRevision);
    if (resolveCurrentCoverKey) {
      closingEntry.resolveCurrentCoverKey = resolveCurrentCoverKey;
    }
  }
  if (closingEntry?.closing && closingEntry.work) {
    await closingEntry.work;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (slotKey && slotPrefix) {
      const settledVerified = await verifySerializedSlotCacheHit({
        slotKey,
        slotPrefix,
        directory,
        fileName,
        path,
        slotRevision,
        signal,
        cleanupSuperseded: true,
        resolveCurrentCoverKey,
      });
      if (settledVerified !== null) return settledVerified;
    } else {
      const settledCached = await readCachedCoverFile(path, signal);
      if (settledCached !== null) return settledCached;
    }
  }

  let entry = coverTransfers.get(path);
  if (entry && !entry.closing) {
    entry.slotRevision = Math.max(entry.slotRevision, slotRevision);
    if (resolveCurrentCoverKey) {
      entry.resolveCurrentCoverKey = resolveCurrentCoverKey;
    }
  }
  if (!entry || entry.closing) {
    const created: CoverTransferEntry = {
      path,
      slotRevision,
      resolveCurrentCoverKey,
      subscribers: new Set(),
      started: false,
      closing: false,
      aborted: false,
      execute: async (isAborted) => {
        if (isAborted()) throw new DOMException('Aborted', 'AbortError');
        try {
          return await stagePartialFile<string>({
            directory,
            finalPath: path,
            clearExistingPartial: true,
            transfer: async (temporaryUri, temporaryPath) => {
              for (let index = 0; index < targets.length; index += 1) {
                if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                const target = targets[index]!;
                try {
                  await downloadFileWithRedirects({
                    initialUrl: target.url,
                    normalizedInitialUrl: target.normalizedUrl,
                    serverOrigin: target.serverOrigin,
                    path: temporaryUri,
                    apiKey,
                    connectTimeout: 5_000,
                    readTimeout: 5_000,
                    isAborted,
                    beforeTransfer: beforeTransfer
                      ? (transferSignal) =>
                          !isAborted() && !transferSignal?.aborted && beforeTransfer(transferSignal)
                      : undefined,
                  });
                  created.closing = true;
                  break;
                } catch (error) {
                  if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                  const { status } = readTransferFailure(error);
                  if (status === 404 && index + 1 < targets.length) {
                    await deleteDataFileQuietly(temporaryPath);
                    continue;
                  }
                  throw error;
                }
              }
            },
            verify: (downloaded) => {
              if (downloaded.type !== 'file' || downloaded.size === 0)
                throw new Error('Kavita returned an empty cover.');
              return '';
            },
            publish: async (temporaryPath) => {
              if (isAborted()) throw new DOMException('Aborted', 'AbortError');
              if (!slotKey || !slotPrefix) {
                await renameDataPath(temporaryPath, path);
                const { webViewUrl } = await resolveDataFileUrls(path);
                return webViewUrl;
              }
              return withCoverSlotLock(slotKey, fileName, async (slot) => {
                if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                const authoritativeFileName = syncCoverSlotAuthority(
                  slot,
                  slotPrefix,
                  created.resolveCurrentCoverKey,
                );
                const effectiveRevision =
                  authoritativeFileName === fileName
                    ? Math.max(created.slotRevision, slot.authoritativeRevision)
                    : created.slotRevision;
                if (
                  effectiveRevision < slot.publishedRevision &&
                  slot.publishedFileName &&
                  slot.publishedFileName !== fileName
                ) {
                  const existingPublished = await readCachedCoverFile(
                    `${directory}/${slot.publishedFileName}`,
                  );
                  if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                  if (existingPublished !== null) {
                    await deleteDataFileQuietly(temporaryPath);
                    return existingPublished;
                  }
                }
                if (
                  effectiveRevision < slot.authoritativeRevision &&
                  authoritativeFileName !== fileName
                ) {
                  const existingAuthoritative = await readCachedCoverFile(
                    `${directory}/${authoritativeFileName}`,
                  );
                  if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                  if (existingAuthoritative !== null) {
                    markCoverSlotPublished(
                      slotKey,
                      authoritativeFileName,
                      slot.authoritativeRevision,
                    );
                    await deleteDataFileQuietly(temporaryPath);
                    return existingAuthoritative;
                  }
                }
                await renameDataPath(temporaryPath, path);
                markCoverSlotPublished(slotKey, fileName, effectiveRevision);
                await deleteSupersededCovers(directory, fileName, slotPrefix, () => {
                  const latestAuthoritative = syncCoverSlotAuthority(
                    slot,
                    slotPrefix,
                    created.resolveCurrentCoverKey,
                  );
                  return new Set(
                    [fileName, latestAuthoritative, slot.publishedFileName].filter(
                      (value): value is string => Boolean(value),
                    ),
                  );
                });
                const postCleanupAuthoritative = syncCoverSlotAuthority(
                  slot,
                  slotPrefix,
                  created.resolveCurrentCoverKey,
                );
                if (
                  effectiveRevision < slot.authoritativeRevision &&
                  postCleanupAuthoritative !== fileName
                ) {
                  const existingAuthoritative = await readCachedCoverFile(
                    `${directory}/${postCleanupAuthoritative}`,
                  );
                  if (existingAuthoritative !== null) {
                    markCoverSlotPublished(
                      slotKey,
                      postCleanupAuthoritative,
                      slot.authoritativeRevision,
                    );
                    return existingAuthoritative;
                  }
                }
                const { webViewUrl } = await resolveDataFileUrls(path);
                return webViewUrl;
              });
            },
          });
        } finally {
          created.closing = true;
        }
      },
    };
    entry = created;
    coverTransfers.set(path, entry);
    pendingCoverTransfers.push(entry);
  }

  const transferEntry = entry;
  let resolve!: (url: string) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<string>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  promise.catch(() => {});

  const subscriber: CoverTransferSubscriber = { signal, resolve, reject };
  if (signal) {
    const onAbort = () => {
      if (!transferEntry.started) {
        transferEntry.subscribers.delete(subscriber);
        subscriber.cleanup?.();
        reject(new DOMException('Aborted', 'AbortError'));
        if (transferEntry.subscribers.size === 0) {
          const queuedIndex = pendingCoverTransfers.indexOf(transferEntry);
          if (queuedIndex >= 0) pendingCoverTransfers.splice(queuedIndex, 1);
          if (coverTransfers.get(path) === transferEntry) coverTransfers.delete(path);
        }
      }
    };
    subscriber.cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
  }
  transferEntry.subscribers.add(subscriber);
  pumpCoverTransfers();
  return promise;
}

export interface ClearDownloadedBooksOptions {
  serverId?: string;
  trackedPaths?: readonly string[];
}

export async function clearDownloadedBooks(options?: ClearDownloadedBooksOptions): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  while (activeBulkClear) {
    await activeBulkClear.catch(() => {});
  }
  if (!options?.serverId) {
    pathOwnerCounter += 1;
    clearedIntentWatermark = pathOwnerCounter;
    for (const path of new Set([...committedOwnerByPath.keys(), ...latestIntentByPath.keys()])) {
      pathOwnerCounter += 1;
      latestIntentByPath.set(path, pathOwnerCounter);
    }
    const clearOp = (async () => {
      await waitForBookFileLocks();
      committedOwnerByPath.clear();
      try {
        await rmdirDataDirectory(BOOK_DIRECTORY);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
        throw error;
      }
    })();
    activeBulkClear = clearOp;
    try {
      await clearOp;
    } finally {
      if (activeBulkClear === clearOp) {
        activeBulkClear = null;
      }
    }
    return;
  }

  const targetServerId = options.serverId;
  const namespacePrefix = targetServerId.replaceAll(':', '-');
  assertSafeBookId(namespacePrefix);
  pathOwnerCounter += 1;
  clearedServerWatermarks.set(targetServerId, pathOwnerCounter);
  for (const path of new Set([...committedOwnerByPath.keys(), ...latestIntentByPath.keys()])) {
    if (!isServerBookDownloadPath(path, targetServerId)) continue;
    pathOwnerCounter += 1;
    latestIntentByPath.set(path, pathOwnerCounter);
  }
  const clearOp = (async () => {
    await waitForBookFileLocks();
    for (const path of committedOwnerByPath.keys()) {
      if (isServerBookDownloadPath(path, targetServerId)) {
        committedOwnerByPath.delete(path);
      }
    }
    const targets = new Set<string>();
    for (const trackedPath of options.trackedPaths ?? []) {
      if (!isServerBookDownloadPath(trackedPath, targetServerId)) continue;
      try {
        assertSafeBookPath(trackedPath);
        targets.add(trackedPath);
      } catch {
        // Ignore invalid or empty paths; directory scan still catches namespace files.
      }
    }

    try {
      const { files } = await readdirDataDirectory(BOOK_DIRECTORY);
      for (const file of files) {
        if (file.type !== 'file' || !isServerBookFileName(file.name, targetServerId)) continue;
        targets.add(`${BOOK_DIRECTORY}/${file.name}`);
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'OS-PLUG-FILE-0008') {
        throw error;
      }
    }

    let firstError: unknown = null;
    for (const path of targets) {
      try {
        await deleteDataFile(path);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') continue;
        firstError ??= error;
      }
    }
    if (firstError !== null) throw firstError;
  })();
  activeBulkClear = clearOp;
  try {
    await clearOp;
  } finally {
    if (activeBulkClear === clearOp) {
      activeBulkClear = null;
    }
  }
}

export async function clearCoverCache(serverId?: string): Promise<void> {
  const namespace = serverId === undefined ? null : safeCoverNamespace(serverId);
  const directory = namespace ? `covers/${namespace}` : 'covers';
  const isTarget = (path: string): boolean =>
    path === directory || path.startsWith(`${directory}/`);
  const isSlotTarget = (key: string): boolean => key.startsWith(`${directory}/`);

  if (!Capacitor.isNativePlatform()) {
    for (const key of coverSlots.keys()) {
      if (!namespace || isSlotTarget(key)) coverSlots.delete(key);
    }
    return;
  }

  for (const queued of [...pendingCoverTransfers]) {
    if (!isTarget(queued.path)) continue;
    queued.aborted = true;
    queued.closing = true;
    const queuedIndex = pendingCoverTransfers.indexOf(queued);
    if (queuedIndex >= 0) pendingCoverTransfers.splice(queuedIndex, 1);
    if (coverTransfers.get(queued.path) === queued) coverTransfers.delete(queued.path);
    for (const sub of queued.subscribers) {
      sub.cleanup?.();
      sub.reject(new DOMException('Aborted', 'AbortError'));
    }
    queued.subscribers.clear();
  }

  const activeEntries = (): CoverTransferEntry[] =>
    [...coverTransfers.values()].filter((entry) => isTarget(entry.path));
  for (const activeEntry of activeEntries()) activeEntry.aborted = true;

  const pendingSlots = (): CoverSlotState[] =>
    [...coverSlots.entries()]
      .filter(([key, slot]) => isSlotTarget(key) && slot.pendingCommits > 0)
      .map(([, slot]) => slot);
  while (activeEntries().length > 0 || pendingSlots().length > 0) {
    const work = activeEntries().flatMap((entry) => (entry.work ? [entry.work] : []));
    const slots = pendingSlots().map((slot) => slot.tail);
    if (work.length === 0 && slots.length === 0) break;
    await Promise.allSettled([...work, ...slots]);
  }

  for (const key of coverSlots.keys()) {
    if (!namespace || isSlotTarget(key)) coverSlots.delete(key);
  }
  try {
    await rmdirDataDirectory(directory);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
    if (namespace !== null) throw error;
  }
}
