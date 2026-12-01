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
export const EPUB_CONNECT_TIMEOUT_MS = 12_000;
export const EPUB_READ_TIMEOUT_MS = 15_000;
export const EPUB_RETRY_DELAY_MS = 750;
const RETRYABLE_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);
const activePartialPaths = new Set<string>();
let activePartialSweep: Promise<void> | null = null;
let downloadRunSequence = 0;
const bookPathLocks = new Map<string, Promise<void>>();
let bulkClearChain: Promise<void> = Promise.resolve();
let activeBulkClears = 0;
let cleanupFenceEpoch = 0;
const pathInvalidateEpoch = new Map<string, number>();
const rolledBackInvalidateEpoch = new Map<string, number>();
const latestDownloadIntentByPath = new Map<string, number>();

async function withBookPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  if (activeBulkClears > 0) {
    await bulkClearChain;
  }
  const previous = bookPathLocks.get(path);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous ? previous.then(() => current) : current;
  bookPathLocks.set(path, tail);
  if (previous) {
    await previous;
  }
  try {
    return await task();
  } finally {
    release();
    if (bookPathLocks.get(path) === tail) {
      bookPathLocks.delete(path);
    }
  }
}

async function withBulkBookCleanupLock<T>(task: () => Promise<T>): Promise<T> {
  cleanupFenceEpoch += 1;
  activeBulkClears += 1;
  const previousBulk = bulkClearChain;
  let releaseBulk!: () => void;
  const currentBulk = new Promise<void>((resolve) => {
    releaseBulk = resolve;
  });
  const chainedBulk = previousBulk.then(() => currentBulk);
  bulkClearChain = chainedBulk;
  await previousBulk;
  try {
    while (bookPathLocks.size > 0) {
      await Promise.allSettled([...bookPathLocks.values()]);
    }
    if (activePartialSweep) {
      await activePartialSweep.catch(() => {});
    }
    return await task();
  } finally {
    activeBulkClears -= 1;
    releaseBulk();
    if (bulkClearChain === chainedBulk) {
      bulkClearChain = Promise.resolve();
    }
  }
}

interface NetworkStatusPlugin {
  getStatus: () => Promise<{ connected: boolean; connectionType?: string }>;
}

const networkPluginReady: Promise<NetworkStatusPlugin | null> = (async () => {
  try {
    const mod = await import('@capacitor/network');
    const plugin = mod.Network;
    if (!plugin || typeof plugin.getStatus !== 'function') return null;
    if (typeof window === 'undefined') {
      await plugin.getStatus().catch(() => {});
    }
    return { getStatus: () => plugin.getStatus() };
  } catch {
    return null;
  }
})();

function resolveNetworkPlugin(): Promise<NetworkStatusPlugin | null> {
  return networkPluginReady;
}

function createAbortError(): DOMException {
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

async function assertTransferOnline(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw createAbortError();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new KavitaError('Kavita could not be reached while offline.', 'network');
  }
  if (!Capacitor.isNativePlatform()) return;
  const network = await resolveNetworkPlugin();
  if (!network) return;
  let status: { connected: boolean; connectionType?: string };
  try {
    status = await network.getStatus();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (
      code === 'UNIMPLEMENTED' ||
      code === 'UNAVAILABLE' ||
      (typeof window === 'undefined' && error instanceof ReferenceError)
    ) {
      return;
    }
    if (signal?.aborted) throw createAbortError();
    throw new KavitaError('Kavita could not be reached while offline.', 'network', undefined, true);
  }
  if (signal?.aborted) throw createAbortError();
  const hasTransport =
    status.connectionType === undefined
      ? Boolean(status.connected)
      : status.connectionType !== 'none';
  if (!hasTransport || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    throw new KavitaError('Kavita could not be reached while offline.', 'network', undefined, true);
  }
}

