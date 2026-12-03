import { Capacitor, CapacitorHttp } from '@capacitor/core';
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
import { Network } from '@capacitor/network';
import { recordDiagnostic } from '../diagnostics/log';
import {
  advanceRedirect,
  assertSafeTransferTarget,
  createRedirectState,
  KavitaError,
  nativeHeader,
} from '../kavita/redirects';
import { AppPrivateTransfer } from '../native/private-transfer';
import {
  EpubValidationError,
  prepareDownloadedEpub,
  validateEpubArchive,
  type EpubArchiveTarget,
} from './epub-validation';
import {
  assertSafeBookFileId,
  bookFileId,
  isServerBookDownloadPath,
  isServerBookFileName,
} from './book-paths';

export { isServerBookDownloadPath, isServerBookFileName };

function isAndroidNative(): boolean {
  return Capacitor.getPlatform?.() === 'android';
}

const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
const ARCHIVE_HEADER_BYTES = 4;
const MIN_ZIP_ARCHIVE_BYTES = 22;
const COVER_HEADER_BYTES = 16;
const EPUB_WRITE_CHUNK_BYTES = 3 * 1024 * 1024;
const EPUB_TRANSFER_TIMEOUT_MS = 10_000;
export const EPUB_DOWNLOAD_ENDPOINT = '/api/Download/chapter';
const RETRYABLE_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);
const AVIF_HEIF_BRANDS = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);
let interruptedDownloadCleanup: Promise<void> | undefined;
let nextTransferSequence = 0;
let nextDownloadRunSequence = 0;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

async function hasLiveTransferTransport(
  signal?: AbortSignal,
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  isAborted?: (() => boolean) | undefined,
): Promise<boolean> {
  const checkAborted = () => {
    if (isAborted ? isAborted() : Boolean(signal?.aborted)) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };
  checkAborted();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (beforeTransfer) {
    const allowed = await beforeTransfer(signal);
    checkAborted();
    if (!allowed) {
      return false;
    }
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }
  const networkStatus = await Network.getStatus().catch(() => null);
  checkAborted();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (networkStatus == null) {
    return false;
  }
  const connectionType = (networkStatus as { connectionType?: string }).connectionType;
  if (connectionType === undefined) {
    return networkStatus.connected === true;
  }
  return connectionType !== 'none';
}

function waitForRetryDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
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

class RetryableEpubTransferError extends EpubTransferError {}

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

async function writePreparedEpub(
  path: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  for (let offset = 0; offset < bytes.length; offset += EPUB_WRITE_CHUNK_BYTES) {
    throwIfAborted(signal);
    const chunk = bytes.subarray(offset, offset + EPUB_WRITE_CHUNK_BYTES);
    let binary = '';
    for (let start = 0; start < chunk.length; start += 8192) {
      binary += String.fromCharCode(...chunk.subarray(start, start + 8192));
    }
    const data = btoa(binary);
    if (offset === 0) await writeDataFile(path, data);
    else await Filesystem.appendFile({ path, directory: Directory.Data, data });
  }
}

async function readNativeRange(path: string, offset: number, length: number): Promise<Uint8Array> {
  const result = await readDataFile(path, offset, length);
  const bytes = decodeNativeBytes(result.data);
  if (bytes.length !== length) throw new Error('The native EPUB read was incomplete.');
  return bytes;
}

function matchesAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}

export function hasZipArchiveSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= ARCHIVE_HEADER_BYTES &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

async function hasValidArchiveHeader(path: string, fileSize: number): Promise<boolean> {
  if (!Number.isSafeInteger(fileSize) || fileSize < MIN_ZIP_ARCHIVE_BYTES) return false;
  const header = await readNativeRange(path, 0, ARCHIVE_HEADER_BYTES);
  return hasZipArchiveSignature(header);
}

