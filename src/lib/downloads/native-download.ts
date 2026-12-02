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
let scopedCleanupSequence = 0;
const serverCleanupFenceEpochs = new Map<string, number>();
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

async function withBulkBookCleanupLock<T>(
  scopedServerId: string | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (scopedServerId === undefined) {
    cleanupFenceEpoch += 1;
  } else {
    scopedCleanupSequence += 1;
    serverCleanupFenceEpochs.set(scopedServerId, scopedCleanupSequence);
  }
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
  publish?: (temporaryPath: string, verified: T) => Promise<T>;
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
  isAborted?: (() => boolean) | undefined;
  enforceOnlineCheck?: boolean | undefined;
  enforceWatchdog?: boolean | undefined;
  onHop?: ((url: string) => void) | undefined;
  registerActivityReset?: ((reset: (() => void) | null) => void) | undefined;
  onTransferSpawned?: ((transfer: SpawnedTransferHandle) => void) | undefined;
  beforeTransfer?: BeforeTransferCheck | undefined;
}): Promise<void> {
  const aborted = () =>
    options.isAborted ? options.isAborted() : Boolean(options.signal?.aborted);
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (aborted()) throw createAbortError();
    if (options.beforeTransfer) {
      if (
        options.enforceOnlineCheck &&
        typeof navigator !== 'undefined' &&
        navigator.onLine === false
      ) {
        throw new EpubTransferError(undefined, true, true);
      }
      if (!(await options.beforeTransfer(options.signal))) {
        if (aborted()) throw createAbortError();
        throw new EpubTransferError(undefined, true, true);
      }
    } else if (options.enforceOnlineCheck) {
      await assertTransferOnline(options.signal);
    }
    if (aborted()) throw createAbortError();
    options.onHop?.(redirects.currentUrl);
    const startTransfer = () =>
      FileTransfer.downloadFile({
        url: redirects.currentUrl,
        path: options.path,
        headers: { 'x-api-key': options.apiKey },
        disableRedirects: true,
        ...(options.progress ? { progress: true } : {}),
        ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
        ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
      });
    try {
      if (options.enforceWatchdog) {
        await runBoundedTransfer(startTransfer, {
          connectTimeout: options.connectTimeout,
          readTimeout: options.readTimeout,
          signal: options.signal,
          registerActivityReset: options.registerActivityReset,
          onTransferSpawned: options.onTransferSpawned,
        });
      } else {
        await startTransfer();
      }
      if (aborted()) throw createAbortError();
      return;
    } catch (error) {
      if (aborted() || isDownloadAbortError(error)) throw createAbortError();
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
  const startScopedCleanupEpoch = scopedCleanupSequence;
  const startPathDeleteEpoch = pathInvalidateEpoch.get(finalPath) ?? 0;
  const downloadIntent = (latestDownloadIntentByPath.get(finalPath) ?? 0) + 1;
  latestDownloadIntentByPath.set(finalPath, downloadIntent);

  const isInvalidatedByScopedCleanup = (): boolean => {
    if (scopedCleanupSequence === startScopedCleanupEpoch) return false;
    for (const [clearedServerId, epoch] of serverCleanupFenceEpochs) {
      if (epoch > startScopedCleanupEpoch && isServerBookDownloadPath(finalPath, clearedServerId)) {
        return true;
      }
    }
    return false;
  };

  const isInvalidatedByCleanup = (): boolean =>
    cleanupFenceEpoch !== startCleanupEpoch ||
    isInvalidatedByScopedCleanup() ||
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
              isAborted: isCancelledBeforeCommit,
              enforceOnlineCheck: true,
              enforceWatchdog: true,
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
  const scopedServerId = options?.serverId;
  if (!scopedServerId) {
    await withBulkBookCleanupLock(undefined, async () => {
      try {
        await rmdirDataDirectory(BOOK_DIRECTORY);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
        throw error;
      }
    });
    return;
  }

  const namespacePrefix = scopedServerId.replaceAll(':', '-');
  assertSafeBookId(namespacePrefix);
  await withBulkBookCleanupLock(scopedServerId, async () => {
    const targets = new Set<string>();
    for (const trackedPath of options?.trackedPaths ?? []) {
      if (!isServerBookDownloadPath(trackedPath, scopedServerId)) continue;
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
        if (file.type !== 'file' || !isServerBookFileName(file.name, scopedServerId)) continue;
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
  });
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
