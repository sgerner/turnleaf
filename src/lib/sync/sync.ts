import { Capacitor } from '@capacitor/core';
import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import { EMPTY_DATE, normalizeKavitaUtcTimestamp } from '../kavita/validation';
import { isNativeNetworkConnected } from '../native/network';
import {
  clearUnconfirmedUploads,
  deleteUnconfirmedUpload,
  getSyncStorageEpoch,
  getUnconfirmedUpload,
  isAcceptedUnconfirmedUpload,
  isSyncStorageEpochCurrent,
  recordUnconfirmedUpload,
  type SyncStorageEpoch,
  type UnconfirmedUpload,
  UNCONFIRMED_SYNC_DIRECTORY,
  UNCONFIRMED_SYNC_FILE_PATH,
  UNCONFIRMED_SYNC_STORAGE_KEY,
} from './unconfirmed-uploads';

export {
  clearUnconfirmedUploads,
  UNCONFIRMED_SYNC_DIRECTORY,
  UNCONFIRMED_SYNC_FILE_PATH,
  UNCONFIRMED_SYNC_STORAGE_KEY,
};

export type SyncStopReason = 'paused' | 'canceled';

export interface FlushProgressOptions {
  signal?: AbortSignal | undefined;
  credentialRef?: string | undefined;
  onStop?: ((reason: SyncStopReason) => void) | undefined;
}

interface ActiveFlush {
  client: KavitaClient;
  credentialRef: string | undefined;
  controller: AbortController;
  epoch: SyncStorageEpoch;
  paused: boolean;
  canceled: boolean;
  loopOpen: boolean;
  subscribers: Set<symbol>;
  stopListeners: Set<(reason: SyncStopReason) => void>;
  outcome: Promise<void>;
  settlement: Promise<void>;
}

interface RecordedFailure {
  revision: number;
  updatedAt: string;
  error: unknown;
}

const flushing = new Map<string, ActiveFlush>();
const settlingFlushes = new Map<string, Promise<void>>();
let credentialRotationCounter = 0;

function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

async function isNativeOnline(): Promise<boolean> {
  if (!isBrowserOnline()) return false;
  if (typeof window === 'undefined') return true;
  return isNativeNetworkConnected();
}

export function rotateCredentialRef(previousCredentialRef: string): string {
  credentialRotationCounter += 1;
  const base = previousCredentialRef.replace(/_r\d+_[0-9a-z]+$/, '');
  return `${base}_r${credentialRotationCounter}_${Date.now().toString(36)}`;
}

export function pauseSync(serverId: string): void {
  const active = flushing.get(serverId);
  if (active && !active.canceled) {
    active.paused = true;
  }
}

export function resumeSync(serverId: string): boolean {
  const active = flushing.get(serverId);
  if (!active || active.canceled || !active.loopOpen || active.controller.signal.aborted) {
    return false;
  }
  active.paused = false;
  return true;
}

export function cancelSyncEpoch(serverId: string): void {
  const active = flushing.get(serverId);
  if (active) {
    active.canceled = true;
    active.controller.abort();
    flushing.delete(serverId);
  }
}

/**
 * Explicitly cancel the shared progress flush transport for `serverId` (or all
 * servers), such as when replacing a stalled pre-disconnect upload on reconnect.
 */
export function cancelProgressFlush(serverId?: string): void {
  if (serverId !== undefined) {
    flushing.get(serverId)?.controller.abort();
    return;
  }
  for (const active of flushing.values()) {
    active.controller.abort();
  }
}

function normalizeScrollId(value: string | null | undefined): string | null {
  return value ? value : null;
}

function isEmptyRemoteDate(value: string | undefined): boolean {
  return value !== undefined && (value === EMPTY_DATE || value.startsWith('0001-01-01'));
}

function validRemoteTimestamp(value: string | undefined): string | null {
  return normalizeKavitaUtcTimestamp(value);
}

function resolveReconciledServerTimestamp(
  payload: KavitaProgress,
  remote: KavitaProgress,
): string | null {
  if (remote.chapterId !== payload.chapterId) return null;
  if (isEmptyRemoteDate(remote.lastModifiedUtc)) return null;
  const payloadScrollId = normalizeScrollId(payload.bookScrollId);
  const remoteScrollId = normalizeScrollId(remote.bookScrollId);
  if (remote.pageNum !== payload.pageNum || remoteScrollId !== payloadScrollId) {
    return null;
  }
  const remoteTimestamp = validRemoteTimestamp(remote.lastModifiedUtc);
  const hasRemoteLocation = remote.pageNum > 0 || remoteScrollId !== null;
  if (!hasRemoteLocation && remoteTimestamp === null) {
    return null;
  }
  return remoteTimestamp ?? new Date().toISOString();
}

