import { type MessageDescriptor } from '../i18n/index.svelte';
import {
  clearSyncConflictHold,
  confirmSync,
  getActivePendingSyncItem,
  getPendingSync,
  getReadingState,
  markSyncConflictHold,
  markSyncFailure,
  type PendingSyncItem,
  type StoredReadingState,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import { EMPTY_DATE, normalizeKavitaUtcTimestamp } from '../kavita/validation';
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
  type UnconfirmedUploadIntent,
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
  outcome: Promise<void>;
  settlement: Promise<void>;
  subscribers: Set<symbol>;
}

const flushing = new Map<string, ActiveFlush>();

function normalizeScrollId(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
}

function normalizeLocatorXPath(xpath: string | null | undefined): string | null {
  const trimmed = xpath?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed : null;
}

function parseJsonProgress(raw: string): KavitaProgress | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as KavitaProgress;
  } catch {
    return null;
  }
}

function chapterIdOf(progress: KavitaProgress | null | undefined): number | null {
  const chapterId = progress?.chapterId;
  return typeof chapterId === 'number' && Number.isFinite(chapterId) ? chapterId : null;
}

function extractSavedServerBaseline(readingState: StoredReadingState | null): {
  pageNum: number | null;
  xpath: string | null;
  updatedAt: string | null;
} {
  return {
    pageNum:
      typeof readingState?.serverPageNum === 'number' && Number.isFinite(readingState.serverPageNum)
        ? readingState.serverPageNum
        : null,
    xpath: normalizeLocatorXPath(readingState?.serverXpath),
    updatedAt: readingState?.serverUpdatedAt ?? null,
  };
}

function savedBaselineMatchesHold(
  readingState: StoredReadingState | null,
  item: Pick<
    PendingSyncItem,
    'conflictBaselinePageNum' | 'conflictBaselineXpath' | 'conflictBaselineUpdatedAt'
  >,
): boolean {
  const current = extractSavedServerBaseline(readingState);
  const holdPageNum =
    typeof item.conflictBaselinePageNum === 'number' &&
    Number.isFinite(item.conflictBaselinePageNum)
      ? item.conflictBaselinePageNum
      : null;
  const holdXpath = normalizeLocatorXPath(item.conflictBaselineXpath);
  const currentUpdatedAt =
    normalizeKavitaUtcTimestamp(current.updatedAt) ?? current.updatedAt ?? null;
  const holdUpdatedAt =
    normalizeKavitaUtcTimestamp(item.conflictBaselineUpdatedAt) ??
    item.conflictBaselineUpdatedAt ??
    null;
  return (
    current.pageNum === holdPageNum &&
    current.xpath === holdXpath &&
    currentUpdatedAt === holdUpdatedAt
  );
}

function remoteMatchesSavedBaseline(
  readingState: StoredReadingState | null,
  remote: KavitaProgress,
): boolean {
  const baseline = extractSavedServerBaseline(readingState);
  const remoteXpath = normalizeLocatorXPath(remote.bookScrollId);
  const hasRemoteLocation = remoteXpath !== null || remote.pageNum > 0;
  if (baseline.pageNum === null && baseline.xpath === null) {
    return !hasRemoteLocation;
  }
  if (baseline.pageNum !== null && remote.pageNum !== baseline.pageNum) {
    return false;
  }
  return remoteXpath === baseline.xpath;
}