function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class EpubTransferError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly connectionFailed: boolean,
    readonly transportDenied = false,
  ) {
    super('The EPUB transfer failed.');
  }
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
  if (activeBulkClears > 0) {
    await bulkClearChain;
  }
  while (bookPathLocks.size > 0) {
    await Promise.allSettled([...bookPathLocks.values()]);
  }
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

function assertSafeRunId(runId: string): void {
  if (!/^[a-z0-9_-]{1,64}$/i.test(runId)) {
    throw new Error('Invalid EPUB transfer session identifier.');
  }
}

export type BeforeTransferCheck = (signal?: AbortSignal) => Promise<boolean> | boolean;

export interface EpubDownloadOptions {
  onProgress?: ((percent: number) => void) | undefined;
  serverOrigin?: string | undefined;
  signal?: AbortSignal | undefined;
  runId?: string | undefined;
  beforeTransfer?: BeforeTransferCheck | undefined;
  /**
   * Invoked synchronously inside the per-book path lock at the exact point
   * publication becomes irreversible: immediately after `Filesystem.rename`
   * places the validated archive at `books/<bookId>.epub` with no prior abort,
   * replacement download, per-book deletion, or bulk cleanup fence.
   */
  onIrreversibleCommit?: (() => void) | undefined;
}

export interface EpubDownloadSession {
  readonly runId: string;
  readonly temporaryPath: string;
  readonly signal: AbortSignal;
  readonly committed: boolean;
  readonly result: Promise<DownloadedBookFile>;
  abort: () => void;
}

async function stagePartialFile<T = void>(options: {
  directory: string;
  finalPath: string;
  temporaryPath?: string | undefined;
  clearExistingPartial?: boolean | undefined;
  signal?: AbortSignal | undefined;
  transfer: (temporaryUri: string, temporaryPath: string) => Promise<void>;
  verify: (stat: StatResult, temporaryPath: string) => Promise<T> | T;
}): Promise<T> {
  const temporaryPath = options.temporaryPath ?? `${options.finalPath}${PARTIAL_SUFFIX}`;
  await ensureDataDirectory(options.directory);
  if (options.signal?.aborted) throw createAbortError();
  if (options.clearExistingPartial) {
    await deleteDataFileQuietly(temporaryPath);
  }
  const destination = await getDataUri(temporaryPath);
  try {
    await options.transfer(destination.uri, temporaryPath);
    if (options.signal?.aborted) throw createAbortError();
    const stat = await statDataPath(temporaryPath);
    if (options.signal?.aborted) throw createAbortError();
    const verified = await options.verify(stat, temporaryPath);
    if (options.signal?.aborted) throw createAbortError();
    await renameDataPath(temporaryPath, options.finalPath);
    return verified;
  } catch (error) {
    await deleteDataFileQuietly(temporaryPath);
    throw error;
  }
}

function sweepOrphanedPartialFiles(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve();
  if (typeof Filesystem.readdir !== 'function') return Promise.resolve();
  if (activeBulkClears > 0) return Promise.resolve();
  if (activePartialSweep) return activePartialSweep;
  activePartialSweep = (async () => {
    try {
      if (activeBulkClears > 0) return;
      const { files } = await readdirDataDirectory(BOOK_DIRECTORY);
      for (const file of files) {
        if (activeBulkClears > 0) return;
        if (file.type !== 'file' || !file.name.endsWith(PARTIAL_SUFFIX)) continue;
        const path = `${BOOK_DIRECTORY}/${file.name}`;
        if (activePartialPaths.has(path)) continue;
        await deleteDataFileQuietly(path);
      }
    } catch {
      // The books directory may not exist yet. Cleanup must never block a new transfer.
    }
  })().finally(() => {
    activePartialSweep = null;
  });
  return activePartialSweep;
}

