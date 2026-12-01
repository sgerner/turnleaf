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
  getTransportDisconnectEpoch,
  hasActiveTransport,
  recordTransportDisconnect,
} from '../kavita/reachability';
import {
  advanceRedirect,
  assertSafeTransferTarget,
  createRedirectState,
  KavitaError,
  nativeHeader,
} from '../kavita/redirects';
import {
  canSendCredential,
  markCredentialRejected,
  resolveCredentialEpoch,
} from '../native/credentials';
import { EpubValidationError, validateEpubArchive } from './epub-validation';

const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
export const EPUB_DOWNLOAD_ENDPOINT = '/api/Download/chapter';
const RETRYABLE_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);
let interruptedDownloadCleanup: Promise<void> | undefined;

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

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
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
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
  canDispatch?: (() => boolean) | undefined;
  assertCredential?: (() => void) | undefined;
  onHttpError?: ((status: number) => void) | undefined;
}): Promise<void> {
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    options.assertCredential?.();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      recordTransportDisconnect();
      throw new EpubTransferError(undefined, true, true);
    }
    const epochBeforeGate = getTransportDisconnectEpoch();
    if (options.beforeTransfer && !(await options.beforeTransfer(options.signal))) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      options.assertCredential?.();
      throw new EpubTransferError(undefined, true, true);
    }
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    options.assertCredential?.();
    if (getTransportDisconnectEpoch() !== epochBeforeGate) {
      throw new EpubTransferError(undefined, true, true);
    }
    const epochAtDispatchProbe = getTransportDisconnectEpoch();
    const networkStatus = await Network.getStatus().catch(() => null);
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    options.assertCredential?.();
    const browserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    const transportActive = hasActiveTransport(networkStatus, {
      native: true,
      browserOnline,
    });
    if (
      !transportActive ||
      getTransportDisconnectEpoch() !== epochBeforeGate ||
      getTransportDisconnectEpoch() !== epochAtDispatchProbe
    ) {
      if (!transportActive) {
        recordTransportDisconnect();
      }
      throw new EpubTransferError(undefined, true, true);
    }
    if (options.canDispatch && !options.canDispatch()) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      options.assertCredential?.();
      throw new EpubTransferError(undefined, true, true);
    }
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
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return;
    } catch (error) {
      const { code, status, headers } = readTransferFailure(error);
      if (status !== undefined) options.onHttpError?.(status);
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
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
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  credentialEpoch?: number,
  signal?: AbortSignal,
  canDispatch?: (() => boolean) | undefined,
): Promise<DownloadedBookFile> {
  if (!Capacitor.isNativePlatform()) throw new Error('Downloads require the native application.');
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita download address.',
  );
  assertSafeBookId(bookId);
  const epoch = resolveCredentialEpoch(apiKey, credentialEpoch);
  const assertCredential = () => {
    if (!canSendCredential(apiKey, epoch)) {
      throw new EpubTransferError(401, false);
    }
  };
  assertCredential();

  await cleanupInterruptedEpubDownloads();
  const finalPath = `${BOOK_DIRECTORY}/${bookId}.epub`;

  return stagePartialFile({
    directory: BOOK_DIRECTORY,
    finalPath,
    transfer: async (temporaryUri, temporaryPath) => {
      let activeHopUrl = target.url;
      const listener = onProgress
        ? await FileTransfer.addListener('progress', (event) => {
            if (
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
          }).catch(() => null)
        : null;

      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            await downloadFileWithRedirects({
              initialUrl: target.url,
              normalizedInitialUrl: target.normalizedUrl,
              serverOrigin: target.serverOrigin,
              path: temporaryUri,
              apiKey,
              progress: Boolean(listener),
              signal,
              beforeTransfer,
              canDispatch,
              assertCredential,
              onHop: (url) => {
                activeHopUrl = url;
              },
              onHttpError: (httpStatus) => {
                if (httpStatus === 401) {
                  markCredentialRejected(epoch, 401);
                }
              },
            });
            break;
          } catch (error) {
            if (
              error instanceof KavitaError ||
              error instanceof EpubTransferError ||
              (error instanceof DOMException && error.name === 'AbortError')
            ) {
              throw error;
            }
            const { code, status } = readTransferFailure(error);
            const connectionFailed = code === 'OS-PLUG-FLTR-0008';
            const retryable =
              status === undefined ? connectionFailed : RETRYABLE_HTTP_STATUSES.has(status);
            if (attempt > 0 || !retryable || signal?.aborted || !canSendCredential(apiKey, epoch)) {
              throw new EpubTransferError(status, connectionFailed);
            }
            const epochBeforeRetryProbe = getTransportDisconnectEpoch();
            if (beforeTransfer && !(await beforeTransfer(signal))) {
              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              assertCredential();
              throw new EpubTransferError(status, true, true);
            }
            if (getTransportDisconnectEpoch() !== epochBeforeRetryProbe) {
              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              assertCredential();
              throw new EpubTransferError(status, true, true);
            }

            await deleteDataFileQuietly(temporaryPath);
            recordDiagnostic({
              category: 'download',
              endpoint: EPUB_DOWNLOAD_ENDPOINT,
              status,
              detail: 'download-retry',
            });
            await abortableDelay(750, signal);
          }
        }
        if (signal?.aborted || !canSendCredential(apiKey, epoch)) {
          throw new DOMException('Aborted', 'AbortError');
        }
      } finally {
        await listener?.remove().catch(() => {});
      }
    },
    verify: async (stat, temporaryPath) => {
      if (stat.type !== 'file')
        throw new EpubValidationError('Kavita did not return an EPUB file.');
      const readRange = (offset: number, length: number) =>
        readNativeRange(temporaryPath, offset, length);
      const repaired = await validateEpubArchive(stat.size, readRange, true);
      if (repaired) {
        let binary = '';
        for (let offset = 0; offset < repaired.length; offset += 8192) {
          binary += String.fromCharCode(...repaired.subarray(offset, offset + 8192));
        }
        await writeDataFile(temporaryPath, btoa(binary));
        const written = await statDataPath(temporaryPath);
        if (written.type !== 'file' || written.size !== repaired.length) {
          throw new Error('The repaired EPUB could not be saved.');
        }
        await validateEpubArchive(written.size, readRange);
      }
      if (signal?.aborted || !canSendCredential(apiKey, epoch)) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { nativeUri, webViewUrl } = await resolveDataFileUrls(finalPath);
      return {
        relativePath: finalPath,
        nativeUri,
        webViewUrl,
        size: repaired?.length ?? stat.size,
        transferredSize: stat.size,
      };
    },
  });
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