function remotePredatesIntent(remote: KavitaProgress, intent: UnconfirmedUploadIntent): boolean {
  const remoteXpath = normalizeLocatorXPath(remote.bookScrollId);
  const hasRemoteLocation = remoteXpath !== null || remote.pageNum > 0;
  const remoteTimestamp = validRemoteTimestamp(remote.lastModifiedUtc);
  if (!hasRemoteLocation && remoteTimestamp === null) {
    return true;
  }
  const intentTimestamp = validRemoteTimestamp(intent.intentRecordedAt ?? intent.updatedAt);
  if (remoteTimestamp === null || intentTimestamp === null) {
    return false;
  }
  return Date.parse(remoteTimestamp) < Date.parse(intentTimestamp);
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
  const epoch = getSyncStorageEpoch(serverId);
  const existing = flushing.get(serverId);
  if (
    existing &&
    existing.client === client &&
    !existing.controller.signal.aborted &&
    isSyncStorageEpochCurrent(serverId, existing.epoch)
  ) {
    return attachCaller(existing, signal);
  }
  existing?.controller.abort();
  const controller = new AbortController();
  const subscribers = new Set<symbol>();

  const entry: ActiveFlush = {
    client,
    controller,
    epoch,
    outcome: Promise.resolve(),
    settlement: Promise.resolve(),
    subscribers,
  };
  const outcome = (async () => {
    if (existing) {
      await existing.settlement;
    }
    if (controller.signal.aborted || !isSyncStorageEpochCurrent(serverId, epoch)) return;
    await run(client, serverId, controller.signal, epoch);
  })();
  const settlement = outcome.then(
    () => undefined,
    () => undefined,
  );
  void settlement.finally(() => {
    if (flushing.get(serverId) === entry) flushing.delete(serverId);
  });
  entry.outcome = outcome;
  entry.settlement = settlement;
  flushing.set(serverId, entry);
  return attachCaller(entry, signal);
}

const MAX_SYNC_WORKERS = 4;

interface ScheduledSyncItem {
  item: PendingSyncItem;
  chapterId: number | null;
}

