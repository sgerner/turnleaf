import { type MessageDescriptor } from '../i18n/index.svelte';
import {
  confirmSync,
  getActivePendingSyncItem,
  getBookById,
  getPendingSync,
  getReadingState,
  getSyncGeneration,
  markSyncFailure,
  recordChapterZeroBootstrap,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import { EMPTY_DATE, normalizeKavitaUtcTimestamp } from '../kavita/validation';
import { bodyContentSteps, parseKavitaXPath } from '../reader/kavita-xpath';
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

interface ActiveFlush {
  client: KavitaClient;
  controller: AbortController;
  epoch: SyncStorageEpoch;
  generation: number;
  outcome: Promise<void>;
  settlement: Promise<void>;
  subscribers: Set<symbol>;
}

const flushing = new Map<string, ActiveFlush>();
const activeFlushes = new Set<ActiveFlush>();

function isFenceCurrent(serverId: string, epoch: SyncStorageEpoch, generation: number): boolean {
  return getSyncGeneration() === generation && isSyncStorageEpochCurrent(serverId, epoch);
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

function describeSyncFailure(error: unknown): MessageDescriptor | undefined {
  if (!(error instanceof KavitaError)) return undefined;
  switch (error.kind) {
    case 'network':
      return { key: 'kavita.error.network' };
    case 'authentication':
      return { key: 'kavita.error.authRejected' };
    case 'invalid-response':
      return { key: 'kavita.error.invalidResponse' };
    case 'server':
      return error.status === undefined
        ? { key: 'kavita.error.server' }
        : { key: 'kavita.error.serverStatus', params: { status: error.status } };
  }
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

function isNonZeroChapterZeroProgress(
  payload: KavitaProgress,
  percentage: number | undefined,
): boolean {
  if (typeof percentage === 'number' && Number.isFinite(percentage) && percentage > 0) return true;
  const scrollId = payload.bookScrollId?.trim();
  if (!scrollId) return false;
  const target = parseKavitaXPath(scrollId, 0);
  if (!target) return scrollId.toLowerCase() !== '//body';
  return (
    target.contentXPath.startsWith('id(') ||
    Boolean(bodyContentSteps(target.contentXPath)?.some((step) => step.index > 1))
  );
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
 * Explicitly cancel the shared progress flush for `serverId` (or all servers),
 * such as on network disconnect, credential replacement, or Library teardown.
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

/**
 * Flush queued reading progress for `serverId`.
 *
 * Cancellation and recovery policy:
 * - Passing `signal` provides caller-local cancellation: aborting `signal`
 *   resolves that caller's returned promise immediately, and only aborts the
 *   underlying flush if no other callers remain subscribed to the shared run.
 * - `cancelProgressFlush` or supplying a new `KavitaClient` instance explicitly
 *   aborts the shared run, while keeping replacement uploads serialized behind
 *   the real transport settlement of any in-flight request.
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
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const generation = getSyncGeneration();
  const epoch = getSyncStorageEpoch(serverId);
  const existing = flushing.get(serverId);
  if (
    existing &&
    existing.client === client &&
    !existing.controller.signal.aborted &&
    existing.generation === generation &&
    isSyncStorageEpochCurrent(serverId, existing.epoch)
  ) {
    return attachCaller(existing, signal);
  }
  existing?.controller.abort();
  const priorGenerationSettlements = [...activeFlushes]
    .filter((active) => active.generation !== generation)
    .map((active) => active.settlement);
  const controller = new AbortController();
  const subscribers = new Set<symbol>();

  const entry: ActiveFlush = {
    client,
    controller,
    epoch,
    generation,
    outcome: Promise.resolve(),
    settlement: Promise.resolve(),
    subscribers,
  };
  const outcome = (async () => {
    if (existing) {
      await existing.settlement;
    }
    if (priorGenerationSettlements.length > 0) {
      await Promise.allSettled(priorGenerationSettlements);
    }
    if (controller.signal.aborted || !isFenceCurrent(serverId, epoch, generation)) return;
    await run(client, serverId, controller.signal, epoch, generation);
  })();
  const settlement = outcome.then(
    () => undefined,
    () => undefined,
  );
  void settlement.finally(() => {
    activeFlushes.delete(entry);
    if (flushing.get(serverId) === entry) flushing.delete(serverId);
  });
  entry.outcome = outcome;
  entry.settlement = settlement;
  activeFlushes.add(entry);
  flushing.set(serverId, entry);
  return attachCaller(entry, signal);
}

async function ensureChapterZeroBootstrapped(
  client: KavitaClient,
  serverId: string,
  bookId: string,
  payload: KavitaProgress,
  signal: AbortSignal,
  epoch: SyncStorageEpoch,
  generation: number,
  reconciledRemote?: KavitaProgress,
): Promise<'ok' | 'aborted' | 'fenced'> {
  if (payload.pageNum !== 0) return 'ok';
  if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
  if (signal.aborted) return 'aborted';

  const readingState = await getReadingState(bookId);
  if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
  if (signal.aborted) return 'aborted';

  if (!isNonZeroChapterZeroProgress(payload, readingState?.percentage)) {
    return 'ok';
  }

  const book = await getBookById(bookId, { includeDescription: false });
  if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
  if (signal.aborted) return 'aborted';
  if (!book || book.serverId !== serverId || book.remoteAvailable === false) {
    throw new Error(`Book "${bookId}" is unavailable in the local catalog.`);
  }
  // Never bootstrap single-spine (pages === 1) or unknown-page (pages <= 0)
  // EPUBs with pageNum = 1, which Kavita treats as explicit book completion.
  if (book.pages <= 1) {
    return 'ok';
  }

  const fence = { serverId, epoch, generation };
  const alreadyBootstrapped = readingState?.chapterZeroBootstrap === 'sent';
  let needsBootstrap: boolean;
  if (typeof client.getProgress === 'function' && typeof payload.chapterId === 'number') {
    const remote = reconciledRemote ?? (await client.getProgress(payload.chapterId, signal));
    if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
    if (signal.aborted) return 'aborted';
    needsBootstrap = remote.pageNum <= 0 && !remote.bookScrollId?.trim();
    if (!needsBootstrap && readingState?.chapterZeroBootstrap === 'pending') {
      await recordChapterZeroBootstrap(bookId, 'sent', fence);
      if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
      if (signal.aborted) return 'aborted';
    }
  } else {
    needsBootstrap = !alreadyBootstrapped && !readingState?.serverUpdatedAt;
  }

  if (needsBootstrap) {
    await recordChapterZeroBootstrap(bookId, 'pending', fence);
    if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
    if (signal.aborted) return 'aborted';
    await client.saveProgress(
      {
        libraryId: payload.libraryId,
        seriesId: payload.seriesId,
        volumeId: payload.volumeId,
        chapterId: payload.chapterId,
        pageNum: 1,
        bookScrollId: null,
      },
      signal,
    );
    if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
    if (signal.aborted) return 'aborted';
    await recordChapterZeroBootstrap(bookId, 'sent', fence);
    if (!isFenceCurrent(serverId, epoch, generation)) return 'fenced';
    if (signal.aborted) return 'aborted';
  }

  return 'ok';
}

async function run(
  client: KavitaClient,
  serverId: string,
  signal: AbortSignal,
  epoch: SyncStorageEpoch,
  generation: number,
): Promise<void> {
  const fence = { serverId, epoch, generation };
  const failures = new Map<string, unknown>();
  const attempted = new Map<string, PendingSyncItem>();
  let stoppedByTransport = false;

  while (!signal.aborted && !stoppedByTransport && isFenceCurrent(serverId, epoch, generation)) {
    let pendingRows: PendingSyncItem[];
    try {
      pendingRows = await getPendingSync(serverId);
    } catch (readError) {
      if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) return;
      throw readError;
    }
    if (!isFenceCurrent(serverId, epoch, generation)) return;
    const pending = pendingRows.filter((item) => {
      const previous = attempted.get(item.bookId);
      return !previous || previous.revision !== item.revision;
    });
    if (signal.aborted || !isFenceCurrent(serverId, epoch, generation) || pending.length === 0) {
      break;
    }

    for (const item of pending) {
      if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) break;

      let payload: KavitaProgress;
      try {
        payload = JSON.parse(item.payload) as KavitaProgress;
      } catch (parseError) {
        attempted.set(item.bookId, item);
        failures.set(item.bookId, parseError);
        continue;
      }

      let cached: UnconfirmedUpload | undefined;
      try {
        const cachedOrPromise = getUnconfirmedUpload(serverId, item.bookId);
        cached = cachedOrPromise instanceof Promise ? await cachedOrPromise : cachedOrPromise;
      } catch (journalReadError) {
        if (!isFenceCurrent(serverId, epoch, generation)) return;
        if (signal.aborted) break;
        attempted.set(item.bookId, item);
        failures.set(item.bookId, journalReadError);
        continue;
      }
      if (!isFenceCurrent(serverId, epoch, generation)) return;

      const matchingUpload =
        cached !== undefined &&
        cached.revision === item.revision &&
        cached.updatedAt === item.updatedAt &&
        cached.payload === item.payload
          ? cached
          : undefined;
      if (cached && !matchingUpload) {
        try {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch);
        } catch (journalDeleteError) {
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) break;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, journalDeleteError);
          continue;
        }
        if (!isFenceCurrent(serverId, epoch, generation)) return;
      }

      let serverUpdatedAt =
        matchingUpload && isAcceptedUnconfirmedUpload(matchingUpload)
          ? matchingUpload.serverUpdatedAt
          : undefined;
      let reconciledRemote: KavitaProgress | undefined;

      if (!serverUpdatedAt && matchingUpload?.status === 'intent') {
        if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) break;
        if (typeof client.getProgress === 'function' && typeof payload.chapterId === 'number') {
          try {
            const remote = await client.getProgress(payload.chapterId, signal);
            if (!isFenceCurrent(serverId, epoch, generation)) return;
            reconciledRemote = remote;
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
                  },
                  epoch,
                );
                if (!isFenceCurrent(serverId, epoch, generation)) return;
                serverUpdatedAt = reconciledAt;
                attempted.set(item.bookId, item);
              } catch (receiptError) {
                if (!isFenceCurrent(serverId, epoch, generation)) return;
                if (signal.aborted) break;
                attempted.set(item.bookId, item);
                failures.set(item.bookId, receiptError);
                continue;
              }
            }
          } catch (reconcileError) {
            if (!isFenceCurrent(serverId, epoch, generation)) return;
            if (signal.aborted) break;
            if (reconcileError instanceof KavitaError && reconcileError.transportDenied) {
              stoppedByTransport = true;
              break;
            }
            attempted.set(item.bookId, item);
            try {
              await markSyncFailure(
                item.bookId,
                reconcileError instanceof Error ? reconcileError.message : 'Sync failed',
                item.revision,
                item.updatedAt,
                fence,
                describeSyncFailure(reconcileError),
              );
            } catch {
              // Keep syncing remaining books even if SQLite cannot record this failure yet.
            }
            if (!isFenceCurrent(serverId, epoch, generation)) return;
            failures.set(item.bookId, reconcileError);
            continue;
          }
        }
      }

      if (!serverUpdatedAt) {
        if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) break;

        let activeItem: PendingSyncItem | null;
        try {
          activeItem = await getActivePendingSyncItem(
            serverId,
            item.bookId,
            item.revision,
            item.updatedAt,
          );
        } catch (verifyError) {
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) break;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, verifyError);
          continue;
        }
        if (!isFenceCurrent(serverId, epoch, generation)) return;
        if (signal.aborted) break;
        if (!activeItem) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          continue;
        }

        let activePayloadJson = activeItem.payload;
        try {
          payload = JSON.parse(activePayloadJson) as KavitaProgress;
        } catch (parseError) {
          attempted.set(item.bookId, item);
          failures.set(item.bookId, parseError);
          continue;
        }

        const hadExistingIntent =
          matchingUpload?.status === 'intent' && matchingUpload.payload === activePayloadJson;
        if (!hadExistingIntent) {
          try {
            await recordUnconfirmedUpload(
              serverId,
              item.bookId,
              {
                status: 'intent',
                revision: item.revision,
                updatedAt: item.updatedAt,
                payload: activePayloadJson,
                intentRecordedAt: new Date().toISOString(),
              },
              epoch,
            );
          } catch (intentError) {
            if (!isFenceCurrent(serverId, epoch, generation)) return;
            if (signal.aborted) break;
            attempted.set(item.bookId, item);
            failures.set(item.bookId, intentError);
            continue;
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            break;
          }

          try {
            activeItem = await getActivePendingSyncItem(
              serverId,
              item.bookId,
              item.revision,
              item.updatedAt,
            );
          } catch (verifyError) {
            if (!isFenceCurrent(serverId, epoch, generation)) return;
            if (signal.aborted) {
              await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
              break;
            }
            attempted.set(item.bookId, item);
            failures.set(item.bookId, verifyError);
            continue;
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            break;
          }
          if (!activeItem) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            continue;
          }
          if (activeItem.payload !== activePayloadJson) {
            activePayloadJson = activeItem.payload;
            try {
              payload = JSON.parse(activePayloadJson) as KavitaProgress;
            } catch (parseError) {
              await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
              attempted.set(item.bookId, item);
              failures.set(item.bookId, parseError);
              continue;
            }
          }
        } else if (signal.aborted) {
          break;
        }
        attempted.set(item.bookId, item);

        try {
          const bootstrapStatus = await ensureChapterZeroBootstrapped(
            client,
            serverId,
            item.bookId,
            payload,
            signal,
            epoch,
            generation,
            reconciledRemote,
          );
          if (bootstrapStatus === 'fenced') return;
          if (bootstrapStatus === 'aborted') {
            if (!hadExistingIntent) {
              await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            }
            break;
          }
        } catch (bootstrapError) {
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (!hadExistingIntent) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (
            signal.aborted ||
            (bootstrapError instanceof DOMException && bootstrapError.name === 'AbortError')
          ) {
            break;
          }
          if (bootstrapError instanceof KavitaError && bootstrapError.transportDenied) {
            stoppedByTransport = true;
            break;
          }
          try {
            await markSyncFailure(
              item.bookId,
              bootstrapError instanceof Error ? bootstrapError.message : 'Sync failed',
              item.revision,
              item.updatedAt,
              fence,
              describeSyncFailure(bootstrapError),
            );
          } catch {
            // Keep syncing remaining books even if SQLite cannot record this failure yet.
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          failures.set(item.bookId, bootstrapError);
          continue;
        }

        try {
          await client.saveProgress(payload, signal);
        } catch (uploadError) {
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (isDefiniteUploadRejection(uploadError)) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) break;
          if (uploadError instanceof KavitaError && uploadError.transportDenied) {
            stoppedByTransport = true;
            break;
          }
          try {
            await markSyncFailure(
              item.bookId,
              uploadError instanceof Error ? uploadError.message : 'Sync failed',
              item.revision,
              item.updatedAt,
              fence,
              describeSyncFailure(uploadError),
            );
          } catch {
            // Keep syncing remaining books even if SQLite cannot record this failure yet.
          }
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          failures.set(item.bookId, uploadError);
          continue;
        }

        if (!isFenceCurrent(serverId, epoch, generation)) {
          return;
        }

        // Even if `signal` aborted while a non-cancellable native POST was in
        // flight, resolving here while the storage/server epoch is still
        // current means Kavita accepted the write: require a durable receipt
        // before local SQLite confirmation.
        const acceptedAt = new Date().toISOString();
        try {
          await recordUnconfirmedUpload(
            serverId,
            item.bookId,
            {
              status: 'accepted',
              revision: item.revision,
              updatedAt: item.updatedAt,
              payload: activePayloadJson,
              serverUpdatedAt: acceptedAt,
            },
            epoch,
          );
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          serverUpdatedAt = acceptedAt;
        } catch (receiptError) {
          if (!isFenceCurrent(serverId, epoch, generation)) return;
          if (signal.aborted) break;
          failures.set(item.bookId, receiptError);
          continue;
        }
      } else {
        attempted.set(item.bookId, item);
      }

      if (!isFenceCurrent(serverId, epoch, generation)) {
        return;
      }
      try {
        await confirmSync(item.bookId, serverUpdatedAt, item.revision, item.updatedAt, fence, {
          pageNum: typeof payload.pageNum === 'number' ? payload.pageNum : null,
          bookScrollId: normalizeScrollId(payload.bookScrollId),
        });
        if (!isFenceCurrent(serverId, epoch, generation)) return;
        await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
        failures.delete(item.bookId);
      } catch (confirmError) {
        if (!isFenceCurrent(serverId, epoch, generation)) return;
        failures.set(item.bookId, confirmError);
      }
      if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) break;
    }
  }

  if (signal.aborted || !isFenceCurrent(serverId, epoch, generation)) return;
  if (failures.size > 0) {
    const errors = [...failures.values()];
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
