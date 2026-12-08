import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';

export const UNCONFIRMED_SYNC_STORAGE_KEY = 'turnleaf_unconfirmed_sync_v1';
export const UNCONFIRMED_SYNC_DIRECTORY = 'sync';
export const UNCONFIRMED_SYNC_FILE_PATH = `${UNCONFIRMED_SYNC_DIRECTORY}/unconfirmed-uploads.json`;
export const UNCONFIRMED_SYNC_TMP_FILE_PATH = `${UNCONFIRMED_SYNC_FILE_PATH}.tmp`;

export interface UnconfirmedUploadIntent {
  status: 'intent';
  revision: number;
  updatedAt: string;
  payload: string;
  intentRecordedAt?: string;
}

export interface UnconfirmedUploadReceipt {
  status?: 'accepted';
  revision: number;
  updatedAt: string;
  payload: string;
  serverUpdatedAt: string;
}

export type UnconfirmedUpload = UnconfirmedUploadIntent | UnconfirmedUploadReceipt;

export interface SyncStorageEpoch {
  storageGeneration: number;
  serverGeneration: number;
}

interface PendingNativeJournalMutation {
  mutator: (draft: Map<string, UnconfirmedUpload>) => boolean;
  resetWithoutRead?: boolean | undefined;
  serverId?: string | undefined;
  expectedEpoch?: SyncStorageEpoch | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const BASE64_CHUNK_SIZE = 0x8000;
const anonymousFallbackUploads = new Map<string, UnconfirmedUpload>();
let nativeJournal: Map<string, UnconfirmedUpload> | null = null;
let nativeJournalQueue: Promise<void> = Promise.resolve();
let nativeSyncDirectoryReady = false;
let pendingNativeMutations: PendingNativeJournalMutation[] = [];
let nativeJournalDrainScheduled = false;
let storageGeneration = 0;
const serverGenerations = new Map<string, number>();

export function getSyncStorageEpoch(serverId: string): SyncStorageEpoch {
  return {
    storageGeneration,
    serverGeneration: serverGenerations.get(serverId) ?? 0,
  };
}

export function isSyncStorageEpochCurrent(serverId: string, epoch: SyncStorageEpoch): boolean {
  return (
    storageGeneration === epoch.storageGeneration &&
    (serverGenerations.get(serverId) ?? 0) === epoch.serverGeneration
  );
}

export function advanceSyncStorageEpoch(serverId?: string): void {
  if (serverId === undefined) {
    storageGeneration += 1;
    serverGenerations.clear();
    return;
  }
  serverGenerations.set(serverId, (serverGenerations.get(serverId) ?? 0) + 1);
}

function unconfirmedKeyFor(serverId: string, bookId: string): string {
  return `${serverId}\0${bookId}`;
}

export function isAcceptedUnconfirmedUpload(
  upload: UnconfirmedUpload,
): upload is UnconfirmedUploadReceipt {
  return upload.status !== 'intent';
}

function isUnconfirmedUpload(value: unknown): value is UnconfirmedUpload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.revision !== 'number' ||
    !Number.isFinite(candidate.revision) ||
    typeof candidate.updatedAt !== 'string' ||
    typeof candidate.payload !== 'string'
  ) {
    return false;
  }
  if (candidate.status === 'intent') {
    return (
      candidate.intentRecordedAt === undefined || typeof candidate.intentRecordedAt === 'string'
    );
  }
  if (candidate.status === undefined || candidate.status === 'accepted') {
    return typeof candidate.serverUpdatedAt === 'string';
  }
  return false;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function decodeJournalRaw(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return trimmed;
  try {
    const binary = atob(trimmed);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function parseUnconfirmedRecord(raw: string | null): Map<string, UnconfirmedUpload> {
  const entries = new Map<string, UnconfirmedUpload>();
  if (!raw) return entries;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return entries;
    for (const [key, value] of Object.entries(parsed)) {
      if (isUnconfirmedUpload(value)) entries.set(key, value);
    }
  } catch {
    // Ignore malformed browser storage entries and fall back to queue state.
  }
  return entries;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isMissingFileError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'OS-PLUG-FILE-0008' || code === 'ENOENT') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /does not exist|not found|ENOENT/i.test(message);
}

