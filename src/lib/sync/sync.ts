import {
  confirmSync,
  getAuthoritativeChapterSyncTarget,
  getKnownServerBaseUrl,
  getPendingSync,
  getServerSyncEpoch,
  markSyncFailure,
  requeueSupersededBaseline,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

const flushing = new Map<string, { epoch: string; promise: Promise<void> }>();
const activeClients = new Map<string, { epoch: string; client: KavitaClient }>();

function normalizeXPath(xpath?: string | null): string | null {
  return xpath?.trim() || null;
}

function extractClientBaseUrl(client: KavitaClient): string | null {
  const candidate = (client as unknown as { baseUrl?: unknown }).baseUrl;
  return typeof candidate === 'string' && candidate.trim() ? candidate : null;
}

export function flushProgress(client: KavitaClient, serverId: string): Promise<void> {
  const startEpoch = getServerSyncEpoch(serverId);
  activeClients.set(serverId, { epoch: startEpoch, client });
  const pending = flushing.get(serverId);
  if (pending && pending.epoch === startEpoch) return pending.promise;
  const promise = run(client, serverId, startEpoch).finally(() => {
    if (flushing.get(serverId)?.promise === promise) flushing.delete(serverId);
  });
  flushing.set(serverId, { epoch: startEpoch, promise });
  return promise;
}

async function reconcileSupersededUpload(
  serverId: string,
  originBaseUrl: string | null,
  fallbackBookId: string,
  staleProgress: KavitaProgress,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const reconcileEpoch = getServerSyncEpoch(serverId);
    const inFlight = flushing.get(serverId);
    if (inFlight && inFlight.epoch === reconcileEpoch) {
      await inFlight.promise.catch(() => undefined);
    }
    if (getServerSyncEpoch(serverId) !== reconcileEpoch) continue;

    const target = await getAuthoritativeChapterSyncTarget(
      serverId,
      staleProgress.chapterId,
      fallbackBookId,
      originBaseUrl,
    ).catch(() => null);
    if (!target) return;

    const targetEpoch = getServerSyncEpoch(target.serverId);
    const inFlightTarget = target.serverId !== serverId ? flushing.get(target.serverId) : undefined;
    if (inFlightTarget && inFlightTarget.epoch === targetEpoch) {
      await inFlightTarget.promise.catch(() => undefined);
      continue;
    }

    const registered = activeClients.get(target.serverId);
    const replayClient = registered?.epoch === targetEpoch ? registered.client : null;

    if (target.kind === 'pending') {
      if (replayClient) {
        await flushProgress(replayClient, target.serverId).catch(() => undefined);
      }
      return;
    }

    const sameAsStale =
      target.progress.pageNum === staleProgress.pageNum &&
      normalizeXPath(target.progress.bookScrollId) === normalizeXPath(staleProgress.bookScrollId);
    if (sameAsStale) return;

    if (!replayClient) {
      await requeueSupersededBaseline(
        target.book,
        target.readingState,
        target.progress,
        {
          pageNum: staleProgress.pageNum,
          bookScrollId: staleProgress.bookScrollId ?? null,
        },
        targetEpoch,
      ).catch(() => false);
      return;
    }

    try {
      await replayClient.saveProgress(target.progress);
      if (getServerSyncEpoch(target.serverId) === targetEpoch) return;
    } catch {
      await requeueSupersededBaseline(
        target.book,
        target.readingState,
        target.progress,
        {
          pageNum: staleProgress.pageNum,
          bookScrollId: staleProgress.bookScrollId ?? null,
        },
        targetEpoch,
      ).catch(() => false);
      return;
    }
  }
}

async function run(client: KavitaClient, serverId: string, startEpoch: string): Promise<void> {
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  const originBaseUrl = extractClientBaseUrl(client) ?? getKnownServerBaseUrl(serverId);
  let stoppedByTransport = false;
  while (!stoppedByTransport && getServerSyncEpoch(serverId) === startEpoch) {
    const pending = (await getPendingSync(serverId)).filter((item) => {
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (pending.length === 0 || getServerSyncEpoch(serverId) !== startEpoch) break;
    for (const item of pending) {
      if (getServerSyncEpoch(serverId) !== startEpoch) break;
      attempted.set(item.bookId, item);
      try {
        const progress = JSON.parse(item.payload) as KavitaProgress;
        if (getServerSyncEpoch(serverId) !== startEpoch) break;
        await client.saveProgress(progress);
        if (getServerSyncEpoch(serverId) !== startEpoch) {
          await reconcileSupersededUpload(serverId, originBaseUrl, item.bookId, progress);
          break;
        }
        await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt, {
          pageNum: progress.pageNum,
          bookScrollId: progress.bookScrollId ?? null,
        });
      } catch (error) {
        if (getServerSyncEpoch(serverId) !== startEpoch) break;
        if (error instanceof KavitaError && error.transportDenied) {
          stoppedByTransport = true;
          break;
        }
        await markSyncFailure(
          item.bookId,
          error instanceof Error ? error.message : 'Sync failed',
          item.revision,
          item.updatedAt,
        );
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} reading progress item${failures.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