export function cleanupInterruptedEpubDownloads(): Promise<void> {
  return sweepOrphanedPartialFiles();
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

interface SpawnedTransferHandle {
  promise: Promise<unknown>;
  settled: boolean;
}

function runBoundedTransfer<T>(
  startTransfer: () => Promise<T>,
  options: {
    connectTimeout?: number | undefined;
    readTimeout?: number | undefined;
    signal?: AbortSignal | undefined;
    registerActivityReset?: ((reset: (() => void) | null) => void) | undefined;
    onTransferSpawned?: ((transfer: SpawnedTransferHandle) => void) | undefined;
  },
): Promise<T> {
  if (options.signal?.aborted) return Promise.reject(createAbortError());
  const rawPromise = startTransfer();
  const handle: SpawnedTransferHandle = { promise: Promise.resolve(), settled: false };
  const trackedPromise = rawPromise.then(
    (value) => {
      handle.settled = true;
      return value;
    },
    (error) => {
      handle.settled = true;
      throw error;
    },
  );
  handle.promise = trackedPromise;
  void trackedPromise.catch(() => {});
  options.onTransferSpawned?.(handle);

  const hasWatchdog = options.connectTimeout !== undefined || options.readTimeout !== undefined;
  if (!options.signal && !hasWatchdog) {
    return trackedPromise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      options.registerActivityReset?.(null);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    const armWatchdog = (timeoutMs: number) => {
      if (settled) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject({ code: 'OS-PLUG-FLTR-0008' });
      }, timeoutMs);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (hasWatchdog) {
      const initialTimeoutMs = (options.connectTimeout ?? 0) + (options.readTimeout ?? 0);
      const readIdleMs = options.readTimeout ?? options.connectTimeout ?? EPUB_READ_TIMEOUT_MS;
      if (initialTimeoutMs > 0) {
        armWatchdog(initialTimeoutMs);
        options.registerActivityReset?.(() => armWatchdog(readIdleMs));
      }
    }

    trackedPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (options.signal?.aborted) {
          reject(createAbortError());
          return;
        }
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (options.signal?.aborted) {
          reject(createAbortError());
          return;
        }
        reject(error);
      },
    );
  });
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
  onHop?: ((url: string) => void) | undefined;
  registerActivityReset?: ((reset: (() => void) | null) => void) | undefined;
  onTransferSpawned?: ((transfer: SpawnedTransferHandle) => void) | undefined;
  beforeTransfer?: BeforeTransferCheck | undefined;
}): Promise<void> {
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (options.signal?.aborted) throw createAbortError();
    if (options.beforeTransfer) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new EpubTransferError(undefined, true, true);
      }
      if (!(await options.beforeTransfer(options.signal))) {
        if (options.signal?.aborted) throw createAbortError();
        throw new EpubTransferError(undefined, true, true);
      }
    } else {
      await assertTransferOnline(options.signal);
    }
    if (options.signal?.aborted) throw createAbortError();
    options.onHop?.(redirects.currentUrl);
    try {
      await runBoundedTransfer(
        () =>
          FileTransfer.downloadFile({
            url: redirects.currentUrl,
            path: options.path,
            headers: { 'x-api-key': options.apiKey },
            disableRedirects: true,
            ...(options.progress ? { progress: true } : {}),
            ...(options.connectTimeout !== undefined
              ? { connectTimeout: options.connectTimeout }
              : {}),
            ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
          }),
        {
          connectTimeout: options.connectTimeout,
          readTimeout: options.readTimeout,
          signal: options.signal,
          registerActivityReset: options.registerActivityReset,
          onTransferSpawned: options.onTransferSpawned,
        },
      );
      if (options.signal?.aborted) throw createAbortError();
      return;
    } catch (error) {
      if (options.signal?.aborted || isDownloadAbortError(error)) throw createAbortError();
      const { code, status, headers } = readTransferFailure(error);
      if (code === 'OS-PLUG-FLTR-0010' && status !== undefined && status >= 300 && status < 400) {
        const nextUrl = advanceRedirect(redirects, status, nativeHeader(headers, 'location'));
        if (nextUrl) continue;
      }
      throw error;
    }
  }
}