export async function cacheCover(
  downloadUrl: string,
  apiKey: string,
  seriesId: number,
  signal?: AbortSignal,
  cacheNamespace = 'default',
  allowDownload: boolean | (() => boolean | Promise<boolean>) = true,
  serverOrigin?: string,
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  credentialEpoch?: number,
  canDispatch?: (() => boolean) | undefined,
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
    const epoch = resolveCredentialEpoch(apiKey, credentialEpoch);
    if (!canSendCredential(apiKey, epoch)) throw new Error('Offline');
    const canDownload = typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const assertCredential = () => {
      if (!canDownload || !canSendCredential(apiKey, epoch)) {
        throw new Error('Offline');
      }
    };
    assertCredential();
    await stagePartialFile({
      directory,
      finalPath: path,
      clearExistingPartial: true,
      transfer: async (temporaryUri) => {
        let recordedAuthRejection = false;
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
          canDispatch,
          assertCredential,
          onHttpError: (httpStatus) => {
            if (!recordedAuthRejection && (httpStatus === 401 || httpStatus === 403)) {
              recordedAuthRejection = true;
              markCredentialRejected(epoch, httpStatus);
              recordDiagnostic({
                category: 'response',
                endpoint: '/api/Image/series-cover',
                status: httpStatus,
                detail: 'authentication',
              });
            }
          },
        });
        if (signal?.aborted || !canSendCredential(apiKey, epoch)) {
          throw new DOMException('Aborted', 'AbortError');
        }
      },
      verify: (downloaded) => {
        if (downloaded.type !== 'file' || downloaded.size === 0)
          throw new Error('Kavita returned an empty cover.');
        if (signal?.aborted || !canSendCredential(apiKey, epoch)) {
          throw new DOMException('Aborted', 'AbortError');
        }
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
  try {
    await rmdirDataDirectory(BOOK_DIRECTORY);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008') return;
    throw error;
  }
}

export async function clearCoverCache(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await rmdirDataDirectory('covers').catch(() => {});
}