function isDirectoryExistsError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'OS-PLUG-FILE-0010' || code === 'EEXIST') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /already exists|EEXIST/i.test(message);
}

function isNodeTestWithoutFilesystemMock(error: unknown): boolean {
  if (
    typeof window === 'undefined' &&
    error instanceof ReferenceError &&
    /window is not defined/i.test(error.message)
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /This browser doesn't support IndexedDB/i.test(message);
}

function hasNativeJournalFilesystem(): boolean {
  return (
    typeof Filesystem?.readFile === 'function' &&
    typeof Filesystem?.writeFile === 'function' &&
    typeof Filesystem?.deleteFile === 'function'
  );
}

function enqueueNativeJournal<T>(task: () => Promise<T>): Promise<T> {
  const next = nativeJournalQueue.then(task);
  nativeJournalQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function loadNativeJournalLocked(): Promise<Map<string, UnconfirmedUpload>> {
  if (nativeJournal) return nativeJournal;
  if (!hasNativeJournalFilesystem()) {
    nativeJournal = new Map<string, UnconfirmedUpload>();
    return nativeJournal;
  }
  let raw: string | null = null;
  try {
    const file = await Filesystem.readFile({
      path: UNCONFIRMED_SYNC_FILE_PATH,
      directory: Directory.Data,
    });
    raw = typeof file.data === 'string' ? file.data : null;
  } catch (error) {
    if (!isMissingFileError(error) && !isNodeTestWithoutFilesystemMock(error)) throw error;
  }
  nativeJournal = parseUnconfirmedRecord(decodeJournalRaw(raw));
  return nativeJournal;
}

async function ensureNativeJournal(): Promise<Map<string, UnconfirmedUpload>> {
  if (nativeJournal) return nativeJournal;
  return enqueueNativeJournal(loadNativeJournalLocked);
}

async function ensureNativeSyncDirectory(): Promise<void> {
  if (nativeSyncDirectoryReady) return;
  try {
    await Filesystem.mkdir({
      path: UNCONFIRMED_SYNC_DIRECTORY,
      directory: Directory.Data,
      recursive: true,
    });
  } catch (error) {
    if (!isDirectoryExistsError(error)) throw error;
  }
  nativeSyncDirectoryReady = true;
}

async function writeNativeSnapshotPayload(encoded: string): Promise<void> {
  if (typeof Filesystem.rename === 'function') {
    try {
      await Filesystem.writeFile({
        path: UNCONFIRMED_SYNC_TMP_FILE_PATH,
        directory: Directory.Data,
        data: encoded,
      });
      await Filesystem.rename({
        from: UNCONFIRMED_SYNC_TMP_FILE_PATH,
        to: UNCONFIRMED_SYNC_FILE_PATH,
        directory: Directory.Data,
      });
      return;
    } catch (error) {
      await Filesystem.deleteFile({
        path: UNCONFIRMED_SYNC_TMP_FILE_PATH,
        directory: Directory.Data,
      }).catch(() => {});
      throw error;
    }
  }
  await Filesystem.writeFile({
    path: UNCONFIRMED_SYNC_FILE_PATH,
    directory: Directory.Data,
    data: encoded,
  });
}

async function writeNativeSnapshotAtomically(
  snapshot: Record<string, UnconfirmedUpload>,
): Promise<void> {
  const usedCachedDirectory = nativeSyncDirectoryReady;
  await ensureNativeSyncDirectory();
  const encoded = encodeBase64Utf8(JSON.stringify(snapshot));
  try {
    await writeNativeSnapshotPayload(encoded);
  } catch (error) {
    if (isMissingFileError(error)) {
      nativeSyncDirectoryReady = false;
      if (usedCachedDirectory) {
        await ensureNativeSyncDirectory();
        await writeNativeSnapshotPayload(encoded);
        return;
      }
    }
    throw error;
  }
}

function isMutationEpochCurrent(entry: PendingNativeJournalMutation): boolean {
  return (
    entry.expectedEpoch === undefined ||
    entry.serverId === undefined ||
    isSyncStorageEpochCurrent(entry.serverId, entry.expectedEpoch)
  );
}

async function drainPendingNativeMutations(): Promise<void> {
  await Promise.resolve();
  const batch = pendingNativeMutations;
  pendingNativeMutations = [];
  nativeJournalDrainScheduled = false;
  if (batch.length === 0) return;

  const activeEntries: PendingNativeJournalMutation[] = [];
  for (const entry of batch) {
    if (isMutationEpochCurrent(entry)) {
      activeEntries.push(entry);
    } else {
      entry.resolve();
    }
  }
  if (activeEntries.length === 0) return;

  const skipDiskRead = activeEntries.some((entry) => entry.resetWithoutRead);
  let current: Map<string, UnconfirmedUpload>;
  try {
    current = skipDiskRead
      ? (nativeJournal ?? new Map<string, UnconfirmedUpload>())
      : await loadNativeJournalLocked();
  } catch (error) {
    for (const entry of activeEntries) {
      if (isMutationEpochCurrent(entry)) {
        entry.reject(error);
      } else {
        entry.resolve();
      }
    }
    return;
  }

  const currentEntries: PendingNativeJournalMutation[] = [];
  for (const entry of activeEntries) {
    if (isMutationEpochCurrent(entry)) {
      currentEntries.push(entry);
    } else {
      entry.resolve();
    }
  }
  if (currentEntries.length === 0) return;

  try {
    const draft = new Map(current);
    let changed = false;
    let forceFlush = false;
    for (const entry of currentEntries) {
      if (entry.mutator(draft)) {
        changed = true;
      }
      if (entry.resetWithoutRead) {
        forceFlush = true;
      }
    }
    if (!changed && !forceFlush) {
      for (const entry of currentEntries) entry.resolve();
      return;
    }
    if (!hasNativeJournalFilesystem()) {
      nativeJournal = draft;
      for (const entry of currentEntries) entry.resolve();
      return;
    }

    if (draft.size === 0) {
      await Filesystem.deleteFile({
        path: UNCONFIRMED_SYNC_TMP_FILE_PATH,
        directory: Directory.Data,
      }).catch(() => {});
      try {
        await Filesystem.deleteFile({
          path: UNCONFIRMED_SYNC_FILE_PATH,
          directory: Directory.Data,
        });
      } catch (error) {
        if (!isMissingFileError(error) && !isNodeTestWithoutFilesystemMock(error)) {
          throw error;
        }
      }
      if (forceFlush) {
        nativeSyncDirectoryReady = false;
      }
      nativeJournal = draft;
      for (const entry of currentEntries) entry.resolve();
      return;
    }

    try {
      await writeNativeSnapshotAtomically(Object.fromEntries(draft));
    } catch (error) {
      if (!isNodeTestWithoutFilesystemMock(error)) throw error;
    }
    nativeJournal = draft;
    for (const entry of currentEntries) entry.resolve();
  } catch (error) {
    for (const entry of currentEntries) entry.reject(error);
  }
}

function mutateNativeJournal(
  mutator: (draft: Map<string, UnconfirmedUpload>) => boolean,
  options?: {
    resetWithoutRead?: boolean;
    serverId?: string;
    expectedEpoch?: SyncStorageEpoch;
  },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    pendingNativeMutations.push({
      mutator,
      resetWithoutRead: options?.resetWithoutRead,
      serverId: options?.serverId,
      expectedEpoch: options?.expectedEpoch,
      resolve,
      reject,
    });
    if (!nativeJournalDrainScheduled) {
      nativeJournalDrainScheduled = true;
      void enqueueNativeJournal(drainPendingNativeMutations);
    }
  });
}