function allocateEpubAttemptPath(
  bookId: string,
  runId: string | undefined,
  attempt: number,
): string {
  const preferredPath =
    attempt === 0
      ? runId !== undefined
        ? `${BOOK_DIRECTORY}/${bookId}.${runId}.epub${PARTIAL_SUFFIX}`
        : `${BOOK_DIRECTORY}/${bookId}.epub${PARTIAL_SUFFIX}`
      : null;
  if (preferredPath !== null && !activePartialPaths.has(preferredPath)) {
    activePartialPaths.add(preferredPath);
    return preferredPath;
  }
  let candidate: string;
  do {
    const attemptToken =
      runId !== undefined
        ? `${runId}-attempt-${attempt}-${++downloadRunSequence}`
        : `attempt-${attempt}-${++downloadRunSequence}`;
    candidate = `${BOOK_DIRECTORY}/${bookId}.${attemptToken}.epub${PARTIAL_SUFFIX}`;
  } while (activePartialPaths.has(candidate));
  activePartialPaths.add(candidate);
  return candidate;
}

function allocateEpubBackupPath(bookId: string, runId: string | undefined): string {
  let candidate: string;
  do {
    const token =
      runId !== undefined
        ? `${runId}-backup-${++downloadRunSequence}`
        : `backup-${++downloadRunSequence}`;
    candidate = `${BOOK_DIRECTORY}/${bookId}.${token}.epub${PARTIAL_SUFFIX}`;
  } while (activePartialPaths.has(candidate));
  activePartialPaths.add(candidate);
  return candidate;
}

async function releaseFailedAttemptPartial(
  attemptPath: string,
  attemptTransfers: readonly SpawnedTransferHandle[],
): Promise<void> {
  const pending = attemptTransfers
    .filter((transfer) => !transfer.settled)
    .map((transfer) => transfer.promise);
  if (pending.length === 0) {
    await deleteDataFileQuietly(attemptPath);
    activePartialPaths.delete(attemptPath);
    return;
  }
  void Promise.allSettled(pending).then(async () => {
    await deleteDataFileQuietly(attemptPath);
    activePartialPaths.delete(attemptPath);
    await sweepOrphanedPartialFiles();
  });
}

