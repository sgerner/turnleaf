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
import { Network } from '@capacitor/network';
import { recordDiagnostic } from '../diagnostics/log';
import {
  advanceRedirect,
  assertSafeTransferTarget,
  createRedirectState,
  KavitaError,
  nativeHeader,
} from '../kavita/redirects';
import { ServerUrlError } from '../kavita/url';
import { AppPrivateTransfer } from '../native/private-transfer';
import type * as EpubValidationModule from './epub-validation';
import type { EpubArchiveTarget, EpubExtractedChunkConsumer } from './epub-validation';
import { CoverTransferError, EpubTransferError } from './transfer-errors';
import {
  assertSafeBookDownloadToken,
  assertSafeBookFileId,
  bookFileId,
  createBookDownloadToken,
  createTokenizedBookFileId,
  isServerBookDownloadPath,
  isServerBookFileName,
} from './book-paths';

export {
  assertSafeBookDownloadToken,
  CoverTransferError,
  createBookDownloadToken,
  createTokenizedBookFileId,
  EpubTransferError,
  isServerBookDownloadPath,
  isServerBookFileName,
};

let epubValidationPromise: Promise<typeof EpubValidationModule> | null = null;

function loadEpubValidation(): Promise<typeof EpubValidationModule> {
  if (!epubValidationPromise) {
    const loading = import('./epub-validation').catch((error: unknown) => {
      if (epubValidationPromise === loading) epubValidationPromise = null;
      throw error;
    });
    epubValidationPromise = loading;
  }
  return epubValidationPromise;
}

function isEpubValidationError(error: unknown): boolean {
  return error instanceof Error && error.name === 'EpubValidationError';
}

function isAndroidNative(): boolean {
  return Capacitor.getPlatform?.() === 'android';
}

const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
const COVER_HEADER_BYTES = 16;
const EPUB_WRITE_CHUNK_BYTES = 3 * 1024 * 1024;
const EPUB_MAX_CHAPTER_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const EPUB_CONNECT_TIMEOUT_MS = 10_000;
const EPUB_READ_TIMEOUT_MS = 60_000;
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

async function renameDataPath(from: string, to: string): Promise<void> {
  try {
    await Filesystem.rename({ from, to, directory: Directory.Data });
  } catch (error) {
    if (isStorageFullError(error)) {
      throw new EpubTransferError(undefined, false, false, false, true);
    }
    throw error;
  }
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

function encodeChunkBase64(chunk: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < chunk.length; start += 8192) {
    binary += String.fromCharCode(...chunk.subarray(start, start + 8192));
  }
  return btoa(binary);
}