export function getUnconfirmedUpload(
  serverId: string,
  bookId: string,
): UnconfirmedUpload | undefined | Promise<UnconfirmedUpload | undefined> {
  const key = unconfirmedKeyFor(serverId, bookId);
  if (!Capacitor.isNativePlatform()) {
    if (typeof window === 'undefined') return anonymousFallbackUploads.get(key);
    return parseUnconfirmedRecord(window.localStorage.getItem(UNCONFIRMED_SYNC_STORAGE_KEY)).get(
      key,
    );
  }
  if (nativeJournal) {
    return nativeJournal.get(key);
  }
  return ensureNativeJournal().then((journal) => journal.get(key));
}

export async function recordUnconfirmedUpload(
  serverId: string,
  bookId: string,
  upload: UnconfirmedUpload,
  expectedEpoch?: SyncStorageEpoch,
): Promise<void> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(serverId, expectedEpoch)) {
    return;
  }
  const key = unconfirmedKeyFor(serverId, bookId);
  if (!Capacitor.isNativePlatform()) {
    if (typeof window === 'undefined') {
      anonymousFallbackUploads.set(key, upload);
      return;
    }
    const entries = parseUnconfirmedRecord(
      window.localStorage.getItem(UNCONFIRMED_SYNC_STORAGE_KEY),
    );
    entries.set(key, upload);
    window.localStorage.setItem(
      UNCONFIRMED_SYNC_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
    return;
  }
  await mutateNativeJournal(
    (draft) => {
      draft.set(key, upload);
      return true;
    },
    expectedEpoch ? { serverId, expectedEpoch } : undefined,
  );
}