function isDefiniteUploadRejection(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (!(error instanceof KavitaError)) return false;
  if (error.transportDenied || error.kind === 'authentication') return true;
  return (
    error.kind === 'server' &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500
  );
}

function pruneSupersededFailures(
  failures: Map<string, RecordedFailure>,
  pendingRows: readonly PendingSyncItem[],
): void {
  const pendingByBook = new Map(pendingRows.map((item) => [item.bookId, item]));
  for (const [bookId, failure] of failures) {
    const current = pendingByBook.get(bookId);
    if (
      !current ||
      current.revision !== failure.revision ||
      current.updatedAt !== failure.updatedAt
    ) {
      failures.delete(bookId);
    }
  }
}

function notifyStopped(entry: ActiveFlush, reason: SyncStopReason): void {
  for (const listener of entry.stopListeners) {
    listener(reason);
  }
}

function normalizeFlushOptions(
  signalOrOptions?: AbortSignal | FlushProgressOptions,
): FlushProgressOptions {
  if (!signalOrOptions) return {};
  if (
    signalOrOptions instanceof AbortSignal ||
    ('aborted' in signalOrOptions && typeof (signalOrOptions as AbortSignal).aborted === 'boolean')
  ) {
    return { signal: signalOrOptions as AbortSignal };
  }
  return signalOrOptions;
}

function attachCaller(entry: ActiveFlush, signal?: AbortSignal): Promise<void> {
  const subscriber = Symbol('flush-caller');
  entry.subscribers.add(subscriber);
  if (!signal) {
    return entry.outcome.finally(() => {
      entry.subscribers.delete(subscriber);
    });
  }
  if (signal.aborted) {
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size === 0) entry.controller.abort();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers.delete(subscriber);
      // Caller-local cancellation: only abort the shared transport controller
      // when no other caller is still awaiting this flush.
      if (entry.subscribers.size === 0) {
        entry.controller.abort();
      }
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.outcome.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        entry.subscribers.delete(subscriber);
        if (!settled) {
          settled = true;
          resolve();
        }
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        entry.subscribers.delete(subscriber);
        if (!settled) {
          settled = true;
          reject(error);
        }
      },
    );
  });
}

/**
 * Flush queued reading progress for `serverId`.
 *
 * Cancellation, epoch fencing, and recovery policy:
 * - Passing `signal` (directly or via `options.signal`) provides caller-local
 *   cancellation: aborting `signal` resolves that caller's returned promise
 *   immediately, and only aborts the underlying flush if no other callers
 *   remain subscribed to the shared run.
 * - `pauseSync` halts between queued books on disconnect without aborting an
 *   already-dispatched write or counting skipped items as upload failures.
 * - `cancelSyncEpoch` or supplying a new `KavitaClient` / `credentialRef`
 *   cancels the superseded epoch and fences late local writes while keeping
 *   replacement uploads serialized behind any in-flight transport settlement.
 * - Before dispatching `saveProgress`, Turnleaf persists a durable upload
 *   intent, upgrades it to a durable receipt once Kavita accepts the write (or
 *   after authoritative `getProgress` reconciliation of an interrupted intent),
 *   and gates SQLite `confirmSync` on that durable receipt so retries across
 *   journal faults, `SQLITE_BUSY`, or app restarts never re-POST an accepted
 *   revision.
 */
