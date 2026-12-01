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
import { parseCoverKey } from '../kavita/mapper';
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

export interface ResolvedCoverCacheKey {
  fileName: string;
  slotPrefix: string | null;
  seriesId: number | null;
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
  const parsed = parseCoverKey(trimmed);
  if (parsed) {
    const slotPrefix = `s${parsed.seriesId}-v${parsed.volumeId}-c${parsed.chapterId}`;
    const fileName = parsed.rev ? `${slotPrefix}--${parsed.rev}.img` : `${slotPrefix}.img`;
    return {
      fileName,
      slotPrefix,
      seriesId: parsed.seriesId > 0 ? parsed.seriesId : null,
    };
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

interface CoverSlotState {
  currentFileName: string;
  activeCount: number;
  pendingCommits: number;
  hadOverlap: boolean;
  commitChain: Promise<void>;
}

const coverSlotStates = new Map<string, CoverSlotState>();

function maybeEvictCoverSlot(directory: string, slotPrefix: string, state: CoverSlotState): void {
  const key = `${directory}/${slotPrefix}`;
  if (state.activeCount === 0 && state.pendingCommits === 0 && coverSlotStates.get(key) === state) {
    coverSlotStates.delete(key);
  }
}

function acquireCoverSlot(directory: string, slotPrefix: string, fileName: string): CoverSlotState {
  const key = `${directory}/${slotPrefix}`;
  let state = coverSlotStates.get(key);
  if (!state) {
    state = {
      currentFileName: fileName,
      activeCount: 1,
      pendingCommits: 0,
      hadOverlap: false,
      commitChain: Promise.resolve(),
    };
    coverSlotStates.set(key, state);
    return state;
  }
  state.currentFileName = fileName;
  state.activeCount += 1;
  state.hadOverlap = true;
  return state;
}

function releaseCoverSlot(directory: string, slotPrefix: string, state: CoverSlotState): void {
  state.activeCount = Math.max(0, state.activeCount - 1);
  maybeEvictCoverSlot(directory, slotPrefix, state);
}

function runSerializedSlotCommit<T>(
  directory: string,
  slotPrefix: string,
  state: CoverSlotState,
  task: () => Promise<T>,
): Promise<T> {
  state.pendingCommits += 1;
  const next = state.commitChain.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  state.commitChain = settled;
  void settled.finally(() => {
    state.pendingCommits = Math.max(0, state.pendingCommits - 1);
    maybeEvictCoverSlot(directory, slotPrefix, state);
  });
  return next;
}

function resolveAuthoritativeSlotFileName(
  slotPrefix: string,
  state: CoverSlotState,
  resolveCurrentCoverKey?: ((slotPrefix: string) => number | string | null | undefined) | undefined,
): string {
  if (resolveCurrentCoverKey) {
    try {
      const liveKey = resolveCurrentCoverKey(slotPrefix);
      if (liveKey !== null && liveKey !== undefined && String(liveKey).trim() !== '') {
        const resolved = resolveCoverCacheKey(liveKey);
        state.currentFileName = resolved.fileName;
        return resolved.fileName;
      }
    } catch {
      // Fall back to the latest slot file tracked by cacheCover.
    }
  }
  return state.currentFileName;
}

async function deleteSupersededCovers(
  directory: string,
  keepFileNames: ReadonlySet<string>,
  slotPrefix: string,
  slotState?: CoverSlotState | null,
  resolveCurrentCoverKey?: ((slotPrefix: string) => number | string | null | undefined) | undefined,
): Promise<void> {
  if (typeof Filesystem.readdir !== 'function') return;
  const listing = await readdirDataDirectory(directory).catch(() => null);
  if (!listing?.files) return;
  for (const file of listing.files) {
    const liveCurrentFileName = slotState
      ? resolveAuthoritativeSlotFileName(slotPrefix, slotState, resolveCurrentCoverKey)
      : null;
    if (
      file.type !== 'file' ||
      keepFileNames.has(file.name) ||
      file.name === liveCurrentFileName ||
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
  commit?: ((temporaryPath: string, finalPath: string) => Promise<void>) | undefined;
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
    if (options.commit) {
      await options.commit(temporaryPath, options.finalPath);
    } else {
      await renameDataPath(temporaryPath, options.finalPath);
    }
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
  onHop?: ((url: string) => void) | undefined;
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined;
}): Promise<void> {
  const redirects = createRedirectState(
    options.initialUrl,
    options.serverOrigin,
    'GET',
    options.normalizedInitialUrl,
  );
  while (true) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new EpubTransferError(undefined, true, true);
    }
    if (options.beforeTransfer && !(await options.beforeTransfer(options.signal))) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      throw new EpubTransferError(undefined, true, true);
    }
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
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
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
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
              onHop: (url) => {
                activeHopUrl = url;
              },
              beforeTransfer,
            });
            break;
          } catch (error) {
            if (error instanceof KavitaError || error instanceof EpubTransferError) throw error;
            const { code, status } = readTransferFailure(error);
            const connectionFailed = code === 'OS-PLUG-FLTR-0008';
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
  downloadUrl: string | readonly string[],
  apiKey: string,
  coverKey: number | string,
  signal?: AbortSignal,
  cacheNamespace = 'default',
  allowDownload: boolean | (() => boolean | Promise<boolean>) = true,
  serverOrigin?: string,
  beforeTransfer?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  resolveCurrentCoverKey?: ((slotPrefix: string) => number | string | null | undefined) | undefined,
): Promise<string> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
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
  const slotState = slotPrefix ? acquireCoverSlot(directory, slotPrefix, fileName) : null;
  try {
    let resolvedPath = path;
    let valid = await statDataPath(path).catch(() => null);
    if (
      slotPrefix &&
      slotState &&
      ((valid && valid.type === 'file' && valid.size > 0 && slotState.hadOverlap) ||
        slotState.pendingCommits > 0)
    ) {
      await runSerializedSlotCommit(directory, slotPrefix, slotState, async () => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const currentFileName = resolveAuthoritativeSlotFileName(
          slotPrefix,
          slotState,
          resolveCurrentCoverKey,
        );
        const rechecked = await statDataPath(path).catch(() => null);
        if (rechecked?.type === 'file' && rechecked.size > 0) {
          valid = rechecked;
          if (currentFileName === fileName) {
            await deleteSupersededCovers(
              directory,
              new Set([fileName]),
              slotPrefix,
              slotState,
              resolveCurrentCoverKey,
            );
            resolvedPath = path;
            return;
          }
          const currentPath = `${directory}/${currentFileName}`;
          const currentStat = await statDataPath(currentPath).catch(() => null);
          if (currentStat?.type === 'file' && currentStat.size > 0) {
            await deleteSupersededCovers(
              directory,
              new Set([currentFileName]),
              slotPrefix,
              slotState,
              resolveCurrentCoverKey,
            );
            valid = currentStat;
            resolvedPath = currentPath;
            return;
          }
          await deleteSupersededCovers(
            directory,
            new Set([currentFileName, fileName]),
            slotPrefix,
            slotState,
            resolveCurrentCoverKey,
          );
          resolvedPath = path;
          return;
        }
        if (currentFileName !== fileName) {
          const currentPath = `${directory}/${currentFileName}`;
          const currentStat = await statDataPath(currentPath).catch(() => null);
          if (currentStat?.type === 'file' && currentStat.size > 0) {
            await deleteSupersededCovers(
              directory,
              new Set([currentFileName]),
              slotPrefix,
              slotState,
              resolveCurrentCoverKey,
            );
            valid = currentStat;
            resolvedPath = currentPath;
            return;
          }
        }
        valid = null;
      });
    }
    if (!valid || valid.type !== 'file' || valid.size === 0) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const canDownload =
        typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!canDownload) {
        const fallback = await findOfflineCachedCover(directory, fileName, slotPrefix, seriesId);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (fallback) return fallback;
        throw new Error('Offline');
      }
      await stagePartialFile({
        directory,
        finalPath: path,
        clearExistingPartial: true,
        transfer: async (temporaryUri, temporaryPath) => {
          for (let index = 0; index < targets.length; index += 1) {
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
                signal,
                beforeTransfer,
              });
              break;
            } catch (error) {
              if (error instanceof KavitaError || error instanceof EpubTransferError) throw error;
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
        },
        commit:
          slotPrefix && slotState
            ? (temporaryPath, finalPath) =>
                runSerializedSlotCommit(directory, slotPrefix, slotState, async () => {
                  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                  const currentFileName = resolveAuthoritativeSlotFileName(
                    slotPrefix,
                    slotState,
                    resolveCurrentCoverKey,
                  );
                  if (currentFileName !== fileName) {
                    const currentPath = `${directory}/${currentFileName}`;
                    const currentStat = await statDataPath(currentPath).catch(() => null);
                    if (currentStat?.type === 'file' && currentStat.size > 0) {
                      await deleteDataFileQuietly(temporaryPath);
                      await deleteSupersededCovers(
                        directory,
                        new Set([currentFileName]),
                        slotPrefix,
                        slotState,
                        resolveCurrentCoverKey,
                      );
                      resolvedPath = currentPath;
                      return;
                    }
                    await renameDataPath(temporaryPath, finalPath);
                    await deleteSupersededCovers(
                      directory,
                      new Set([currentFileName, fileName]),
                      slotPrefix,
                      slotState,
                      resolveCurrentCoverKey,
                    );
                    resolvedPath = finalPath;
                    return;
                  }
                  await renameDataPath(temporaryPath, finalPath);
                  const verifiedCurrent = resolveAuthoritativeSlotFileName(
                    slotPrefix,
                    slotState,
                    resolveCurrentCoverKey,
                  );
                  if (verifiedCurrent === fileName) {
                    await deleteSupersededCovers(
                      directory,
                      new Set([fileName]),
                      slotPrefix,
                      slotState,
                      resolveCurrentCoverKey,
                    );
                  } else {
                    await deleteSupersededCovers(
                      directory,
                      new Set([verifiedCurrent, fileName]),
                      slotPrefix,
                      slotState,
                      resolveCurrentCoverKey,
                    );
                  }
                  resolvedPath = finalPath;
                })
            : undefined,
      });
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (valid?.type === 'file' && valid.size > 0 && valid.uri && resolvedPath === path) {
      return Capacitor.convertFileSrc(valid.uri);
    }
    const { webViewUrl } = await resolveDataFileUrls(resolvedPath);
    return webViewUrl;
  } finally {
    if (slotPrefix && slotState) {
      releaseCoverSlot(directory, slotPrefix, slotState);
    }
  }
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
  coverSlotStates.clear();
  if (!Capacitor.isNativePlatform()) return;
  await rmdirDataDirectory('covers').catch(() => {});
}