async function run(
  client: KavitaClient,
  serverId: string,
  signal: AbortSignal,
  epoch: SyncStorageEpoch,
): Promise<void> {
  const failures = new Map<string, unknown>();
  const attempted = new Map<string, PendingSyncItem>();
  const confirmedBookIdsToDelete: string[] = [];
  let stoppedByTransport = false;

  const enqueueConfirmedJournalCleanups = (): Promise<void>[] => {
    if (confirmedBookIdsToDelete.length === 0) return [];
    const bookIds = confirmedBookIdsToDelete.splice(0, confirmedBookIdsToDelete.length);
    return bookIds.map((bookId) =>
      deleteUnconfirmedUpload(serverId, bookId, epoch).catch(() => {}),
    );
  };

  const shouldStopDispatch = (): boolean =>
    stoppedByTransport || signal.aborted || !isSyncStorageEpochCurrent(serverId, epoch);

  const processItem = async (item: PendingSyncItem): Promise<void> => {
    if (shouldStopDispatch()) return;

    let payload: KavitaProgress;
    try {
      payload = JSON.parse(item.payload) as KavitaProgress;
    } catch (parseError) {
      attempted.set(item.bookId, item);
      failures.set(item.bookId, parseError);
      return;
    }

    let cached: UnconfirmedUpload | undefined;
    try {
      const cachedOrPromise = getUnconfirmedUpload(serverId, item.bookId);
      cached = cachedOrPromise instanceof Promise ? await cachedOrPromise : cachedOrPromise;
    } catch (journalReadError) {
      if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
      if (signal.aborted) return;
      attempted.set(item.bookId, item);
      failures.set(item.bookId, journalReadError);
      return;
    }
    if (!isSyncStorageEpochCurrent(serverId, epoch)) return;

    const cachedPayload = cached !== undefined ? parseJsonProgress(cached.payload) : null;
    const itemChapterId = chapterIdOf(payload);
    const cachedChapterId = chapterIdOf(cachedPayload);
    const matchingUpload =
      cached !== undefined &&
      cached.revision === item.revision &&
      cached.updatedAt === item.updatedAt &&
      (cached.payload === item.payload ||
        (cachedPayload !== null && cachedChapterId !== null && cachedChapterId === itemChapterId))
        ? cached
        : undefined;
    if (cached && !matchingUpload) {
      try {
        await deleteUnconfirmedUpload(serverId, item.bookId, epoch);
      } catch (journalDeleteError) {
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
        attempted.set(item.bookId, item);
        failures.set(item.bookId, journalDeleteError);
        return;
      }
      if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
    }

    let confirmedPayload: KavitaProgress =
      matchingUpload && cachedPayload !== null ? cachedPayload : payload;
    let serverUpdatedAt =
      matchingUpload && isAcceptedUnconfirmedUpload(matchingUpload)
        ? matchingUpload.serverUpdatedAt
        : undefined;
    let itemConflictHold = Boolean(item.conflictHold);
    let hadPriorReconciliationDelay = false;

    if (!serverUpdatedAt && matchingUpload?.status === 'intent') {
      hadPriorReconciliationDelay = true;
      if (shouldStopDispatch()) return;
      if (typeof client.getProgress === 'function' && typeof payload.chapterId === 'number') {
        let remote: KavitaProgress;
        try {
          remote = await client.getProgress(payload.chapterId, signal);
        } catch (reconcileError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;
          if (reconcileError instanceof KavitaError && reconcileError.transportDenied) {
            stoppedByTransport = true;
            return;
          }
          attempted.set(item.bookId, item);
          try {
            await markSyncFailure(
              item.bookId,
              reconcileError instanceof Error ? reconcileError.message : 'Sync failed',
              item.revision,
              item.updatedAt,
              { serverId, epoch },
              describeSyncFailure(reconcileError),
            );
          } catch {
            // Keep syncing remaining books even if SQLite cannot record this failure yet.
          }
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          failures.set(item.bookId, reconcileError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;

        const intentPayload = cachedPayload ?? payload;
        const reconciledFromIntent = resolveReconciledServerTimestamp(intentPayload, remote);
        const reconciledAt =
          reconciledFromIntent ?? resolveReconciledServerTimestamp(payload, remote);
        if (reconciledAt !== null) {
          const acceptedPayloadJson =
            reconciledFromIntent !== null ? matchingUpload.payload : item.payload;
          const acceptedPayload = reconciledFromIntent !== null ? intentPayload : payload;
          try {
            enqueueConfirmedJournalCleanups();
            await recordUnconfirmedUpload(
              serverId,
              item.bookId,
              {
                status: 'accepted',
                revision: item.revision,
                updatedAt: item.updatedAt,
                payload: acceptedPayloadJson,
                serverUpdatedAt: reconciledAt,
              },
              epoch,
            );
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            confirmedPayload = acceptedPayload;
            serverUpdatedAt = reconciledAt;
            itemConflictHold = false;
            attempted.set(item.bookId, item);
          } catch (receiptError) {
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            if (signal.aborted) return;
            attempted.set(item.bookId, item);
            failures.set(item.bookId, receiptError);
            return;
          }
        } else {
          let readingState: StoredReadingState | null;
          try {
            readingState = await getReadingState(item.bookId);
          } catch (readingStateError) {
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            if (signal.aborted) return;
            attempted.set(item.bookId, item);
            failures.set(item.bookId, readingStateError);
            return;
          }
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;

          const canRetryIntent =
            remoteMatchesSavedBaseline(readingState, remote) ||
            remotePredatesIntent(remote, matchingUpload);
          if (!canRetryIntent) {
            let holdPersisted: boolean;
            try {
              holdPersisted = await markSyncConflictHold(
                item.bookId,
                {
                  remote,
                  baselinePageNum:
                    typeof readingState?.serverPageNum === 'number' &&
                    Number.isFinite(readingState.serverPageNum)
                      ? readingState.serverPageNum
                      : null,
                  baselineXpath: readingState?.serverXpath ?? null,
                  baselineUpdatedAt: readingState?.serverUpdatedAt ?? null,
                },
                item.revision,
                item.updatedAt,
                { serverId, epoch },
              );
            } catch (holdWriteError) {
              if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
              if (signal.aborted) return;
              attempted.set(item.bookId, item);
              failures.set(item.bookId, holdWriteError);
              return;
            }
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            if (signal.aborted) return;
            if (!holdPersisted) {
              return;
            }
            try {
              await deleteUnconfirmedUpload(serverId, item.bookId, epoch);
            } catch (journalDeleteError) {
              if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
              if (signal.aborted) return;
              attempted.set(item.bookId, item);
              failures.set(item.bookId, journalDeleteError);
              return;
            }
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            attempted.set(item.bookId, item);
            return;
          }
          if (itemConflictHold) {
            try {
              await clearSyncConflictHold(item.bookId, item.revision, item.updatedAt, {
                serverId,
                epoch,
              });
            } catch (holdClearError) {
              if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
              if (signal.aborted) return;
              attempted.set(item.bookId, item);
              failures.set(item.bookId, holdClearError);
              return;
            }
            if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
            if (signal.aborted) return;
            itemConflictHold = false;
          }
        }
      }
    }

    if (!serverUpdatedAt) {
      if (shouldStopDispatch()) return;

      if (itemConflictHold) {
        hadPriorReconciliationDelay = true;
        let currentReadingState: StoredReadingState | null;
        try {
          currentReadingState = await getReadingState(item.bookId);
        } catch (readingStateError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, readingStateError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
        if (savedBaselineMatchesHold(currentReadingState, item)) {
          attempted.set(item.bookId, item);
          return;
        }
        try {
          await clearSyncConflictHold(item.bookId, item.revision, item.updatedAt, {
            serverId,
            epoch,
          });
        } catch (holdClearError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, holdClearError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
      }

      let activePayloadJson = item.payload;
      if (hadPriorReconciliationDelay) {
        let activeItem: PendingSyncItem | null;
        try {
          activeItem = await getActivePendingSyncItem(
            serverId,
            item.bookId,
            item.revision,
            item.updatedAt,
          );
        } catch (verifyError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, verifyError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
        if (!activeItem) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          return;
        }

        activePayloadJson = activeItem.payload;
        try {
          payload = JSON.parse(activePayloadJson) as KavitaProgress;
        } catch (parseError) {
          attempted.set(item.bookId, item);
          failures.set(item.bookId, parseError);
          return;
        }
      }

      const hadExistingIntent =
        matchingUpload?.status === 'intent' && matchingUpload.payload === activePayloadJson;
      if (!hadExistingIntent) {
        if (shouldStopDispatch()) return;
        const preservedIntentAt =
          matchingUpload?.status === 'intent' && matchingUpload.intentRecordedAt
            ? matchingUpload.intentRecordedAt
            : new Date().toISOString();
        try {
          enqueueConfirmedJournalCleanups();
          await recordUnconfirmedUpload(
            serverId,
            item.bookId,
            {
              status: 'intent',
              revision: item.revision,
              updatedAt: item.updatedAt,
              payload: activePayloadJson,
              intentRecordedAt: preservedIntentAt,
            },
            epoch,
          );
        } catch (intentError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) return;
          attempted.set(item.bookId, item);
          failures.set(item.bookId, intentError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted || stoppedByTransport) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          return;
        }

        let activeItem: PendingSyncItem | null;
        try {
          activeItem = await getActivePendingSyncItem(
            serverId,
            item.bookId,
            item.revision,
            item.updatedAt,
          );
        } catch (verifyError) {
          if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
          if (signal.aborted) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            return;
          }
          attempted.set(item.bookId, item);
          failures.set(item.bookId, verifyError);
          return;
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted || stoppedByTransport) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          return;
        }
        if (!activeItem) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
          return;
        }
        if (activeItem.payload !== activePayloadJson) {
          activePayloadJson = activeItem.payload;
          try {
            payload = JSON.parse(activePayloadJson) as KavitaProgress;
          } catch (parseError) {
            await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
            attempted.set(item.bookId, item);
            failures.set(item.bookId, parseError);
            return;
          }
        }
      } else if (shouldStopDispatch()) {
        return;
      }
      confirmedPayload = payload;
      attempted.set(item.bookId, item);

      try {
        await client.saveProgress(payload, signal);
      } catch (uploadError) {
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (isDefiniteUploadRejection(uploadError)) {
          await deleteUnconfirmedUpload(serverId, item.bookId, epoch).catch(() => {});
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
        if (uploadError instanceof KavitaError && uploadError.transportDenied) {
          stoppedByTransport = true;
          return;
        }
        try {
          await markSyncFailure(
            item.bookId,
            uploadError instanceof Error ? uploadError.message : 'Sync failed',
            item.revision,
            item.updatedAt,
            { serverId, epoch },
            describeSyncFailure(uploadError),
          );
        } catch {
          // Keep syncing remaining books even if SQLite cannot record this failure yet.
        }
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        failures.set(item.bookId, uploadError);
        return;
      }

      if (!isSyncStorageEpochCurrent(serverId, epoch)) {
        return;
      }

      // Even if `signal` aborted while a non-cancellable native POST was in
      // flight, resolving here while the storage/server epoch is still
      // current means Kavita accepted the write: require a durable receipt
      // before local SQLite confirmation.
      const acceptedAt = new Date().toISOString();
      try {
        enqueueConfirmedJournalCleanups();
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
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        serverUpdatedAt = acceptedAt;
      } catch (receiptError) {
        if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
        if (signal.aborted) return;
        failures.set(item.bookId, receiptError);
        return;
      }
    } else {
      attempted.set(item.bookId, item);
    }

    if (!isSyncStorageEpochCurrent(serverId, epoch)) {
      return;
    }
    try {
      await confirmSync(
        item.bookId,
        serverUpdatedAt,
        item.revision,
        item.updatedAt,
        {
          serverId,
          epoch,
        },
        {
          pageNum:
            typeof confirmedPayload.pageNum === 'number' &&
            Number.isFinite(confirmedPayload.pageNum)
              ? confirmedPayload.pageNum
              : null,
          bookScrollId: normalizeScrollId(confirmedPayload.bookScrollId),
        },
      );
      if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
      confirmedBookIdsToDelete.push(item.bookId);
      failures.delete(item.bookId);
    } catch (confirmError) {
      if (!isSyncStorageEpochCurrent(serverId, epoch)) return;
      failures.set(item.bookId, confirmError);
    }
  };

  while (!shouldStopDispatch()) {
    let pendingRows: PendingSyncItem[];
    try {
      pendingRows = await getPendingSync(serverId);
    } catch (readError) {
      if (signal.aborted || !isSyncStorageEpochCurrent(serverId, epoch)) return;
      throw readError;
    }
    const pending = pendingRows.filter((item) => {
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (shouldStopDispatch() || pending.length === 0) {
      break;
    }

    const queue: ScheduledSyncItem[] = pending.map((item) => ({
      item,
      chapterId: chapterIdOf(parseJsonProgress(item.payload)),
    }));
    const inFlightBookIds = new Set<string>();
    const inFlightChapterIds = new Set<number>();

    const claimNext = (): ScheduledSyncItem | null => {
      for (let index = 0; index < queue.length; index += 1) {
        const candidate = queue[index]!;
        if (inFlightBookIds.has(candidate.item.bookId)) continue;
        if (candidate.chapterId !== null && inFlightChapterIds.has(candidate.chapterId)) {
          continue;
        }
        queue.splice(index, 1);
        inFlightBookIds.add(candidate.item.bookId);
        if (candidate.chapterId !== null) {
          inFlightChapterIds.add(candidate.chapterId);
        }
        return candidate;
      }
      return null;
    };

    const release = (entry: ScheduledSyncItem): void => {
      inFlightBookIds.delete(entry.item.bookId);
      if (entry.chapterId !== null) {
        inFlightChapterIds.delete(entry.chapterId);
      }
    };

    const workerCount = Math.min(MAX_SYNC_WORKERS, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!shouldStopDispatch()) {
        const next = claimNext();
        if (!next) break;
        try {
          await processItem(next.item);
        } finally {
          release(next);
        }
      }
    });
    await Promise.all(workers);
    const remainingCleanups = enqueueConfirmedJournalCleanups();
    if (remainingCleanups.length > 0) {
      await Promise.all(remainingCleanups);
    }
  }
  if (signal.aborted || !isSyncStorageEpochCurrent(serverId, epoch)) return;
  if (failures.size > 0) {
    const errors = [...failures.values()];
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