export async function downloadEpub(
  downloadUrl: string,
  apiKey: string,
  bookId: string,
  onProgress?: (percent: number) => void,
  serverOrigin?: string,
  optionsOrBeforeTransfer?:
    | {
        signal?: AbortSignal | undefined;
        runId?: string | undefined;
        beforeTransfer?: BeforeTransferCheck | undefined;
        onIrreversibleCommit?: (() => void) | undefined;
      }
    | BeforeTransferCheck
    | undefined,
): Promise<DownloadedBookFile> {
  if (!Capacitor.isNativePlatform()) throw new Error('Downloads require the native application.');
  const options =
    typeof optionsOrBeforeTransfer === 'function'
      ? { beforeTransfer: optionsOrBeforeTransfer }
      : optionsOrBeforeTransfer;
  const signal = options?.signal;
  const beforeTransfer = options?.beforeTransfer;
  if (signal?.aborted) throw createAbortError();
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita download address.',
  );
  assertSafeBookId(bookId);
  if (options?.runId !== undefined) assertSafeRunId(options.runId);

  const finalPath = `${BOOK_DIRECTORY}/${bookId}.epub`;
  const startCleanupEpoch = cleanupFenceEpoch;
  const startPathDeleteEpoch = pathInvalidateEpoch.get(finalPath) ?? 0;
  const downloadIntent = (latestDownloadIntentByPath.get(finalPath) ?? 0) + 1;
  latestDownloadIntentByPath.set(finalPath, downloadIntent);

  const isInvalidatedByCleanup = (): boolean =>
    cleanupFenceEpoch !== startCleanupEpoch ||
    (pathInvalidateEpoch.get(finalPath) ?? 0) !== startPathDeleteEpoch;

  const isCancelledBeforeCommit = (): boolean =>
    Boolean(signal?.aborted) ||
    isInvalidatedByCleanup() ||
    latestDownloadIntentByPath.get(finalPath) !== downloadIntent;

  if (beforeTransfer) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new KavitaError(
        'Kavita could not be reached while offline.',
        'network',
        undefined,
        true,
      );
    }
  } else {
    await assertTransferOnline(signal);
  }

  await cleanupInterruptedEpubDownloads();
  await ensureDataDirectory(BOOK_DIRECTORY);
  if (isCancelledBeforeCommit()) throw createAbortError();

  try {
    const { attemptPath: winningPath, attemptTransfers: winningTransfers } = await (async () => {
      let resetActivityWatchdog: (() => void) | null = null;
      let activeHopUrl = target.url;
      let listenerDisposed = false;
      let removeListenerHandle: (() => Promise<void>) | null = null;

      const listenerPromise =
        typeof FileTransfer.addListener === 'function'
          ? FileTransfer.addListener('progress', (event) => {
              if (event.type !== 'download' || event.url !== activeHopUrl) return;
              resetActivityWatchdog?.();
              if (
                onProgress &&
                !isCancelledBeforeCommit() &&
                event.lengthComputable &&
                event.contentLength > 0 &&
                Number.isFinite(event.bytes)
              ) {
                onProgress(
                  Math.max(0, Math.min(100, Math.floor((event.bytes / event.contentLength) * 100))),
                );
              }
            }).then(
              (handle) => {
                if (listenerDisposed || isCancelledBeforeCommit()) {
                  void handle.remove().catch(() => {});
                  return null;
                }
                removeListenerHandle = () => handle.remove();
                return handle;
              },
              () => null,
            )
          : Promise.resolve(null);

      let detachListenerAbort: (() => void) | null = null;
      const listener = signal
        ? await Promise.race([
            listenerPromise,
            new Promise<never>((_resolve, reject) => {
              if (signal.aborted) {
                reject(createAbortError());
                return;
              }
              const onAbort = () => reject(createAbortError());
              signal.addEventListener('abort', onAbort, { once: true });
              detachListenerAbort = () => signal.removeEventListener('abort', onAbort);
            }),
          ]).finally(() => {
            detachListenerAbort?.();
          })
        : await listenerPromise;

      try {
        for (let attempt = 0; ; attempt += 1) {
          if (isCancelledBeforeCommit()) throw createAbortError();
          const attemptPath = allocateEpubAttemptPath(bookId, options?.runId, attempt);
          const attemptTransfers: SpawnedTransferHandle[] = [];
          try {
            const destination = await getDataUri(attemptPath);
            if (isCancelledBeforeCommit()) throw createAbortError();
            activeHopUrl = target.url;
            await downloadFileWithRedirects({
              initialUrl: target.url,
              normalizedInitialUrl: target.normalizedUrl,
              serverOrigin: target.serverOrigin,
              path: destination.uri,
              apiKey,
              progress: Boolean(listener),
              connectTimeout: EPUB_CONNECT_TIMEOUT_MS,
              readTimeout: EPUB_READ_TIMEOUT_MS,
              signal,
              onHop: (url) => {
                activeHopUrl = url;
              },
              registerActivityReset: (reset) => {
                resetActivityWatchdog = reset;
              },
              onTransferSpawned: (transfer) => {
                attemptTransfers.push(transfer);
              },
              beforeTransfer,
            });
            return { attemptPath, attemptTransfers };
          } catch (error) {
            await releaseFailedAttemptPartial(attemptPath, attemptTransfers);
            if (isCancelledBeforeCommit() || isDownloadAbortError(error)) throw createAbortError();
            if (error instanceof KavitaError || error instanceof EpubTransferError) throw error;
            const { code, status } = readTransferFailure(error);
            const connectionFailed = code === 'OS-PLUG-FLTR-0008';
            const retryable =
              status === undefined ? connectionFailed : RETRYABLE_HTTP_STATUSES.has(status);
            if (attempt > 0 || !retryable) throw new EpubTransferError(status, connectionFailed);

            recordDiagnostic({
              category: 'download',
              endpoint: EPUB_DOWNLOAD_ENDPOINT,
              status,
              detail: 'download-retry',
            });
            await waitWithAbort(EPUB_RETRY_DELAY_MS, signal);
          }
        }
      } finally {
        listenerDisposed = true;
        resetActivityWatchdog = null;
        const remove = removeListenerHandle as (() => Promise<void>) | null;
        await remove?.().catch(() => {});
      }
    })();

    let winningPathMoved = false;
    try {
      if (isCancelledBeforeCommit()) throw createAbortError();
      const stat = await statDataPath(winningPath);
      if (isCancelledBeforeCommit()) throw createAbortError();
      if (stat.type !== 'file') {
        throw new EpubValidationError('Kavita did not return an EPUB file.');
      }
      const readRange = (offset: number, length: number) =>
        readNativeRange(winningPath, offset, length);
      const repaired = await validateEpubArchive(stat.size, readRange, true);
      if (isCancelledBeforeCommit()) throw createAbortError();
      if (repaired) {
        let binary = '';
        for (let offset = 0; offset < repaired.length; offset += 8192) {
          binary += String.fromCharCode(...repaired.subarray(offset, offset + 8192));
        }
        await writeDataFile(winningPath, btoa(binary));
        if (isCancelledBeforeCommit()) throw createAbortError();
        const written = await statDataPath(winningPath);
        if (written.type !== 'file' || written.size !== repaired.length) {
          throw new Error('The repaired EPUB could not be saved.');
        }
        await validateEpubArchive(written.size, readRange);
        if (isCancelledBeforeCommit()) throw createAbortError();
      }

      return await withBookPathLock(finalPath, async () => {
        if (isCancelledBeforeCommit()) throw createAbortError();
        const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
        if (isCancelledBeforeCommit()) throw createAbortError();

        const recordCleanupRollback = () => {
          const currentPathEpoch = pathInvalidateEpoch.get(finalPath) ?? 0;
          if (currentPathEpoch !== startPathDeleteEpoch) {
            rolledBackInvalidateEpoch.set(finalPath, currentPathEpoch);
          }
        };

        const hadExistingCopy = await statDataPath(finalPath).then(
          (existing) => existing.type === 'file',
          () => false,
        );

        let backupPath: string | null = null;
        if (hadExistingCopy) {
          if (isCancelledBeforeCommit()) throw createAbortError();
          const candidateBackup = allocateEpubBackupPath(bookId, options?.runId);
          try {
            await renameDataPath(finalPath, candidateBackup);
            backupPath = candidateBackup;
          } catch (backupError) {
            activePartialPaths.delete(candidateBackup);
            if ((backupError as { code?: unknown } | null)?.code !== 'OS-PLUG-FILE-0008') {
              if (isCancelledBeforeCommit()) throw createAbortError();
              throw backupError;
            }
          }
          if (backupPath !== null && isCancelledBeforeCommit()) {
            if (isInvalidatedByCleanup()) {
              await deleteDataFileQuietly(backupPath);
              recordCleanupRollback();
            } else {
              await renameDataPath(backupPath, finalPath).catch(() => {});
            }
            activePartialPaths.delete(backupPath);
            throw createAbortError();
          }
        }

        try {
          await renameDataPath(winningPath, finalPath);
          winningPathMoved = true;
          activePartialPaths.delete(winningPath);
        } catch (renameError) {
          if (backupPath !== null) {
            if (isInvalidatedByCleanup()) {
              await deleteDataFileQuietly(finalPath);
              await deleteDataFileQuietly(backupPath);
              recordCleanupRollback();
            } else {
              await deleteDataFileQuietly(finalPath);
              await renameDataPath(backupPath, finalPath).catch(() => {});
            }
            activePartialPaths.delete(backupPath);
          }
          if (isCancelledBeforeCommit()) throw createAbortError();
          throw renameError;
        }

        if (isCancelledBeforeCommit()) {
          try {
            if (backupPath !== null && !isInvalidatedByCleanup()) {
              await deleteDataFileQuietly(finalPath);
              await renameDataPath(backupPath, finalPath);
            } else {
              await deleteDataFileQuietly(finalPath);
              if (backupPath !== null) {
                await deleteDataFileQuietly(backupPath);
              }
              recordCleanupRollback();
            }
          } finally {
            if (backupPath !== null) {
              activePartialPaths.delete(backupPath);
            }
          }
          throw createAbortError();
        }

        // Irreversible publication point: the validated archive is in place at
        // finalPath inside the per-path lock and no abort, replacement, or
        // cleanup fence occurred before rename settled.
        options?.onIrreversibleCommit?.();
        if (backupPath !== null) {
          await deleteDataFileQuietly(backupPath);
          activePartialPaths.delete(backupPath);
        }
        return {
          relativePath: finalPath,
          nativeUri,
          webViewUrl,
          size: repaired?.length ?? stat.size,
          transferredSize: stat.size,
        };
      });
    } catch (error) {
      if (!winningPathMoved) {
        await releaseFailedAttemptPartial(winningPath, winningTransfers);
      }
      throw error;
    }
  } finally {
    await sweepOrphanedPartialFiles();
  }
}