export async function deleteUnconfirmedUpload(
  serverId: string,
  bookId: string,
  expectedEpoch?: SyncStorageEpoch,
): Promise<void> {
  if (expectedEpoch && !isSyncStorageEpochCurrent(serverId, expectedEpoch)) {
    return;
  }
  const key = unconfirmedKeyFor(serverId, bookId);
  if (!Capacitor.isNativePlatform()) {
    anonymousFallbackUploads.delete(key);
    if (typeof window === 'undefined') return;
    try {
      const entries = parseUnconfirmedRecord(
        window.localStorage.getItem(UNCONFIRMED_SYNC_STORAGE_KEY),
      );
      if (!entries.delete(key)) return;
      if (entries.size === 0) {
        window.localStorage.removeItem(UNCONFIRMED_SYNC_STORAGE_KEY);
      } else {
        window.localStorage.setItem(
          UNCONFIRMED_SYNC_STORAGE_KEY,
          JSON.stringify(Object.fromEntries(entries)),
        );
      }
    } catch {
      // Ignore storage removal errors; revision matching still prevents stale reuse.
    }
    return;
  }
  await mutateNativeJournal(
    (draft) => draft.delete(key),
    expectedEpoch ? { serverId, expectedEpoch } : undefined,
  );
}

export interface RekeyUnconfirmedUploadsOptions {
  deleteBookIds?: Iterable<string> | undefined;
  expectedEpoch?: SyncStorageEpoch | undefined;
}