export function flushProgress(
  client: KavitaClient,
  serverId: string,
  signalOrOptions?: AbortSignal | FlushProgressOptions,
): Promise<void> {
  const options = normalizeFlushOptions(signalOrOptions);
  if (options.signal?.aborted) return Promise.resolve();
  const epoch = getSyncStorageEpoch(serverId);
  const existing = flushing.get(serverId);
  if (
    existing &&
    !existing.canceled &&
    existing.loopOpen &&
    !existing.controller.signal.aborted &&
    existing.client === client &&
    existing.credentialRef === options.credentialRef &&
    isSyncStorageEpochCurrent(serverId, existing.epoch)
  ) {
    if (options.onStop) existing.stopListeners.add(options.onStop);
    if (existing.paused && isBrowserOnline()) {
      existing.paused = false;
    }
    return attachCaller(existing, options.signal);
  }
  if (
    existing &&
    (existing.client !== client ||
      existing.credentialRef !== options.credentialRef ||
      !isSyncStorageEpochCurrent(serverId, existing.epoch))
  ) {
    existing.canceled = true;
    existing.controller.abort();
    flushing.delete(serverId);
  }

  const priorSettlement = settlingFlushes.get(serverId) ?? null;
  const controller = new AbortController();
  const subscribers = new Set<symbol>();
  const stopListeners = new Set<(reason: SyncStopReason) => void>();
  if (options.onStop) stopListeners.add(options.onStop);

  const entry: ActiveFlush = {
    client,
    credentialRef: options.credentialRef,
    controller,
    epoch,
    paused: false,
    canceled: false,
    loopOpen: true,
    subscribers,
    stopListeners,
    outcome: Promise.resolve(),
    settlement: Promise.resolve(),
  };
  const outcome = (async () => {
    if (priorSettlement) {
      await priorSettlement;
    }
    if (entry.canceled || !isSyncStorageEpochCurrent(serverId, epoch)) {
      entry.loopOpen = false;
      if (entry.canceled) {
        notifyStopped(entry, 'canceled');
      }
      return;
    }
    if (controller.signal.aborted) {
      entry.loopOpen = false;
      return;
    }
    await run(entry, serverId);
  })().finally(() => {
    entry.loopOpen = false;
    if (flushing.get(serverId) === entry) {
      flushing.delete(serverId);
    }
  });
  const settlement = outcome.then(
    () => undefined,
    () => undefined,
  );
  settlingFlushes.set(serverId, settlement);
  void settlement.finally(() => {
    if (settlingFlushes.get(serverId) === settlement) {
      settlingFlushes.delete(serverId);
    }
  });
  entry.outcome = outcome;
  entry.settlement = settlement;
  flushing.set(serverId, entry);
  return attachCaller(entry, options.signal);
}