export function hasRasterCoverSignature(bytes: Uint8Array): boolean {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  if (bytes.length >= 6 && (matchesAscii(bytes, 0, 'GIF87a') || matchesAscii(bytes, 0, 'GIF89a'))) {
    return true;
  }
  if (bytes.length >= 12 && matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    return true;
  }
  if (bytes.length >= 16 && matchesAscii(bytes, 4, 'ftyp')) {
    const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    if (boxSize === 0 || boxSize === 1 || boxSize >= 16) {
      const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
      return AVIF_HEIF_BRANDS.has(brand);
    }
  }
  return false;
}

async function hasValidCoverHeader(path: string, fileSize: number): Promise<boolean> {
  if (!Number.isSafeInteger(fileSize) || fileSize < 3) return false;
  const header = await readNativeRange(path, 0, Math.min(fileSize, COVER_HEADER_BYTES));
  return hasRasterCoverSignature(header);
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

export interface EpubDownloadOptions {
  archiveTarget?: EpubArchiveTarget | undefined;
  runId?: string | undefined;
  onIrreversibleCommit?: (() => void) | undefined;
}

interface SpawnedTransferHandle {
  promise: Promise<unknown>;
  settled: boolean;
}

function trackNativeTransfer<T>(transfer: Promise<T>): SpawnedTransferHandle {
  const handle: SpawnedTransferHandle = { promise: Promise.resolve(), settled: false };
  handle.promise = transfer.then(
    (value) => {
      handle.settled = true;
      return value;
    },
    (error) => {
      handle.settled = true;
      throw error;
    },
  );
  void handle.promise.catch(() => {});
  return handle;
}

async function awaitNativeTransfer(
  handle: SpawnedTransferHandle,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await handle.promise;
    return;
  }
  throwIfAborted(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([handle.promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function assertSafeDownloadRunId(runId: string): void {
  if (!/^[a-z0-9_-]{1,80}$/i.test(runId)) throw new Error('Invalid EPUB download run ID.');
}

function createEpubRunId(): string {
  return `${Date.now().toString(36)}-${++nextDownloadRunSequence}`;
}

function createEpubPartialPath(
  bookId: string,
  runId: string,
  attempt: number,
  isolatedRun: boolean,
): string {
  if (attempt === 0 && !isolatedRun) return `${BOOK_DIRECTORY}/${bookId}.epub${PARTIAL_SUFFIX}`;
  const attemptSuffix = attempt === 0 ? '' : `-attempt-${attempt}`;
  return `${BOOK_DIRECTORY}/${bookId}.${runId}${attemptSuffix}.epub${PARTIAL_SUFFIX}`;
}

async function releaseFailedAttemptPartial(
  path: string,
  transfers: readonly SpawnedTransferHandle[],
): Promise<void> {
  const pending = transfers
    .filter((transfer) => !transfer.settled)
    .map((transfer) => transfer.promise);
  if (pending.length === 0) {
    await deleteDataFileQuietly(path);
    return;
  }
  void Promise.allSettled(pending).then(() => deleteDataFileQuietly(path));
}

export interface LocalBookFile {
  relativePath: string;
  size: number;
}

export function bookDownloadPath(bookId: string): string | null {
  const fileId = bookFileId(bookId);
  try {
    assertSafeBookId(fileId);
  } catch {
    return null;
  }
  return `${BOOK_DIRECTORY}/${fileId}.epub`;
}

export async function listDownloadedEpubs(): Promise<LocalBookFile[] | null> {
  if (!Capacitor.isNativePlatform()) return null;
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

export interface DeleteDownloadedEpubsResult {
  removedPaths: string[];
  failedPaths: string[];
}

export async function deleteDownloadedEpubs(
  trackedPaths: readonly string[],
): Promise<DeleteDownloadedEpubsResult> {
  const targets = new Set<string>();
  const failedPaths = new Set<string>();
  for (const path of trackedPaths) {
    try {
      assertSafeBookPath(path);
      targets.add(path);
    } catch {
      failedPaths.add(path);
    }
  }

  const paths = [...targets];
  const removedPaths: string[] = [];
  if (!Capacitor.isNativePlatform()) {
    removedPaths.push(...paths);
  } else {
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < paths.length) {
        const path = paths[nextIndex++];
        if (!path) continue;
        try {
          await deleteDataFile(path);
          removedPaths.push(path);
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') {
            removedPaths.push(path);
          } else {
            failedPaths.add(path);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, paths.length) }, () => worker()));
  }

  return { removedPaths, failedPaths: [...failedPaths] };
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
  temporaryPath?: string | undefined;
  clearExistingPartial?: boolean;
  signal?: AbortSignal | undefined;
  transfer: (temporaryUri: string, temporaryPath: string) => Promise<void>;
  verify: (stat: StatResult, temporaryPath: string) => Promise<T> | T;
  publish?: (temporaryPath: string, verified: T) => Promise<T>;
  onFailure?: ((temporaryPath: string) => Promise<void>) | undefined;
}): Promise<T> {
  throwIfAborted(options.signal);
  const temporaryPath = options.temporaryPath ?? `${options.finalPath}${PARTIAL_SUFFIX}`;
  await ensureDataDirectory(options.directory);
  throwIfAborted(options.signal);
  if (options.clearExistingPartial) {
    await deleteDataFileQuietly(temporaryPath);
    throwIfAborted(options.signal);
  }
  const destination = await getDataUri(temporaryPath);
  try {
    throwIfAborted(options.signal);
    await options.transfer(destination.uri, temporaryPath);
    throwIfAborted(options.signal);
    const stat = await statDataPath(temporaryPath);
    throwIfAborted(options.signal);
    const verified = await options.verify(stat, temporaryPath);
    throwIfAborted(options.signal);
    if (options.publish) {
      return await options.publish(temporaryPath, verified);
    }
    await renameDataPath(temporaryPath, options.finalPath);
    return verified;
  } catch (error) {
    if (options.onFailure) {
      await options.onFailure(temporaryPath);
    } else {
      await deleteDataFileQuietly(temporaryPath);
    }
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
  message?: unknown;
  status?: unknown;
  httpStatus?: unknown;
  headers?: unknown;
  data?: {
    code?: unknown;
    message?: unknown;
    httpStatus?: unknown;
    headers?: unknown;
  };
}

const NON_NETWORK_GENERIC_TRANSFER_PATTERNS = [
  /file transfer was cancelled/i,
  /exceeds maximum allowed size/i,
  /application context is unavailable/i,
  /could not resolve app-private storage/i,
  /could not resolve target file/i,
  /could not create target directory/i,
  /cannot create directory/i,
  /document picker failed/i,
  /could not open selected document/i,
  /could not write markdown document/i,
  /\bkavita (?:redirected|returned (?:a|an invalid) redirect)\b/i,
];

function parseHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function isNonNetworkGenericTransferFailure(failure: NativeTransferFailure | null): boolean {
  const messages = [failure?.message, failure?.data?.message].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  return messages.some((message) =>
    NON_NETWORK_GENERIC_TRANSFER_PATTERNS.some((pattern) => pattern.test(message)),
  );
}

function readTransferFailure(error: unknown): {
  code: string | undefined;
  status: number | undefined;
  headers: Record<string, unknown> | null;
  connectionFailed: boolean;
} {
  const failure = error as NativeTransferFailure | null;
  const code =
    typeof failure?.code === 'string'
      ? failure.code
      : typeof failure?.data?.code === 'string'
        ? failure.data.code
        : undefined;
  const parsedStatus =
    parseHttpStatus(failure?.data?.httpStatus) ??
    parseHttpStatus(failure?.httpStatus) ??
    parseHttpStatus(failure?.status);
  const status = parsedStatus ?? (code === 'OS-PLUG-FLTR-0009' ? 304 : undefined);
  const rawHeaders = failure?.data?.headers ?? failure?.headers;
  const headers =
    rawHeaders && typeof rawHeaders === 'object' ? (rawHeaders as Record<string, unknown>) : null;
  const connectionFailed =
    status === undefined &&
    (code === 'OS-PLUG-FLTR-0008' ||
      (code === 'OS-PLUG-FLTR-0011' && !isNonNetworkGenericTransferFailure(failure)));
  return { code, status, headers, connectionFailed };
}

export function isNativeTransferNetworkFailure(error: unknown): boolean {
  if (error instanceof EpubTransferError) {
    return error.connectionFailed && !error.transportDenied;
  }
  return readTransferFailure(error).connectionFailed;
}

function createHttpTransferFailure(
  status: number,
  headers: Record<string, unknown> | null,
): {
  code: string;
  data: {
    code: string;
    httpStatus: number;
    headers?: Record<string, unknown>;
  };
} {
  const code = status === 304 ? 'OS-PLUG-FLTR-0009' : 'OS-PLUG-FLTR-0010';
  return {
    code,
    data: {
      code,
      httpStatus: status,
      ...(headers ? { headers } : {}),
    },
  };
}

function createCoverHttpError(status: number): KavitaError {
  return status === 401 || status === 403
    ? new KavitaError('Kavita rejected this auth key.', 'authentication', status)
    : new KavitaError(`Kavita returned an error (${status}).`, 'server', status);
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  isAborted: () => boolean,
): Promise<T> {
  if (isAborted()) throw new DOMException('Aborted', 'AbortError');
  if (!signal) {
    const result = await promise;
    if (isAborted()) throw new DOMException('Aborted', 'AbortError');
    return result;
  }
  let onAbort: (() => void) | undefined;
  const abortedPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([promise, abortedPromise]);
    if (isAborted()) throw new DOMException('Aborted', 'AbortError');
    return result;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function probeAndroidTransferStatus(options: {
  url: string;
  apiKey: string;
  connectTimeout?: number | undefined;
  readTimeout?: number | undefined;
  signal?: AbortSignal | undefined;
  isAborted: () => boolean;
}): Promise<{ status: number; headers: Record<string, unknown> | null } | null> {
  if (!(await hasLiveTransferTransport(options.signal, undefined, options.isAborted))) {
    throw new EpubTransferError(undefined, true, true);
  }
  if (typeof CapacitorHttp?.request !== 'function') return null;
  try {
    const response = await awaitWithAbort(
      CapacitorHttp.request({
        url: options.url,
        method: 'GET',
        headers: { 'x-api-key': options.apiKey },
        disableRedirects: true,
        ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
        ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
      }),
      options.signal,
      options.isAborted,
    );
    const status = parseHttpStatus(response?.status);
    if (status === undefined) return null;
    const headers =
      response?.headers && typeof response.headers === 'object'
        ? (response.headers as Record<string, unknown>)
        : null;
    return { status, headers };
  } catch (error) {
    if (options.isAborted() || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (error instanceof EpubTransferError) throw error;
    return null;
  }
}

async function downloadFileWithRedirects(options: {
  initialUrl: string;
  normalizedInitialUrl: string;
  serverOrigin: string;
  path: string;
  temporaryPath: string;
  expectedKind: 'archive' | 'cover';
  apiKey: string;
  progress?: boolean;
  connectTimeout?: number;
  readTimeout?: number;
  signal?: AbortSignal | undefined;
  isAborted?: (() => boolean) | undefined;
  onHop?: ((url: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
  onTransferSpawned?: ((transfer: SpawnedTransferHandle) => void) | undefined;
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
    if (!(await hasLiveTransferTransport(options.signal, options.beforeTransfer, aborted))) {
      throw new EpubTransferError(undefined, true, true);
    }
    options.onHop?.(redirects.currentUrl);
    try {
      const transferRequest = {
        url: redirects.currentUrl,
        path: options.path,
        headers: { 'x-api-key': options.apiKey },
        disableRedirects: true,
        ...(options.progress ? { progress: true } : {}),
        ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
        ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
      };
      if (isAndroidNative()) {
        const signal = options.signal;
        if (signal) {
          nextTransferSequence += 1;
          const transferId = `transfer-${nextTransferSequence}`;
          const onAbort = () => {
            void AppPrivateTransfer.cancelTransfer?.({ transferId }).catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            if (aborted()) throw new DOMException('Aborted', 'AbortError');
            const transfer = trackNativeTransfer(
              AppPrivateTransfer.downloadFile({
                ...transferRequest,
                serverOrigin: options.serverOrigin,
                transferId,
              }),
            );
            options.onTransferSpawned?.(transfer);
            await awaitNativeTransfer(transfer, signal);
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        } else {
          const transfer = trackNativeTransfer(
            AppPrivateTransfer.downloadFile({
              ...transferRequest,
              serverOrigin: options.serverOrigin,
            }),
          );
          options.onTransferSpawned?.(transfer);
          await awaitNativeTransfer(transfer);
        }
      } else {
        const transfer = trackNativeTransfer(FileTransfer.downloadFile(transferRequest));
        options.onTransferSpawned?.(transfer);
        await awaitNativeTransfer(transfer, options.signal);
      }
      if (aborted()) throw new DOMException('Aborted', 'AbortError');
      if (isAndroidNative()) {
        const staged = await statDataPath(options.temporaryPath).catch(() => null);
        if (aborted()) throw new DOMException('Aborted', 'AbortError');
        const headerValid =
          staged?.type === 'file' &&
          (options.expectedKind === 'archive'
            ? await hasValidArchiveHeader(options.temporaryPath, staged.size).catch(() => false)
            : await hasValidCoverHeader(options.temporaryPath, staged.size).catch(() => false));
        if (aborted()) throw new DOMException('Aborted', 'AbortError');
        if (!headerValid) {
          await deleteDataFileQuietly(options.temporaryPath);
          const probe = await probeAndroidTransferStatus({
            url: redirects.currentUrl,
            apiKey: options.apiKey,
            connectTimeout: options.connectTimeout,
            readTimeout: options.readTimeout,
            signal: options.signal,
            isAborted: aborted,
          });
          if (probe === null) {
            throw { code: 'OS-PLUG-FLTR-0008' };
          }
          if (probe.status >= 300 && probe.status < 400) {
            const nextUrl = advanceRedirect(
              redirects,
              probe.status,
              nativeHeader(probe.headers, 'location'),
            );
            if (nextUrl) continue;
            throw createHttpTransferFailure(probe.status, probe.headers);
          }
          if (probe.status < 200 || probe.status >= 400) {
            throw createHttpTransferFailure(probe.status, probe.headers);
          }
          if (options.expectedKind === 'archive') {
            throw new EpubValidationError('Kavita did not return an EPUB archive.');
          }
          throw new Error(
            staged?.type === 'file' && staged.size === 0
              ? 'Kavita returned an empty cover.'
              : 'Kavita did not return a supported cover image.',
          );
        }
      }
      return;
    } catch (error) {
      if (aborted() || (error instanceof DOMException && error.name === 'AbortError')) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (
        error instanceof EpubTransferError ||
        error instanceof KavitaError ||
        error instanceof EpubValidationError
      ) {
        throw error;
      }
      const { code, status, headers, connectionFailed } = readTransferFailure(error);
      if (status !== undefined && status >= 300 && status < 400) {
        if (code === 'OS-PLUG-FLTR-0010') {
          const nextUrl = advanceRedirect(redirects, status, nativeHeader(headers, 'location'));
          if (nextUrl) continue;
        }
        throw error;
      }
      if (
        isAndroidNative() &&
        status === undefined &&
        (code === 'OS-PLUG-FLTR-0007' ||
          code === 'OS-PLUG-FLTR-0010' ||
          (code === 'OS-PLUG-FLTR-0011' && connectionFailed))
      ) {
        const probe = await probeAndroidTransferStatus({
          url: redirects.currentUrl,
          apiKey: options.apiKey,
          connectTimeout: options.connectTimeout,
          readTimeout: options.readTimeout,
          signal: options.signal,
          isAborted: aborted,
        });
        if (probe === null) {
          if (connectionFailed) throw error;
          throw { code: 'OS-PLUG-FLTR-0008' };
        }
        if (probe.status >= 300 && probe.status < 400) {
          const nextUrl = advanceRedirect(
            redirects,
            probe.status,
            nativeHeader(probe.headers, 'location'),
          );
          if (nextUrl) {
            await deleteDataFileQuietly(options.temporaryPath);
            continue;
          }
          throw createHttpTransferFailure(probe.status, probe.headers);
        }
        if (probe.status < 200 || probe.status >= 400) {
          throw createHttpTransferFailure(probe.status, probe.headers);
        }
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
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  signal?: AbortSignal,
  options?: EpubDownloadOptions | undefined,
): Promise<DownloadedBookFile> {
  if (!Capacitor.isNativePlatform()) throw new Error('Downloads require the native application.');
  throwIfAborted(signal);
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita download address.',
  );
  assertSafeBookId(bookId);

  await cleanupInterruptedEpubDownloads();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new EpubTransferError(undefined, true, true);
  }
  if (!beforeTransfer && !(await hasLiveTransferTransport(signal))) {
    throw new EpubTransferError(undefined, true, true);
  }
  const finalPath = `${BOOK_DIRECTORY}/${bookId}.epub`;
  const runId = options?.runId ?? createEpubRunId();
  assertSafeDownloadRunId(runId);
  let activeHopUrl = target.url;
  const progressSource = isAndroidNative() ? AppPrivateTransfer : FileTransfer;
  const listener = onProgress
    ? await progressSource
        .addListener('progress', (event) => {
          if (
            !signal?.aborted &&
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
        })
        .catch(() => null)
    : null;

  try {
    for (let attempt = 0; ; attempt += 1) {
      const temporaryPath = createEpubPartialPath(
        bookId,
        runId,
        attempt,
        options?.runId !== undefined,
      );
      const transfers: SpawnedTransferHandle[] = [];
      try {
        return await stagePartialFile({
          directory: BOOK_DIRECTORY,
          finalPath,
          temporaryPath,
          signal,
          transfer: async (temporaryUri, stagedPath) => {
            activeHopUrl = target.url;
            let transferOutcome: { status: number | undefined; connectionFailed: boolean } | null =
              null;
            try {
              await downloadFileWithRedirects({
                initialUrl: target.url,
                normalizedInitialUrl: target.normalizedUrl,
                serverOrigin: target.serverOrigin,
                path: temporaryUri,
                temporaryPath: stagedPath,
                expectedKind: 'archive',
                apiKey,
                progress: Boolean(listener),
                connectTimeout: EPUB_TRANSFER_TIMEOUT_MS,
                readTimeout: EPUB_TRANSFER_TIMEOUT_MS,
                signal,
                onHop: (url) => {
                  activeHopUrl = url;
                },
                beforeTransfer,
                onTransferSpawned: (transfer) => transfers.push(transfer),
              });
            } catch (error) {
              throwIfAborted(signal);
              if (error instanceof DOMException && error.name === 'AbortError') throw error;
              if (
                error instanceof KavitaError ||
                error instanceof EpubTransferError ||
                error instanceof EpubValidationError
              ) {
                throw error;
              }
              const { status, connectionFailed } = readTransferFailure(error);
              transferOutcome = { status, connectionFailed };
            }
            if (transferOutcome !== null) {
              const { status, connectionFailed } = transferOutcome;
              const retryable =
                status === undefined ? connectionFailed : RETRYABLE_HTTP_STATUSES.has(status);
              if (attempt > 0 || !retryable) {
                throw new EpubTransferError(status, connectionFailed);
              }
              throw new RetryableEpubTransferError(status, connectionFailed);
            }
          },
          verify: async (stat, path) => {
            if (stat.type !== 'file') {
              throw new EpubValidationError('Kavita did not return an EPUB file.');
            }
            if (!(await hasValidArchiveHeader(path, stat.size))) {
              throw new EpubValidationError('Kavita did not return an EPUB archive.');
            }
            const readRange = (offset: number, length: number) =>
              readNativeRange(path, offset, length);
            const prepared = await prepareDownloadedEpub(
              stat.size,
              readRange,
              options?.archiveTarget,
            );
            throwIfAborted(signal);
            if (prepared) {
              await writePreparedEpub(path, prepared, signal);
              throwIfAborted(signal);
              const written = await statDataPath(path);
              if (written.type !== 'file' || written.size !== prepared.length) {
                throw new Error('The extracted EPUB could not be saved.');
              }
              await validateEpubArchive(written.size, readRange);
            }
            const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
            return {
              relativePath: finalPath,
              nativeUri,
              webViewUrl,
              size: prepared?.length ?? stat.size,
              transferredSize: stat.size,
            };
          },
          publish: async (path, verified) => {
            throwIfAborted(signal);
            options?.onIrreversibleCommit?.();
            await renameDataPath(path, finalPath);
            return verified;
          },
          onFailure: (path) => releaseFailedAttemptPartial(path, transfers),
        });
      } catch (error) {
        if (!(error instanceof RetryableEpubTransferError)) throw error;
        throwIfAborted(signal);
        if (!(await hasLiveTransferTransport(signal, beforeTransfer))) {
          throw new EpubTransferError(undefined, true, true);
        }
        recordDiagnostic({
          category: 'download',
          endpoint: EPUB_DOWNLOAD_ENDPOINT,
          status: error.status,
          detail: 'download-retry',
        });
        await waitForRetryDelay(750, signal);
      }
    }
  } finally {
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
}

export async function deleteDownloadedEpub(relativePath: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  assertSafeBookPath(relativePath);
  await deleteDataFile(relativePath);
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
  signal?: AbortSignal,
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
      for (const candidate of matches) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const candidatePath = `${directory}/${candidate.name}`;
        const headerOk = await hasValidCoverHeader(candidatePath, candidate.size).catch(
          () => false,
        );
        if (!headerOk) continue;
        if (candidate.uri) return Capacitor.convertFileSrc(candidate.uri);
        const fallbackUri = await getDataUri(candidatePath).catch(() => null);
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
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const headerOk = await hasValidCoverHeader(legacyPath, legacy.size).catch(() => false);
        if (headerOk) {
          if (legacy.uri) return Capacitor.convertFileSrc(legacy.uri);
          const legacyUri = await getDataUri(legacyPath).catch(() => null);
          if (legacyUri?.uri) return Capacitor.convertFileSrc(legacyUri.uri);
        }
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

async function readCachedCoverFile(
  path: string,
  signal?: AbortSignal,
  resolveCanDownload?: () => Promise<boolean>,
): Promise<string | null> {
  const valid = await statDataPath(path).catch(() => null);
  if (!valid || valid.type !== 'file' || valid.size === 0) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  let headerValid: boolean;
  try {
    headerValid = await hasValidCoverHeader(path, valid.size);
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!resolveCanDownload) return null;
    const canDownload = await resolveCanDownload();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!canDownload) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') {
        return null;
      }
      throw error;
    }
    headerValid = false;
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!headerValid) {
    await deleteDataFileQuietly(path);
    return null;
  }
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
  resolveCanDownload?: (() => Promise<boolean>) | undefined;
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
        options.resolveCanDownload,
      );
      if (existingAuthoritative !== null) {
        markCoverSlotPublished(options.slotKey, authoritativeFileName, slot.authoritativeRevision);
        return existingAuthoritative;
      }
    }
    const cached = await readCachedCoverFile(
      options.path,
      options.signal,
      options.resolveCanDownload,
    );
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

  let resolvedCanDownload: boolean | undefined;
  const resolveCanDownload = async (): Promise<boolean> => {
    if (resolvedCanDownload === undefined) {
      resolvedCanDownload =
        typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
    }
    return resolvedCanDownload;
  };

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
    const cached = await readCachedCoverFile(path, signal, resolveCanDownload);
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
            resolveCanDownload,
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
      resolveCanDownload,
    });
    if (verifiedCached !== null) return verifiedCached;
  }

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const canDownload = await resolveCanDownload();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!canDownload) {
    if (options?.offlineFallback !== false) {
      const fallback = await findOfflineCachedCover(
        directory,
        fileName,
        slotPrefix,
        seriesId,
        signal,
      );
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
        resolveCanDownload,
      });
      if (settledVerified !== null) return settledVerified;
    } else {
      const settledCached = await readCachedCoverFile(path, signal, resolveCanDownload);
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
        if (!beforeTransfer && !(await hasLiveTransferTransport(undefined, undefined, isAborted))) {
          throw new EpubTransferError(undefined, true, true);
        }
        try {
          return await stagePartialFile<string>({
            directory,
            finalPath: path,
            clearExistingPartial: true,
            transfer: async (temporaryUri, temporaryPath) => {
              for (let index = 0; index < targets.length; index += 1) {
                if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                const target = targets[index]!;
                let recoveredCoverStatus: number | undefined;
                let abortedCoverTransfer = false;
                try {
                  await downloadFileWithRedirects({
                    initialUrl: target.url,
                    normalizedInitialUrl: target.normalizedUrl,
                    serverOrigin: target.serverOrigin,
                    path: temporaryUri,
                    temporaryPath,
                    expectedKind: 'cover',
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
                  if (
                    isAborted() ||
                    (error instanceof DOMException && error.name === 'AbortError')
                  ) {
                    abortedCoverTransfer = true;
                  } else {
                    if (error instanceof KavitaError || error instanceof EpubTransferError) {
                      throw error;
                    }
                    const { status } = readTransferFailure(error);
                    if (status === undefined) throw error;
                    recoveredCoverStatus = status;
                  }
                }
                if (abortedCoverTransfer) {
                  throw new DOMException('Aborted', 'AbortError');
                }
                if (recoveredCoverStatus === 404 && index + 1 < targets.length) {
                  await deleteDataFileQuietly(temporaryPath);
                  continue;
                }
                if (recoveredCoverStatus !== undefined) {
                  throw createCoverHttpError(recoveredCoverStatus);
                }
              }
            },
            verify: async (downloaded, temporaryPath) => {
              if (downloaded.type !== 'file' || downloaded.size === 0)
                throw new Error('Kavita returned an empty cover.');
              if (!(await hasValidCoverHeader(temporaryPath, downloaded.size))) {
                throw new Error('Kavita did not return a supported cover image.');
              }
              if (isAborted()) throw new DOMException('Aborted', 'AbortError');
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
  if (!options?.serverId) {
    try {
      await rmdirDataDirectory(BOOK_DIRECTORY);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
      throw error;
    }
    return;
  }

  const namespacePrefix = options.serverId.replaceAll(':', '-');
  assertSafeBookId(namespacePrefix);
  const targets = new Set<string>();
  for (const trackedPath of options.trackedPaths ?? []) {
    if (!isServerBookDownloadPath(trackedPath, options.serverId)) continue;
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
      if (file.type !== 'file' || !isServerBookFileName(file.name, options.serverId)) continue;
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