export async function rekeyUnconfirmedUploads(
  serverId: string,
  rekeys: ReadonlyMap<string, string>,
  options?: RekeyUnconfirmedUploadsOptions,
): Promise<void> {
  const expectedEpoch = options?.expectedEpoch;
  if (expectedEpoch && !isSyncStorageEpochCurrent(serverId, expectedEpoch)) {
    return;
  }
  const effectiveRekeys: Array<readonly [string, string]> = [];
  for (const [oldBookId, newBookId] of rekeys) {
    if (oldBookId !== newBookId) {
      effectiveRekeys.push([oldBookId, newBookId]);
    }
  }
  const deleteIds = new Set<string>(options?.deleteBookIds ?? []);
  if (effectiveRekeys.length === 0 && deleteIds.size === 0) {
    return;
  }

  const applyMutation = (entries: Map<string, UnconfirmedUpload>): boolean => {
    const staged: Array<readonly [string, UnconfirmedUpload]> = [];
    for (const [oldBookId, newBookId] of effectiveRekeys) {
      const existing = entries.get(unconfirmedKeyFor(serverId, oldBookId));
      if (existing !== undefined) {
        staged.push([unconfirmedKeyFor(serverId, newBookId), existing]);
      }
    }
    let changed = false;
    for (const id of deleteIds) {
      if (entries.delete(unconfirmedKeyFor(serverId, id))) changed = true;
    }
    for (const [oldBookId, newBookId] of effectiveRekeys) {
      if (entries.delete(unconfirmedKeyFor(serverId, oldBookId))) changed = true;
      if (entries.delete(unconfirmedKeyFor(serverId, newBookId))) changed = true;
    }
    for (const [newKey, upload] of staged) {
      entries.set(newKey, upload);
      changed = true;
    }
    return changed;
  };

  if (!Capacitor.isNativePlatform()) {
    applyMutation(anonymousFallbackUploads);
    if (typeof window === 'undefined') return;
    try {
      const entries = parseUnconfirmedRecord(
        window.localStorage.getItem(UNCONFIRMED_SYNC_STORAGE_KEY),
      );
      if (!applyMutation(entries)) return;
      if (entries.size === 0) {
        window.localStorage.removeItem(UNCONFIRMED_SYNC_STORAGE_KEY);
      } else {
        window.localStorage.setItem(
          UNCONFIRMED_SYNC_STORAGE_KEY,
          JSON.stringify(Object.fromEntries(entries)),
        );
      }
    } catch {
      // Ignore storage errors; revision and chapter matching still prevent stale reuse.
    }
    return;
  }
  await mutateNativeJournal(applyMutation, expectedEpoch ? { serverId, expectedEpoch } : undefined);
}

/**
 * Remove persisted and in-memory unconfirmed-upload journal entries for a
 * deleted server or a full local storage reset.
 */
export async function clearUnconfirmedUploads(serverId?: string): Promise<void> {
  advanceSyncStorageEpoch(serverId);
  nativeSyncDirectoryReady = false;
  const prefix = serverId === undefined ? null : `${serverId}\0`;
  if (!Capacitor.isNativePlatform()) {
    if (prefix === null) {
      anonymousFallbackUploads.clear();
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.removeItem(UNCONFIRMED_SYNC_STORAGE_KEY);
        } catch {
          // Best effort only.
        }
      }
      return;
    }
    for (const key of anonymousFallbackUploads.keys()) {
      if (key.startsWith(prefix)) anonymousFallbackUploads.delete(key);
    }
    if (typeof window === 'undefined') return;
    try {
      const entries = parseUnconfirmedRecord(
        window.localStorage.getItem(UNCONFIRMED_SYNC_STORAGE_KEY),
      );
      let changed = false;
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
          changed = true;
        }
      }
      if (!changed) return;
      if (entries.size === 0) {
        window.localStorage.removeItem(UNCONFIRMED_SYNC_STORAGE_KEY);
      } else {
        window.localStorage.setItem(
          UNCONFIRMED_SYNC_STORAGE_KEY,
          JSON.stringify(Object.fromEntries(entries)),
        );
      }
    } catch {
      // Best effort only.
    }
    return;
  }

  if (prefix === null) {
    await mutateNativeJournal(
      (draft) => {
        const hadEntries = draft.size > 0;
        draft.clear();
        return hadEntries;
      },
      { resetWithoutRead: true },
    );
    return;
  }
  await mutateNativeJournal((draft) => {
    let changed = false;
    for (const key of draft.keys()) {
      if (key.startsWith(prefix)) {
        draft.delete(key);
        changed = true;
      }
    }
    return changed;
  });
}