export function startEpubDownload(
  downloadUrl: string,
  apiKey: string,
  bookId: string,
  options: EpubDownloadOptions = {},
): EpubDownloadSession {
  const runId = options.runId ?? `${Date.now().toString(36)}-${++downloadRunSequence}`;
  assertSafeBookId(bookId);
  assertSafeRunId(runId);
  const temporaryPath = `${BOOK_DIRECTORY}/${bookId}.${runId}.epub${PARTIAL_SUFFIX}`;
  const controller = new AbortController();
  let committed = false;

  let detachParent: (() => void) | null = null;
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      const forward = () => {
        if (!committed) controller.abort();
      };
      options.signal.addEventListener('abort', forward, { once: true });
      detachParent = () => options.signal?.removeEventListener('abort', forward);
    }
  }

  const result = downloadEpub(
    downloadUrl,
    apiKey,
    bookId,
    options.onProgress,
    options.serverOrigin,
    {
      signal: controller.signal,
      runId,
      beforeTransfer: options.beforeTransfer,
      onIrreversibleCommit: () => {
        committed = true;
        options.onIrreversibleCommit?.();
      },
    },
  ).finally(() => {
    detachParent?.();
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

export async function verifyDownloadedEpub(
  relativePath: string,
): Promise<DownloadedBookFile | null> {
  try {
    assertSafeBookPath(relativePath);
  } catch {
    return null;
  }
  return withBookPathLock(relativePath, async () => {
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
      return null;
    }
  });
}

export async function deleteDownloadedEpub(relativePath: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  assertSafeBookPath(relativePath);
  const invalidateRevision = (pathInvalidateEpoch.get(relativePath) ?? 0) + 1;
  pathInvalidateEpoch.set(relativePath, invalidateRevision);
  await withBookPathLock(relativePath, async () => {
    try {
      await deleteDataFile(relativePath);
    } catch (error) {
      if (
        (error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008' &&
        (rolledBackInvalidateEpoch.get(relativePath) ?? 0) >= invalidateRevision
      ) {
        return;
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
  await withBulkBookCleanupLock(async () => {
    try {
      await rmdirDataDirectory(BOOK_DIRECTORY);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
      throw error;
    }
  });
}

export async function clearCoverCache(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await rmdirDataDirectory('covers').catch(() => {});
}