async function run(entry: ActiveFlush, serverId: string): Promise<void> {
  const { client, epoch } = entry;
  const signal = entry.controller.signal;
  const isEpochActive = () => !entry.canceled && isSyncStorageEpochCurrent(serverId, epoch);
  const credentialFields =
    entry.credentialRef !== undefined ? { credentialRef: entry.credentialRef } : {};
  const failures = new Map<string, RecordedFailure>();
  const attempted = new Map<string, PendingSyncItem>();

  while (!signal.aborted && !entry.paused && isEpochActive()) {
    if (!(Capacitor.isNativePlatform() ? await isNativeOnline() : isBrowserOnline())) {
      if (isEpochActive() && !signal.aborted) {
        entry.paused = true;
      }
      break;
    }
    if (signal.aborted || entry.paused || !isEpochActive()) break;

    let pendingRows: PendingSyncItem[];
    try {
      pendingRows = await getPendingSync(serverId);
    } catch (readError) {
      if (signal.aborted || !isEpochActive()) break;
      throw readError;
    }
    if (signal.aborted || !isEpochActive()) break;
    pruneSupersededFailures(failures, pendingRows);
    if (entry.paused) break;
    if (!isBrowserOnline()) {
      entry.paused = true;
      break;
    }

    const item = pendingRows.find((candidate) => {
      const previous = attempted.get(candidate.bookId);
      return (
        previous?.revision !== candidate.revision || previous.updatedAt !== candidate.updatedAt
      );
    });
    if (!item) break;

    let payload: KavitaProgress;
    try {
      payload = JSON.parse(item.payload) as KavitaProgress;
    } catch (parseError) {
      attempted.set(item.bookId, item);
      failures.set(item.bookId, {
        revision: item.revision,
        updatedAt: item.updatedAt,
        error: parseError,
      });
      continue;
    }

    let cached: UnconfirmedUpload | undefined;
    try {
      const cachedOrPromise = getUnconfirmedUpload(serverId, item.bookId);
      cached = cachedOrPromise instanceof Promise ? await cachedOrPromise : cachedOrPromise;
    } catch (journalReadError) {
      if (!isEpochActive()) break;
      if (signal.aborted || entry.paused) break;
      attempted.set(item.bookId, item);
      failures.set(item.bookId, {
        revision: item.revision,
        updatedAt: item.updatedAt,
        error: journalReadError,
      });
      continue;
    }
    if (!isEpochActive()) break;

    const credentialMatches =
      cached === undefined ||
      cached.credentialRef === undefined ||
      entry.credentialRef === undefined ||
      cached.credentialRef === entry.credentialRef;
    const matchingUpload =
      cached !== undefined &&
      credentialMatches &&
      cached.revision === item.revision &&
      cached.updatedAt === item.updatedAt &&
      cached.payload === item.payload
        ? cached
        : undefined;
    if (cached && !matchingUpload) {
      try {
        await deleteUnconfirmedUpload(serverId, item.bookId, epoch);
      } catch (journalDeleteError) {
        if (!isEpochActive()) break;
        if (signal.aborted || entry.paused) break;
        attempted.set(item.bookId, item);
        failures.set(item.bookId, {
          revision: item.revision,
          updatedAt: item.updatedAt,
          error: journalDeleteError,
        });
        continue;
      }
      if (!isEpochActive()) break;
    }

    let serverUpdatedAt =
      matchingUpload && isAcceptedUnconfirmedUpload(matchingUpload)
        ? matchingUpload.serverUpdatedAt
        : undefined;

    if (!serverUpdatedAt && matchingUpload?.status === 'intent') {
      if (signal.aborted || entry.paused || !isEpochActive()) break;
      if (typeof client.getProgress === 'function' && typeof payload.chapterId === 'number') {
        try {
          const remote = await client.getProgress(payload.chapterId, signal);
          if (!isEpochActive()) break;
          const reconciledAt = resolveReconciledServerTimestamp(payload, remote);
          if (reconciledAt !== null) {
            try {
              await recordUnconfirmedUpload(
                serverId,
                item.bookId,
                {
                  status: 'accepted',
                  revision: item.revision,
                  updatedAt: item.updatedAt,
                  payload: item.payload,
                  serverUpdatedAt: reconciledAt,
                  ...credentialFields,
                },
                epoch,
              );
              if (!isEpochActive()) break;
              serverUpdatedAt = reconciledAt;
              attempted.set(item.bookId, item);
            } catch (receiptError) {
              if (!isEpochActive()) break;
              if (signal.aborted || entry.paused) break;
              attempted.set(item.bookId, item);
              failures.set(item.bookId, {
                revision: item.revision,
                updatedAt: item.updatedAt,
                error: receiptError,
              });
              continue;
            }
          }
        } catch (reconcileError) {
          if (!isEpochActive()) break;
          if (signal.aborted) break;
          if (reconcileError instanceof KavitaError && reconcileError.transportDenied) {
            entry.paused = true;
            break;
          }
          const stillOnline = Capacitor.isNativePlatform()
            ? await isNativeOnline()
            : isBrowserOnline();
          if (!isEpochActive() || signal.aborted) break;
          if (entry.paused || !stillOnline) {
            entry.paused = true;
            break;
          }
          attempted.set(item.bookId, item);
          try {
            await markSyncFailure(
              item.bookId,
              reconcileError instanceof Error ? reconcileError.message : 'Sync failed',
              item.revision,
              item.updatedAt,
              { serverId, epoch, credentialRef: entry.credentialRef },
            );
          } catch {
            // Keep syncing remaining books even if SQLite cannot record this failure yet.
          }
          if (!isEpochActive()) break;
          failures.set(item.bookId, {
            revision: item.revision,
            updatedAt: item.updatedAt,
            error: reconcileError,
          });
          continue;
        }
      }
    }

    if (!serverUpdatedAt) {
      if (signal.aborted || entry.paused || !isEpochActive()) break;
      attempted.set(item.bookId, item);
      const hadExistingIntent = matchingUpload?.status === 'intent';
      if (!hadExistingIntent) {
        try {
          await recordUnconfirmedUpload(
            serverId,
            item.bookId,
            {
              status: 'intent',
              revision: item.revision,
              updatedAt: item.updatedAt,
              payload: item.payload,
              intentRecordedAt: new Date().toISOString(),
              ...credentialFields,
            },
            epoch,
          );
        } catch (intentError) {
          if (!isEpochActive()) break;
          if (signal.aborted || entry.paused) break;
          failures.set(item.bookId, {
            revision: item.revision,
            updatedAt: item.updatedAt,
            error: intentError,
          });
          continue;
        }
        if (!isEpochActive()) {
          if (isSyncStorageEpochCurrent(serverId, epoch)) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          }
          break;
        }
        if (signal.aborted || entry.paused) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          break;
        }
      } else if (signal.aborted || entry.paused) {
        break;
      }

      try {
        await client.saveProgress(payload, signal);
      } catch (uploadError) {
        if (!isSyncStorageEpochCurrent(serverId, epoch)) break;
        if (entry.canceled || isDefiniteUploadRejection(uploadError)) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
        }
        if (!isEpochActive() || signal.aborted) break;
        if (uploadError instanceof KavitaError && uploadError.transportDenied) {
          entry.paused = true;
          break;
        }
        const stillOnline = Capacitor.isNativePlatform()
          ? await isNativeOnline()
          : isBrowserOnline();
        if (!isEpochActive() || signal.aborted) break;
        if (entry.paused || !stillOnline) {
          entry.paused = true;
          break;
        }
        try {
          await markSyncFailure(
            item.bookId,
            uploadError instanceof Error ? uploadError.message : 'Sync failed',
            item.revision,
            item.updatedAt,
            { serverId, epoch, credentialRef: entry.credentialRef },
          );
        } catch {
          // Keep syncing remaining books even if SQLite cannot record this failure yet.
        }
        if (!isEpochActive()) break;
        failures.set(item.bookId, {
          revision: item.revision,
          updatedAt: item.updatedAt,
          error: uploadError,
        });
        continue;
      }

      if (!isSyncStorageEpochCurrent(serverId, epoch)) {
        break;
      }
      if (entry.canceled) {
        if (!hadExistingIntent) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
        }
        break;
      }

      // Even if `signal` aborted or `entry.paused` became true while a non-cancellable
      // POST was in flight, resolving here while the epoch is still active means Kavita
      // accepted the write: require a durable receipt before local SQLite confirmation.
      const acceptedAt = new Date().toISOString();
      try {
        await recordUnconfirmedUpload(
          serverId,
          item.bookId,
          {
            status: 'accepted',
            revision: item.revision,
            updatedAt: item.updatedAt,
            payload: item.payload,
            serverUpdatedAt: acceptedAt,
            ...credentialFields,
          },
          epoch,
        );
        if (!isEpochActive()) break;
        serverUpdatedAt = acceptedAt;
      } catch (receiptError) {
        if (!isEpochActive()) break;
        if (signal.aborted || entry.paused) break;
        failures.set(item.bookId, {
          revision: item.revision,
          updatedAt: item.updatedAt,
          error: receiptError,
        });
        continue;
      }
    } else {
      attempted.set(item.bookId, item);
    }

    if (!isEpochActive()) {
      break;
    }
    try {
      await confirmSync(item.bookId, serverUpdatedAt, item.revision, item.updatedAt, {
        serverId,
        epoch,
        credentialRef: entry.credentialRef,
      });
      if (!isEpochActive()) break;
      await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
      failures.delete(item.bookId);
    } catch (confirmError) {
      if (!isEpochActive()) break;
      if (!signal.aborted && !entry.paused) {
        failures.set(item.bookId, {
          revision: item.revision,
          updatedAt: item.updatedAt,
          error: confirmError,
        });
      }
    }
    if (signal.aborted || entry.paused || !isEpochActive()) break;
  }

  entry.loopOpen = false;
  if (entry.canceled || !isSyncStorageEpochCurrent(serverId, epoch)) {
    if (entry.canceled) {
      notifyStopped(entry, 'canceled');
    }
    return;
  }
  if (signal.aborted) {
    return;
  }
  if (entry.paused) {
    notifyStopped(entry, 'paused');
    if (failures.size === 0) return;
  }
  if (failures.size > 0) {
    try {
      const remaining = await getPendingSync(serverId);
      if (entry.canceled || !isSyncStorageEpochCurrent(serverId, epoch)) {
        if (entry.canceled) {
          notifyStopped(entry, 'canceled');
        }
        return;
      }
      if (signal.aborted) return;
      pruneSupersededFailures(failures, remaining);
    } catch {
      if (entry.canceled || !isSyncStorageEpochCurrent(serverId, epoch) || signal.aborted) {
        if (entry.canceled) notifyStopped(entry, 'canceled');
        return;
      }
    }
  }
  if (failures.size > 0) {
    const errors = [...failures.values()].map((failure) => failure.error);
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
