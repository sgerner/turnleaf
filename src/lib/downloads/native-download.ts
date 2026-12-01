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
  if (!bookId || bookId === '.' || bookId === '..' || /[\\/\0]/.test(bookId)) {
    throw new Error('Invalid EPUB file name.');
  }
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
  isCancelled?: (() => boolean) | undefined;
  onHop?: ((url: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
}): Promise<void> {
  const cancelled = () => options.signal?.aborted === true || options.isCancelled?.() === true;
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (cancelled()) throw new DOMException('Aborted', 'AbortError');
    if (options.beforeTransfer && !(await options.beforeTransfer(options.signal))) {
      if (cancelled()) throw new DOMException('Aborted', 'AbortError');
      throw new EpubTransferError(undefined, true, true);
    }
    if (cancelled()) throw new DOMException('Aborted', 'AbortError');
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
      if (cancelled()) throw new DOMException('Aborted', 'AbortError');
      return;
    } catch (error) {
      if (cancelled()) throw new DOMException('Aborted', 'AbortError');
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
  const isClearedIntent = () => ownerToken < clearedIntentWatermark;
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
            isCancelled: () => signal?.aborted === true || !isCurrentIntent(),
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

export async function cacheCover(
  downloadUrl: string,
  apiKey: string,
  seriesId: number,
  signal?: AbortSignal,
  cacheNamespace = 'default',
  allowDownload: boolean | (() => boolean | Promise<boolean>) = true,
  serverOrigin?: string,
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
): Promise<string> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita cover address.',
  );
  const namespace = safeCoverNamespace(cacheNamespace);
  const directory = `covers/${namespace}`;
  const path = `${directory}/${seriesId}.img`;
  const valid = await statDataPath(path).catch(() => null);
  if (!valid || valid.type !== 'file' || valid.size === 0) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const canDownload = typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!canDownload) throw new Error('Offline');
    await stagePartialFile({
      directory,
      finalPath: path,
      clearExistingPartial: true,
      transfer: async (temporaryUri) => {
        await downloadFileWithRedirects({
          initialUrl: target.url,
          normalizedInitialUrl: target.normalizedUrl,
          serverOrigin: target.serverOrigin,
          path: temporaryUri,
          apiKey,
          connectTimeout: 5_000,
          readTimeout: 5_000,
          signal,
          beforeTransfer,
        });
      },
      verify: (downloaded) => {
        if (downloaded.type !== 'file' || downloaded.size === 0)
          throw new Error('Kavita returned an empty cover.');
      },
    });
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (valid?.type === 'file' && valid.size > 0 && valid.uri) {
    return Capacitor.convertFileSrc(valid.uri);
  }
  const { webViewUrl } = await resolveDataFileUrls(path);
  return webViewUrl;
}

export async function clearDownloadedBooks(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  while (activeBulkClear) {
    await activeBulkClear.catch(() => {});
  }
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
}

export async function clearCoverCache(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await rmdirDataDirectory('covers').catch(() => {});
}
