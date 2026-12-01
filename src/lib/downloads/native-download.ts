import { Capacitor } from '@capacitor/core';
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
} from '../kavita/redirects';
import {
  PRIVATE_TRANSFER_CONNECTION_FAILED,
  PrivateTransfer,
  type PrivateDownloadResult,
} from '../native/private-transfer';
import { EpubValidationError, validateEpubArchive } from './epub-validation';

const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
export const EPUB_DOWNLOAD_ENDPOINT = '/api/Download/chapter';
const RETRYABLE_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);
let interruptedDownloadCleanup: Promise<void> | undefined;
let nextTransferSequence = 0;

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
  if (
    !bookId ||
    bookId.startsWith('.') ||
    bookId.endsWith('.') ||
    !/^[A-Za-z0-9._-]+$/.test(bookId)
  ) {
    throw new Error('Invalid EPUB file name.');
  }
}

function assertSafeBookPath(path: string): void {
  const segments = path.split('/');
  const leaf = segments[segments.length - 1];
  if (
    !path.startsWith(`${BOOK_DIRECTORY}/`) ||
    segments.some((segment) => !segment || segment === '.' || segment === '..') ||
    path.includes('\\') ||
    leaf?.toLowerCase().endsWith('.epub') !== true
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
  transfer: (temporaryPath: string) => Promise<void>;
  verify: (stat: StatResult, temporaryPath: string) => Promise<T> | T;
}): Promise<T> {
  const temporaryPath = `${options.finalPath}${PARTIAL_SUFFIX}`;
  await ensureDataDirectory(options.directory);
  if (options.clearExistingPartial) {
    await deleteDataFileQuietly(temporaryPath);
  }
  try {
    await options.transfer(temporaryPath);
    const stat = await statDataPath(temporaryPath);
    const verified = await options.verify(stat, temporaryPath);
    await renameDataPath(temporaryPath, options.finalPath);
    return verified;
  } catch (error) {
    await deleteDataFileQuietly(temporaryPath);
    throw error;
  }
}

async function downloadWithSafeRedirects(options: {
  initialUrl: string;
  normalizedInitialUrl: string;
  serverOrigin: string;
  relativePath: string;
  apiKey: string;
  connectTimeout?: number;
  readTimeout?: number;
  progress?: boolean;
  transferId?: string;
  signal?: AbortSignal | undefined;
  onHopTransferId?: ((hopTransferId: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
}): Promise<PrivateDownloadResult> {
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  const baseTransferId = options.transferId ?? `transfer-${++nextTransferSequence}`;
  let activeHopTransferId = baseTransferId;
  const handleAbort = () => {
    void PrivateTransfer.abortTransfer?.({ transferId: activeHopTransferId })?.catch(() => {});
  };
  options.signal?.addEventListener('abort', handleAbort, { once: true });

  try {
    while (true) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new KavitaError(
          'Kavita could not be reached while offline.',
          'network',
          undefined,
          true,
        );
      }
      if (options.beforeTransfer) {
        if (!(await options.beforeTransfer(options.signal))) {
          if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          throw new EpubTransferError(undefined, true, true);
        }
      } else {
        const networkStatus = await Network.getStatus().catch(() => null);
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (
          networkStatus == null ||
          networkStatus.connectionType === 'none' ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
      }
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new KavitaError(
          'Kavita could not be reached while offline.',
          'network',
          undefined,
          true,
        );
      }
      activeHopTransferId = `${baseTransferId}-hop-${redirects.redirectCount}`;
      options.onHopTransferId?.(activeHopTransferId);
      const response = await PrivateTransfer.downloadFile({
        url: redirects.currentUrl,
        relativePath: options.relativePath,
        headers: { 'x-api-key': options.apiKey },
        transferId: activeHopTransferId,
        ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
        ...(options.readTimeout !== undefined ? { readTimeout: options.readTimeout } : {}),
        ...(options.progress ? { progress: true } : {}),
      });
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const nextUrl = advanceRedirect(redirects, response.status, response.location ?? null);
      if (!nextUrl) return response;
    }
  } finally {
    options.signal?.removeEventListener('abort', handleAbort);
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

export async function downloadEpub(
  downloadUrl: string,
  apiKey: string,
  bookId: string,
  onProgress?: (percent: number) => void,
  serverOrigin?: string,
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
): Promise<DownloadedBookFile> {
  if (!Capacitor.isNativePlatform()) throw new Error('Downloads require the native application.');
  const target = assertSafeTransferTarget(
    downloadUrl,
    serverOrigin,
    'Invalid Kavita download address.',
  );
  assertSafeBookId(bookId);

  await cleanupInterruptedEpubDownloads();
  const finalPath = `${BOOK_DIRECTORY}/${bookId}.epub`;

  return stagePartialFile({
    directory: BOOK_DIRECTORY,
    finalPath,
    transfer: async (temporaryPath) => {
      const transferId = `epub-${++nextTransferSequence}`;
      let activeHopTransferId = `${transferId}-hop-0`;
      const listener = onProgress
        ? await PrivateTransfer.addListener('progress', (event) => {
            if (
              event.transferId === activeHopTransferId &&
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
            const response = await downloadWithSafeRedirects({
              initialUrl: target.url,
              normalizedInitialUrl: target.normalizedUrl,
              serverOrigin: target.serverOrigin,
              relativePath: temporaryPath,
              apiKey,
              transferId,
              onHopTransferId: (hopTransferId) => {
                activeHopTransferId = hopTransferId;
              },
              beforeTransfer,
              ...(listener ? { progress: true } : {}),
            });
            const status =
              Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
                ? response.status
                : undefined;
            if (status !== undefined && status >= 200 && status < 300) {
              break;
            }
            throw new EpubTransferError(status, false);
          } catch (error) {
            if (
              error instanceof KavitaError ||
              (error instanceof EpubTransferError && error.transportDenied)
            ) {
              throw error;
            }
            const status = error instanceof EpubTransferError ? error.status : undefined;
            const code = (error as { code?: unknown } | null)?.code;
            const connectionFailed =
              error instanceof EpubTransferError
                ? error.connectionFailed
                : code === PRIVATE_TRANSFER_CONNECTION_FAILED;
            const retryable =
              status === undefined ? connectionFailed : RETRYABLE_HTTP_STATUSES.has(status);
            if (attempt > 0 || !retryable) throw new EpubTransferError(status, connectionFailed);

            await deleteDataFileQuietly(temporaryPath);
            recordDiagnostic({
              category: 'download',
              endpoint: EPUB_DOWNLOAD_ENDPOINT,
              status,
              detail: 'download-retry',
            });
            await new Promise((resolve) => setTimeout(resolve, 750));
          }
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
): Promise<string> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!Number.isInteger(seriesId) || seriesId <= 0) {
    throw new Error('Invalid Kavita series identifier.');
  }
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
      transfer: async (temporaryPath) => {
        const response = await downloadWithSafeRedirects({
          initialUrl: target.url,
          normalizedInitialUrl: target.normalizedUrl,
          serverOrigin: target.serverOrigin,
          relativePath: temporaryPath,
          apiKey,
          connectTimeout: 5_000,
          readTimeout: 5_000,
          signal,
          beforeTransfer,
        });
        if (response.status < 200 || response.status >= 300) {
          throw new EpubTransferError(response.status, false);
        }
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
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