async function writePreparedEpub(
  path: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  try {
    for (let offset = 0; offset < bytes.length; offset += EPUB_WRITE_CHUNK_BYTES) {
      throwIfAborted(signal);
      const chunk = bytes.subarray(offset, offset + EPUB_WRITE_CHUNK_BYTES);
      const data = encodeChunkBase64(chunk);
      if (offset === 0) await writeDataFile(path, data);
      else await Filesystem.appendFile({ path, directory: Directory.Data, data });
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (isStorageFullError(error)) {
      throw new EpubTransferError(undefined, false, false, false, true);
    }
    throw error;
  }
}

interface ChunkedEpubFileWriter {
  onChunk: EpubExtractedChunkConsumer;
  finish: () => Promise<number>;
  hasWrittenToDisk: () => boolean;
}

function createChunkedEpubFileWriter(path: string, signal?: AbortSignal): ChunkedEpubFileWriter {
  let buffer: Uint8Array | null = null;
  let bufferedLength = 0;
  let wroteFirstChunk = false;
  let touchedDisk = false;
  let totalWritten = 0;

  const flushSlice = async (slice: Uint8Array): Promise<void> => {
    throwIfAborted(signal);
    const data = encodeChunkBase64(slice);
    try {
      if (!wroteFirstChunk) {
        touchedDisk = true;
        await writeDataFile(path, data);
        wroteFirstChunk = true;
      } else {
        await Filesystem.appendFile({ path, directory: Directory.Data, data });
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      if (isStorageFullError(error)) {
        throw new EpubTransferError(undefined, false, false, false, true);
      }
      throw error;
    }
    totalWritten += slice.byteLength;
  };

  return {
    onChunk: async (chunk: Uint8Array) => {
      throwIfAborted(signal);
      if (chunk.byteLength === 0) return;
      let cursor = 0;
      while (cursor < chunk.byteLength) {
        if (bufferedLength === 0 && chunk.byteLength - cursor >= EPUB_WRITE_CHUNK_BYTES) {
          await flushSlice(chunk.subarray(cursor, cursor + EPUB_WRITE_CHUNK_BYTES));
          cursor += EPUB_WRITE_CHUNK_BYTES;
          continue;
        }
        buffer ??= new Uint8Array(EPUB_WRITE_CHUNK_BYTES);
        const space = EPUB_WRITE_CHUNK_BYTES - bufferedLength;
        const take = Math.min(space, chunk.byteLength - cursor);
        buffer.set(chunk.subarray(cursor, cursor + take), bufferedLength);
        bufferedLength += take;
        cursor += take;
        if (bufferedLength === EPUB_WRITE_CHUNK_BYTES) {
          await flushSlice(buffer);
          bufferedLength = 0;
        }
      }
    },
    finish: async () => {
      throwIfAborted(signal);
      if (bufferedLength > 0 && buffer !== null) {
        await flushSlice(buffer.subarray(0, bufferedLength));
        bufferedLength = 0;
      }
      buffer = null;
      return totalWritten;
    },
    hasWrittenToDisk: () => touchedDisk,
  };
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

export interface SiblingEpubDownloadTarget {
  key: string;
  bookId: string;
  archiveTarget: EpubArchiveTarget;
}

export interface DownloadedSiblingBookFile extends DownloadedBookFile {
  key: string;
}

export interface DownloadedBookFile {
  relativePath: string;
  nativeUri: string;
  webViewUrl: string;
  size: number;
  transferredSize?: number;
  spineCount?: number | null;
  linearSpineCount?: number | null;
  siblings?: DownloadedSiblingBookFile[];
}

export interface EpubDownloadOptions {
  archiveTarget?: EpubArchiveTarget | undefined;
  siblingTargets?: readonly SiblingEpubDownloadTarget[] | undefined;
  runId?: string | undefined;
  downloadToken?: string | undefined;
  tokenizePath?: boolean | undefined;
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

function createExtractedEpubPartialPath(
  bookId: string,
  runId: string,
  attempt: number,
  role: 'extracted' | 'sibling',
): string {
  const safeRunSegment = runId.replaceAll('_', '-');
  const attemptSuffix = attempt === 0 ? '' : `-attempt-${attempt}`;
  return `${BOOK_DIRECTORY}/${bookId}.${safeRunSegment}${attemptSuffix}-${role}.epub${PARTIAL_SUFFIX}`;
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

export function bookDownloadPath(
  bookId: string,
  claimedPaths?: ReadonlySet<string>,
): string | null {
  const fileId = bookFileId(bookId);
  try {
    assertSafeBookId(fileId);
  } catch {
    return null;
  }
  const candidatePath = `${BOOK_DIRECTORY}/${fileId}.epub`;
  if (claimedPaths?.has(candidatePath)) return null;
  return candidatePath;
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

const STORAGE_FULL_MESSAGE_PATTERN =
  /\b(?:OS-PLUG-FLTR-0012|ENOSPC|EDQUOT|NSFileWriteOutOfSpaceError|QuotaExceededError)\b|no space left on device|disk quota exceeded|NSCocoaErrorDomain[^\n]*\b640\b/i;

function isStorageFullError(error: unknown): boolean {
  const visited = new Set<unknown>();
  const queue: unknown[] = [error];
  let inspected = 0;
  while (queue.length > 0 && inspected < 16) {
    const current = queue.shift();
    if (current == null || visited.has(current)) continue;
    visited.add(current);
    inspected += 1;
    if (typeof current === 'string') {
      if (STORAGE_FULL_MESSAGE_PATTERN.test(current)) return true;
      continue;
    }
    if (typeof current !== 'object') continue;
    const record = current as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : undefined;
    if (name === 'QuotaExceededError') return true;
    const code = typeof record.code === 'string' ? record.code : undefined;
    if (
      code === 'OS-PLUG-FLTR-0012' ||
      code === 'ENOSPC' ||
      code === 'EDQUOT' ||
      code === 'QuotaExceededError' ||
      code === 'NSFileWriteOutOfSpaceError'
    ) {
      return true;
    }
    const domain = typeof record.domain === 'string' ? record.domain : undefined;
    if (domain === 'NSCocoaErrorDomain' && (record.code === 640 || record.code === '640')) {
      return true;
    }
    const message = typeof record.message === 'string' ? record.message : undefined;
    if (message && STORAGE_FULL_MESSAGE_PATTERN.test(message)) return true;
    const errorMessage = typeof record.errorMessage === 'string' ? record.errorMessage : undefined;
    if (errorMessage && STORAGE_FULL_MESSAGE_PATTERN.test(errorMessage)) return true;
    const localizedDescription =
      typeof record.localizedDescription === 'string' ? record.localizedDescription : undefined;
    if (localizedDescription && STORAGE_FULL_MESSAGE_PATTERN.test(localizedDescription)) {
      return true;
    }
    if (record.data !== undefined) queue.push(record.data);
    if (record.cause !== undefined) queue.push(record.cause);
    if (record.error !== undefined) queue.push(record.error);
    if (record.underlyingError !== undefined) queue.push(record.underlyingError);
  }
  return false;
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
  storageFull: boolean;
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
  const storageFull = code === 'OS-PLUG-FLTR-0012' || isStorageFullError(error);
  return { code, status, headers, storageFull };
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
  maxDownloadBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  isAborted?: (() => boolean) | undefined;
  onHop?: ((url: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
  onTransferSpawned?: ((transfer: SpawnedTransferHandle) => void) | undefined;
}): Promise<void> {
  if (!options.apiKey.trim()) throw new Error('Enter a Kavita auth key.');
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
      const usePrivateTransfer =
        isAndroidNative() ||
        (Capacitor.getPlatform?.() === 'ios' && options.maxDownloadBytes !== undefined);
      if (usePrivateTransfer) {
        const maxDownloadBytesOption =
          options.maxDownloadBytes !== undefined
            ? { maxDownloadBytes: options.maxDownloadBytes }
            : {};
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
                ...maxDownloadBytesOption,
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
              ...maxDownloadBytesOption,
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
      return;
    } catch (error) {
      if (aborted()) throw new DOMException('Aborted', 'AbortError');
      if (error instanceof EpubTransferError) throw error;
      const { code, status, headers } = readTransferFailure(error);
      if (code === 'OS-PLUG-FLTR-0010' && status !== undefined && status >= 300 && status < 400) {
        const nextUrl = advanceRedirect(redirects, status, nativeHeader(headers, 'location'));
        if (nextUrl) continue;
      }
      throw error;
    }
  }
}

interface StagedExtractedEpub {
  partialPath: string;
  finalPath: string;
  file: DownloadedBookFile;
}

async function verifyStagedExtractedEpub(
  partialPath: string,
  finalPath: string,
  expectedExtractedSize: number,
  validateEpubArchive: typeof EpubValidationModule.validateEpubArchive,
  signal?: AbortSignal,
): Promise<StagedExtractedEpub> {
  throwIfAborted(signal);
  const readPartialRange = (offset: number, length: number) =>
    readNativeRange(partialPath, offset, length);
  const written = await statDataPath(partialPath);
  if (written.type !== 'file' || written.size !== expectedExtractedSize) {
    throw new Error('The extracted EPUB could not be saved.');
  }
  const validated = await validateEpubArchive(written.size, readPartialRange, {
    allowContainerRecovery: true,
    includeMetadata: true,
  });
  throwIfAborted(signal);
  let finalSize = written.size;
  let { spineCount, linearSpineCount } = validated;
  if (validated.repaired) {
    await writePreparedEpub(partialPath, validated.repaired, signal);
    throwIfAborted(signal);
    const repairedStat = await statDataPath(partialPath);
    if (repairedStat.type !== 'file' || repairedStat.size !== validated.repaired.length) {
      throw new Error('The extracted EPUB could not be saved.');
    }
    const verified = await validateEpubArchive(repairedStat.size, readPartialRange, {
      includeMetadata: true,
    });
    finalSize = repairedStat.size;
    spineCount = verified.spineCount ?? spineCount;
    linearSpineCount = verified.linearSpineCount ?? linearSpineCount;
  }
  throwIfAborted(signal);
  const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
  return {
    partialPath,
    finalPath,
    file: {
      relativePath: finalPath,
      nativeUri,
      webViewUrl,
      size: finalSize,
      transferredSize: expectedExtractedSize,
      spineCount,
      linearSpineCount,
    },
  };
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
  const resolvedBookId =
    options?.downloadToken !== undefined
      ? createTokenizedBookFileId(bookId, options.downloadToken)
      : options?.tokenizePath
        ? createTokenizedBookFileId(bookId)
        : bookId;
  assertSafeBookId(resolvedBookId);
  const normalizedSiblings: Array<{
    key: string;
    bookId: string;
    finalPath: string;
    archiveTarget: EpubArchiveTarget;
  }> = [];
  if (options?.siblingTargets) {
    const seenBookIds = new Set<string>([resolvedBookId]);
    for (const sibling of options.siblingTargets) {
      if (sibling.archiveTarget.ambiguous) continue;
      assertSafeBookId(sibling.bookId);
      if (seenBookIds.has(sibling.bookId)) continue;
      seenBookIds.add(sibling.bookId);
      const siblingFinalPath = `${BOOK_DIRECTORY}/${sibling.bookId}.epub`;
      assertSafeBookPath(siblingFinalPath);
      normalizedSiblings.push({
        key: sibling.key,
        bookId: sibling.bookId,
        finalPath: siblingFinalPath,
        archiveTarget: sibling.archiveTarget,
      });
    }
  }

  await cleanupInterruptedEpubDownloads();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new EpubTransferError(undefined, true, true);
  }
  if (!beforeTransfer && !(await hasLiveTransferTransport(signal))) {
    throw new EpubTransferError(undefined, true, true);
  }
  const finalPath = `${BOOK_DIRECTORY}/${resolvedBookId}.epub`;
  const runId = options?.runId ?? createEpubRunId();
  assertSafeDownloadRunId(runId);
  let activeHopUrl = target.normalizedUrl;
  const progressSource =
    isAndroidNative() || Capacitor.getPlatform?.() === 'ios' ? AppPrivateTransfer : FileTransfer;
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
        resolvedBookId,
        runId,
        attempt,
        options?.runId !== undefined,
      );
      const transfers: SpawnedTransferHandle[] = [];
      const stagedExtractedPartials = new Set<string>();
      const cleanupStagedExtractedPartials = async (): Promise<void> => {
        const paths = [...stagedExtractedPartials];
        stagedExtractedPartials.clear();
        await Promise.all(paths.map((partialPath) => deleteDataFileQuietly(partialPath)));
      };
      type VerifiedDownloadAttempt =
        | { kind: 'direct'; file: DownloadedBookFile }
        | {
            kind: 'extracted';
            file: DownloadedBookFile;
            primary: StagedExtractedEpub;
            siblings: Array<StagedExtractedEpub & { key: string }>;
          };
      try {
        const published = await stagePartialFile<VerifiedDownloadAttempt>({
          directory: BOOK_DIRECTORY,
          finalPath,
          temporaryPath,
          signal,
          transfer: async (temporaryUri) => {
            activeHopUrl = target.normalizedUrl;
            try {
              await downloadFileWithRedirects({
                initialUrl: target.normalizedUrl,
                normalizedInitialUrl: target.normalizedUrl,
                serverOrigin: target.serverOrigin,
                path: temporaryUri,
                apiKey,
                progress: Boolean(listener),
                connectTimeout: EPUB_CONNECT_TIMEOUT_MS,
                readTimeout: EPUB_READ_TIMEOUT_MS,
                maxDownloadBytes: EPUB_MAX_CHAPTER_ARCHIVE_BYTES,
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
              if (error instanceof KavitaError || error instanceof EpubTransferError) throw error;
              const { code, status, storageFull } = readTransferFailure(error);
              if (storageFull) {
                throw new EpubTransferError(undefined, false, false, false, true);
              }
              if (code === 'OS-PLUG-FLTR-0005') {
                throw new EpubTransferError(undefined, false, false, true);
              }
              const connectionFailed = code === 'OS-PLUG-FLTR-0008';
              const retryable =
                status === undefined ? connectionFailed : RETRYABLE_HTTP_STATUSES.has(status);
              if (attempt > 0 || !retryable) {
                throw new EpubTransferError(status, connectionFailed);
              }
              throw new RetryableEpubTransferError(status, connectionFailed);
            }
          },
          verify: async (stat, path) => {
            const { EpubValidationError, inspectDownloadedChapterResponse, validateEpubArchive } =
              await loadEpubValidation();
            throwIfAborted(signal);
            if (stat.type !== 'file') {
              throw new EpubValidationError('Kavita did not return an EPUB file.');
            }
            const readRange = (offset: number, length: number) =>
              readNativeRange(path, offset, length);
            const chapter = await inspectDownloadedChapterResponse(
              stat.size,
              readRange,
              options?.archiveTarget,
            );
            throwIfAborted(signal);
            if (chapter.kind === 'direct-epub') {
              let { spineCount, linearSpineCount } = chapter;
              if (chapter.repaired) {
                await writePreparedEpub(path, chapter.repaired, signal);
                throwIfAborted(signal);
                const written = await statDataPath(path);
                if (written.type !== 'file' || written.size !== chapter.repaired.length) {
                  throw new Error('The extracted EPUB could not be saved.');
                }
                const verified = await validateEpubArchive(written.size, readRange, {
                  includeMetadata: true,
                });
                spineCount = verified.spineCount ?? spineCount;
                linearSpineCount = verified.linearSpineCount ?? linearSpineCount;
              }
              const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
              return {
                kind: 'direct',
                file: {
                  relativePath: finalPath,
                  nativeUri,
                  webViewUrl,
                  size: chapter.repaired?.length ?? stat.size,
                  transferredSize: chapter.transferredSize,
                  spineCount,
                  linearSpineCount,
                },
              };
            }

            const primaryPartialPath = createExtractedEpubPartialPath(
              resolvedBookId,
              runId,
              attempt,
              'extracted',
            );
            stagedExtractedPartials.add(primaryPartialPath);
            const primaryWriter = createChunkedEpubFileWriter(primaryPartialPath, signal);
            const primaryExtractedSize = await chapter.extractPrimary(primaryWriter.onChunk);
            await primaryWriter.finish();
            const stagedPrimary = await verifyStagedExtractedEpub(
              primaryPartialPath,
              finalPath,
              primaryExtractedSize,
              validateEpubArchive,
              signal,
            );

            const stagedSiblings: Array<StagedExtractedEpub & { key: string }> = [];
            for (const sibling of normalizedSiblings) {
              throwIfAborted(signal);
              const siblingPartialPath = createExtractedEpubPartialPath(
                sibling.bookId,
                runId,
                attempt,
                'sibling',
              );
              const siblingWriter = createChunkedEpubFileWriter(siblingPartialPath, signal);
              try {
                stagedExtractedPartials.add(siblingPartialPath);
                const extractedSize = await chapter.matchAndExtractSibling(
                  sibling.archiveTarget,
                  siblingWriter.onChunk,
                );
                if (extractedSize === null) {
                  stagedExtractedPartials.delete(siblingPartialPath);
                  if (siblingWriter.hasWrittenToDisk()) {
                    await deleteDataFileQuietly(siblingPartialPath);
                  }
                  continue;
                }
                await siblingWriter.finish();
                const stagedSibling = await verifyStagedExtractedEpub(
                  siblingPartialPath,
                  sibling.finalPath,
                  extractedSize,
                  validateEpubArchive,
                  signal,
                );
                stagedSiblings.push({ ...stagedSibling, key: sibling.key });
              } catch (siblingError) {
                stagedExtractedPartials.delete(siblingPartialPath);
                if (siblingWriter.hasWrittenToDisk()) {
                  await deleteDataFileQuietly(siblingPartialPath);
                }
                throwIfAborted(signal);
                if (siblingError instanceof DOMException && siblingError.name === 'AbortError') {
                  throw siblingError;
                }
                if (
                  siblingError instanceof EpubValidationError ||
                  isEpubValidationError(siblingError)
                ) {
                  continue;
                }
                const siblingStorageFull =
                  (siblingError instanceof EpubTransferError && siblingError.storageFull) ||
                  isStorageFullError(siblingError);
                recordDiagnostic({
                  category: 'download',
                  endpoint: EPUB_DOWNLOAD_ENDPOINT,
                  detail: siblingStorageFull
                    ? 'download-sibling-storage-full'
                    : 'download-sibling-skipped',
                });
                if (siblingStorageFull) {
                  break;
                }
                continue;
              }
            }

            return {
              kind: 'extracted',
              file: stagedPrimary.file,
              primary: stagedPrimary,
              siblings: stagedSiblings,
            };
          },
          publish: async (path, verified) => {
            throwIfAborted(signal);
            options?.onIrreversibleCommit?.();
            if (verified.kind === 'direct') {
              await renameDataPath(path, finalPath);
              return verified;
            }
            await renameDataPath(verified.primary.partialPath, finalPath);
            stagedExtractedPartials.delete(verified.primary.partialPath);
            const publishedSiblings: DownloadedSiblingBookFile[] = [];
            for (const sibling of verified.siblings) {
              try {
                await renameDataPath(sibling.partialPath, sibling.finalPath);
                stagedExtractedPartials.delete(sibling.partialPath);
                publishedSiblings.push({ ...sibling.file, key: sibling.key });
              } catch (publishError) {
                stagedExtractedPartials.delete(sibling.partialPath);
                await deleteDataFileQuietly(sibling.partialPath);
                const siblingStorageFull =
                  (publishError instanceof EpubTransferError && publishError.storageFull) ||
                  isStorageFullError(publishError);
                recordDiagnostic({
                  category: 'download',
                  endpoint: EPUB_DOWNLOAD_ENDPOINT,
                  detail: siblingStorageFull
                    ? 'download-sibling-storage-full'
                    : 'download-sibling-skipped',
                });
                if (siblingStorageFull) {
                  await cleanupStagedExtractedPartials();
                  break;
                }
              }
            }
            await cleanupStagedExtractedPartials();
            await deleteDataFileQuietly(path);
            return {
              kind: 'direct',
              file: {
                ...verified.primary.file,
                ...(publishedSiblings.length > 0 ? { siblings: publishedSiblings } : {}),
              },
            };
          },
          onFailure: async (path) => {
            await cleanupStagedExtractedPartials();
            await releaseFailedAttemptPartial(path, transfers);
          },
        });
        return published.file;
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
    const { validateEpubArchive } = await loadEpubValidation();
    const validated = await validateEpubArchive(
      stat.size,
      (offset, length) => readNativeRange(relativePath, offset, length),
      { includeMetadata: true },
    );
    const { nativeUri, webViewUrl } = await resolveDataFileUrls(relativePath);
    return {
      relativePath,
      nativeUri,
      webViewUrl,
      size: stat.size,
      spineCount: validated.spineCount,
      linearSpineCount: validated.linearSpineCount,
    };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return null;
    if (!isEpubValidationError(error)) throw error;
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

interface IndexedCoverFile {
  name: string;
  size: number;
  mtime: number;
  uri?: string | undefined;
}

interface CoverDirectoryIndexState {
  files: Map<string, IndexedCoverFile>;
  bySlot: Map<string, Set<string>>;
}

interface PendingCoverDirectoryLoad {
  invalidated: boolean;
  upserts: Map<string, IndexedCoverFile>;
  deletes: Set<string>;
  promise: Promise<CoverDirectoryIndexState | null>;
}

interface VerifiedCoverHeaderEntry {
  size: number;
  mtime: number | null;
}

interface VerifiedCoverMiss {
  clearEpoch: number;
  pathVersion: number;
  slotKey: string | null;
  slotRevision: number;
  authoritativeFileName: string;
  authoritativeRevision: number;
  publishedFileName: string | null;
  publishedRevision: number;
}

const coverTransfers = new Map<string, CoverTransferEntry>();
const pendingCoverTransfers: CoverTransferEntry[] = [];
const activeCoverTransfers = new Set<Promise<void>>();
const coverSlots = new Map<string, CoverSlotState>();
const coverDirectoryIndexes = new Map<string, CoverDirectoryIndexState>();
const pendingCoverDirectoryLoads = new Map<string, PendingCoverDirectoryLoad>();
const verifiedCoverHeaders = new Map<string, VerifiedCoverHeaderEntry>();
const coverPathVersions = new Map<string, number>();
let verifiedCoverMissesBySignal = new WeakMap<AbortSignal, Map<string, VerifiedCoverMiss>>();
let coverCacheClearEpoch = 0;

function normalizeCoverMtime(mtime: number | undefined): number | null {
  return typeof mtime === 'number' && Number.isFinite(mtime) ? mtime : null;
}

function isVerifiedCoverHeader(path: string, size: number, mtime: number | undefined): boolean {
  if (!Number.isSafeInteger(size) || size < 3) return false;
  const cached = verifiedCoverHeaders.get(path);
  if (!cached) return false;
  return cached.size === size && cached.mtime === normalizeCoverMtime(mtime);
}

function recordVerifiedCoverHeader(path: string, size: number, mtime: number | undefined): void {
  if (!Number.isSafeInteger(size) || size < 3) return;
  verifiedCoverHeaders.set(path, { size, mtime: normalizeCoverMtime(mtime) });
}

function getCoverPathVersion(path: string): number {
  return coverPathVersions.get(path) ?? 0;
}

function bumpCoverPathVersion(path: string): void {
  coverPathVersions.set(path, (coverPathVersions.get(path) ?? 0) + 1);
}

function isIndexableCoverFileName(entryName: string): boolean {
  return entryName.endsWith('.img') && !entryName.endsWith(`.img${PARTIAL_SUFFIX}`);
}

function coverSlotPrefixesForFileName(entryName: string): string[] {
  if (!isIndexableCoverFileName(entryName)) {
    return [];
  }
  const stem = entryName.slice(0, -4);
  if (!stem) return [];
  const prefixes = [stem];
  let searchFrom = 0;
  while (searchFrom < stem.length) {
    const dashIndex = stem.indexOf('--', searchFrom);
    if (dashIndex === -1) break;
    if (dashIndex > 0) {
      prefixes.push(stem.slice(0, dashIndex));
    }
    searchFrom = dashIndex + 2;
  }
  return prefixes;
}

function applyCoverIndexUpsert(index: CoverDirectoryIndexState, entry: IndexedCoverFile): void {
  if (!isIndexableCoverFileName(entry.name)) return;
  index.files.set(entry.name, entry);
  for (const prefix of coverSlotPrefixesForFileName(entry.name)) {
    let slotSet = index.bySlot.get(prefix);
    if (!slotSet) {
      slotSet = new Set<string>();
      index.bySlot.set(prefix, slotSet);
    }
    slotSet.add(entry.name);
  }
}

function applyCoverIndexDelete(index: CoverDirectoryIndexState, fileName: string): void {
  if (!index.files.delete(fileName)) return;
  for (const prefix of coverSlotPrefixesForFileName(fileName)) {
    const slotSet = index.bySlot.get(prefix);
    if (!slotSet) continue;
    slotSet.delete(fileName);
    if (slotSet.size === 0) index.bySlot.delete(prefix);
  }
}

function upsertIndexedCoverFile(directory: string, entry: IndexedCoverFile): void {
  if (!isIndexableCoverFileName(entry.name)) return;
  const existingIndex = coverDirectoryIndexes.get(directory);
  if (existingIndex) {
    applyCoverIndexUpsert(existingIndex, entry);
  }
  const pending = pendingCoverDirectoryLoads.get(directory);
  if (pending && !pending.invalidated) {
    pending.deletes.delete(entry.name);
    pending.upserts.set(entry.name, entry);
  }
}

function removeIndexedCoverFile(directory: string, fileName: string): void {
  const existingIndex = coverDirectoryIndexes.get(directory);
  if (existingIndex) {
    applyCoverIndexDelete(existingIndex, fileName);
  }
  const pending = pendingCoverDirectoryLoads.get(directory);
  if (pending && !pending.invalidated) {
    pending.upserts.delete(fileName);
    pending.deletes.add(fileName);
  }
}

function getCoverDirectoryIndex(directory: string): Promise<CoverDirectoryIndexState | null> {
  const cached = coverDirectoryIndexes.get(directory);
  if (cached) return Promise.resolve(cached);
  const existingPending = pendingCoverDirectoryLoads.get(directory);
  if (existingPending && !existingPending.invalidated) {
    return existingPending.promise;
  }
  if (typeof Filesystem.readdir !== 'function') return Promise.resolve(null);
  const loadState: PendingCoverDirectoryLoad = {
    invalidated: false,
    upserts: new Map(),
    deletes: new Set(),
    promise: Promise.resolve(null),
  };
  loadState.promise = (async () => {
    let files: ReaddirResult['files'];
    try {
      const listing = await readdirDataDirectory(directory);
      if (!listing?.files) return null;
      files = listing.files;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') {
        files = [];
      } else {
        return null;
      }
    }
    const built: CoverDirectoryIndexState = {
      files: new Map(),
      bySlot: new Map(),
    };
    for (const file of files) {
      if (file.type !== 'file' || !isIndexableCoverFileName(file.name)) continue;
      applyCoverIndexUpsert(built, {
        name: file.name,
        size: Number.isFinite(file.size) ? file.size : 0,
        mtime: typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? file.mtime : 0,
        uri: file.uri,
      });
    }
    for (const deletedName of loadState.deletes) {
      applyCoverIndexDelete(built, deletedName);
    }
    for (const upsertedEntry of loadState.upserts.values()) {
      applyCoverIndexUpsert(built, upsertedEntry);
    }
    if (!loadState.invalidated) {
      coverDirectoryIndexes.set(directory, built);
    }
    return built;
  })().finally(() => {
    if (pendingCoverDirectoryLoads.get(directory) === loadState) {
      pendingCoverDirectoryLoads.delete(directory);
    }
  });
  pendingCoverDirectoryLoads.set(directory, loadState);
  return loadState.promise;
}

async function deleteCoverFileQuietly(directory: string, fileName: string): Promise<void> {
  const path = `${directory}/${fileName}`;
  verifiedCoverHeaders.delete(path);
  bumpCoverPathVersion(path);
  try {
    await deleteDataFile(path);
    removeIndexedCoverFile(directory, fileName);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') {
      removeIndexedCoverFile(directory, fileName);
    }
  }
}

function deleteCoverPathQuietly(path: string): Promise<void> {
  const slashIndex = path.lastIndexOf('/');
  if (slashIndex <= 0) {
    verifiedCoverHeaders.delete(path);
    bumpCoverPathVersion(path);
    return deleteDataFileQuietly(path);
  }
  return deleteCoverFileQuietly(path.slice(0, slashIndex), path.slice(slashIndex + 1));
}

function recordVerifiedCoverMiss(
  signal: AbortSignal | undefined,
  path: string,
  slotKey: string | null,
  slotRevision: number,
  fileName: string,
): void {
  if (!signal || signal.aborted) return;
  const currentSlot = slotKey ? coverSlots.get(slotKey) : undefined;
  if (currentSlot && currentSlot.pendingCommits > 0) return;
  let byPath = verifiedCoverMissesBySignal.get(signal);
  if (!byPath) {
    byPath = new Map();
    verifiedCoverMissesBySignal.set(signal, byPath);
  }
  byPath.set(path, {
    clearEpoch: coverCacheClearEpoch,
    pathVersion: getCoverPathVersion(path),
    slotKey,
    slotRevision,
    authoritativeFileName: currentSlot?.authoritativeFileName ?? fileName,
    authoritativeRevision: currentSlot?.authoritativeRevision ?? slotRevision,
    publishedFileName: currentSlot?.publishedFileName ?? null,
    publishedRevision: currentSlot?.publishedRevision ?? 0,
  });
}

function consumeVerifiedCoverMiss(
  signal: AbortSignal | undefined,
  path: string,
  slotKey: string | null,
  slotRevision: number,
  fileName: string,
): boolean {
  if (!signal || signal.aborted) return false;
  const byPath = verifiedCoverMissesBySignal.get(signal);
  const miss = byPath?.get(path);
  if (!miss) return false;
  byPath?.delete(path);
  if (
    miss.clearEpoch !== coverCacheClearEpoch ||
    miss.pathVersion !== getCoverPathVersion(path) ||
    miss.slotKey !== slotKey ||
    miss.slotRevision !== slotRevision ||
    coverTransfers.has(path)
  ) {
    return false;
  }
  if (slotKey) {
    const currentSlot = coverSlots.get(slotKey);
    if (
      !currentSlot ||
      currentSlot.pendingCommits > 0 ||
      currentSlot.authoritativeFileName !== fileName ||
      currentSlot.authoritativeFileName !== miss.authoritativeFileName ||
      currentSlot.authoritativeRevision !== miss.authoritativeRevision ||
      currentSlot.publishedFileName !== miss.publishedFileName ||
      currentSlot.publishedRevision !== miss.publishedRevision
    ) {
      return false;
    }
  }
  return true;
}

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
  const index = await getCoverDirectoryIndex(directory);
  if (!index) return;
  const slotFileNames = index.bySlot.get(slotPrefix);
  if (!slotFileNames || slotFileNames.size === 0) return;
  for (const candidateName of [...slotFileNames]) {
    if (candidateName === activeFileName || !isSameCoverSlotFile(candidateName, slotPrefix)) {
      continue;
    }
    if (getProtectedFileNames?.().has(candidateName)) {
      continue;
    }
    await deleteCoverFileQuietly(directory, candidateName);
  }
}

async function resolveIndexedOfflineCover(
  directory: string,
  entry: IndexedCoverFile,
  signal?: AbortSignal,
): Promise<string | null> {
  if (entry.size <= 0) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const candidatePath = `${directory}/${entry.name}`;
  if (!isVerifiedCoverHeader(candidatePath, entry.size, entry.mtime)) {
    let headerOk: boolean;
    try {
      headerOk = await hasValidCoverHeader(candidatePath, entry.size);
    } catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return null;
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!headerOk) {
      await deleteCoverFileQuietly(directory, entry.name);
      return null;
    }
    recordVerifiedCoverHeader(candidatePath, entry.size, entry.mtime);
  }
  if (entry.uri) return Capacitor.convertFileSrc(entry.uri);
  const fallbackUri = await getDataUri(candidatePath).catch(() => null);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (fallbackUri?.uri) {
    entry.uri = fallbackUri.uri;
    return Capacitor.convertFileSrc(fallbackUri.uri);
  }
  return null;
}

async function findOfflineCachedCover(
  directory: string,
  requestedFileName: string,
  slotPrefix: string | null,
  seriesId: number | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const legacyName =
    seriesId !== null && `${seriesId}.img` !== requestedFileName ? `${seriesId}.img` : null;
  if (!slotPrefix && legacyName === null) return null;

  const index =
    typeof Filesystem.readdir === 'function' ? await getCoverDirectoryIndex(directory) : null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (index) {
    if (slotPrefix) {
      const slotNames = index.bySlot.get(slotPrefix);
      if (slotNames && slotNames.size > 0) {
        const matches: IndexedCoverFile[] = [];
        for (const name of slotNames) {
          if (name === requestedFileName || !isSameCoverSlotFile(name, slotPrefix)) continue;
          const file = index.files.get(name);
          if (file && file.size > 0) matches.push(file);
        }
        matches.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
        for (const candidate of matches) {
          const resolved = await resolveIndexedOfflineCover(directory, candidate, signal);
          if (resolved) return resolved;
        }
      }
    }
    if (legacyName !== null) {
      const legacy = index.files.get(legacyName);
      if (legacy && legacy.size > 0) {
        const resolved = await resolveIndexedOfflineCover(directory, legacy, signal);
        if (resolved) return resolved;
      }
    }
    return null;
  }

  if (legacyName !== null) {
    const legacyPath = `${directory}/${legacyName}`;
    const legacy = await statDataPath(legacyPath).catch(() => null);
    if (legacy?.type === 'file' && legacy.size > 0) {
      const resolved = await resolveIndexedOfflineCover(
        directory,
        {
          name: legacyName,
          size: legacy.size,
          mtime:
            typeof legacy.mtime === 'number' && Number.isFinite(legacy.mtime) ? legacy.mtime : 0,
          uri: legacy.uri,
        },
        signal,
      );
      if (resolved) return resolved;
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
  if (!isVerifiedCoverHeader(path, valid.size, valid.mtime)) {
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
      await deleteCoverPathQuietly(path);
      return null;
    }
    recordVerifiedCoverHeader(path, valid.size, valid.mtime);
  }
  const slashIndex = path.lastIndexOf('/');
  if (slashIndex > 0) {
    upsertIndexedCoverFile(path.slice(0, slashIndex), {
      name: path.slice(slashIndex + 1),
      size: valid.size,
      mtime: typeof valid.mtime === 'number' && Number.isFinite(valid.mtime) ? valid.mtime : 0,
      uri: valid.uri,
    });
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
    throw new ServerUrlError('Invalid Kavita cover address.');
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
  const reusedVerifiedMiss =
    allowDownload !== false &&
    consumeVerifiedCoverMiss(signal, path, slotKey, slotRevision, fileName);

  if (!reusedVerifiedMiss) {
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

    if (allowDownload === false) {
      recordVerifiedCoverMiss(signal, path, slotKey, slotRevision, fileName);
    }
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
          throw new CoverTransferError(undefined, true, true);
        }
        try {
          return (await stagePartialFile<StatResult | string>({
            directory,
            finalPath: path,
            clearExistingPartial: true,
            transfer: async (temporaryUri, temporaryPath) => {
              for (let index = 0; index < targets.length; index += 1) {
                if (isAborted()) throw new DOMException('Aborted', 'AbortError');
                const target = targets[index]!;
                try {
                  await downloadFileWithRedirects({
                    initialUrl: target.normalizedUrl,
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
                  const { code, status, storageFull } = readTransferFailure(error);
                  if (status === 404 && index + 1 < targets.length) {
                    await deleteDataFileQuietly(temporaryPath);
                    continue;
                  }
                  if (error instanceof DOMException && error.name === 'AbortError') throw error;
                  if (storageFull) {
                    throw new CoverTransferError(undefined, false, false, false, true);
                  }
                  if (error instanceof KavitaError || error instanceof DOMException) throw error;
                  if (error instanceof EpubTransferError) {
                    throw new CoverTransferError(
                      error.status,
                      error.connectionFailed,
                      error.transportDenied,
                      error.invalidUrl,
                      error.storageFull,
                    );
                  }
                  if (code === 'OS-PLUG-FLTR-0005') {
                    throw new CoverTransferError(undefined, false, false, true);
                  }
                  if (status !== undefined || code !== undefined) {
                    throw new CoverTransferError(status, code === 'OS-PLUG-FLTR-0008');
                  }
                  throw error;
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
              return downloaded;
            },
            publish: async (temporaryPath, verifiedStat) => {
              if (isAborted()) throw new DOMException('Aborted', 'AbortError');
              const downloadedStat = typeof verifiedStat === 'object' ? verifiedStat : null;
              const recordPublishedCover = (nativeUri?: string) => {
                if (downloadedStat) {
                  recordVerifiedCoverHeader(path, downloadedStat.size, downloadedStat.mtime);
                  upsertIndexedCoverFile(directory, {
                    name: fileName,
                    size: downloadedStat.size,
                    mtime:
                      typeof downloadedStat.mtime === 'number' &&
                      Number.isFinite(downloadedStat.mtime)
                        ? downloadedStat.mtime
                        : 0,
                    ...(nativeUri !== undefined ? { uri: nativeUri } : {}),
                  });
                }
                bumpCoverPathVersion(path);
              };
              if (!slotKey || !slotPrefix) {
                await renameDataPath(temporaryPath, path);
                const { nativeUri, webViewUrl } = await resolveDataFileUrls(path);
                recordPublishedCover(nativeUri);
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
                recordPublishedCover();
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
                const { nativeUri, webViewUrl } = await resolveDataFileUrls(path);
                const indexedEntry = coverDirectoryIndexes.get(directory)?.files.get(fileName);
                if (indexedEntry) indexedEntry.uri = nativeUri;
                return webViewUrl;
              });
            },
          })) as string;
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

function resetCoverMemoryCaches(
  namespace: string | null,
  isTarget: (path: string) => boolean,
  isSlotTarget: (key: string) => boolean,
): void {
  coverCacheClearEpoch += 1;
  if (!namespace) {
    coverSlots.clear();
    coverDirectoryIndexes.clear();
    for (const pending of pendingCoverDirectoryLoads.values()) {
      pending.invalidated = true;
    }
    pendingCoverDirectoryLoads.clear();
    verifiedCoverHeaders.clear();
    coverPathVersions.clear();
    verifiedCoverMissesBySignal = new WeakMap();
    return;
  }
  for (const key of coverSlots.keys()) {
    if (isSlotTarget(key)) coverSlots.delete(key);
  }
  for (const key of coverDirectoryIndexes.keys()) {
    if (isTarget(key)) coverDirectoryIndexes.delete(key);
  }
  for (const [key, pending] of pendingCoverDirectoryLoads) {
    if (isTarget(key)) {
      pending.invalidated = true;
      pendingCoverDirectoryLoads.delete(key);
    }
  }
  for (const path of verifiedCoverHeaders.keys()) {
    if (isTarget(path)) verifiedCoverHeaders.delete(path);
  }
  for (const path of coverPathVersions.keys()) {
    if (isTarget(path)) coverPathVersions.delete(path);
  }
}

export async function getCoverCacheStorageBytes(serverId: string): Promise<number> {
  if (!Capacitor.isNativePlatform()) return 0;
  const directory = `covers/${safeCoverNamespace(serverId)}`;
  const index = await getCoverDirectoryIndex(directory);
  if (!index) return 0;
  let total = 0;
  for (const entry of index.files.values()) {
    if (Number.isFinite(entry.size) && entry.size > 0) {
      total += entry.size;
    }
  }
  return total;
}

export async function clearCoverCache(serverId?: string): Promise<void> {
  const namespace = serverId === undefined ? null : safeCoverNamespace(serverId);
  const directory = namespace ? `covers/${namespace}` : 'covers';
  const isTarget = (path: string): boolean =>
    path === directory || path.startsWith(`${directory}/`);
  const isSlotTarget = (key: string): boolean => key.startsWith(`${directory}/`);

  if (!Capacitor.isNativePlatform()) {
    resetCoverMemoryCaches(namespace, isTarget, isSlotTarget);
    return;
  }

  for (const [key, pending] of pendingCoverDirectoryLoads) {
    if (!namespace || isTarget(key)) {
      pending.invalidated = true;
    }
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

  resetCoverMemoryCaches(namespace, isTarget, isSlotTarget);
  try {
    await rmdirDataDirectory(directory);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
    if (namespace !== null) throw error;
  }
}
