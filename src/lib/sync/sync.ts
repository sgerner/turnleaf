import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

export interface FlushProgressOptions {
  signal?: AbortSignal | undefined;
  onUploaded?: (() => void) | undefined;
}

interface ActiveFlush {
  promise: Promise<void>;
  signal: AbortSignal | undefined;
}

const flushing = new Map<string, ActiveFlush>();

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  options?: FlushProgressOptions,
): Promise<void> {
  const existing = flushing.get(serverId);
  if (existing && !existing.signal?.aborted) return existing.promise;

  const start = () => run(client, serverId, options);
  const entry: ActiveFlush = {
    promise: Promise.resolve(),
    signal: options?.signal,
  };
  const promise = (existing ? existing.promise.catch(() => {}).then(start) : start()).finally(
    () => {
      if (flushing.get(serverId) === entry) flushing.delete(serverId);
    },
  );
  entry.promise = promise;
  flushing.set(serverId, entry);
  return promise;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

async function run(
  client: KavitaClient,
  serverId: string,
  options?: FlushProgressOptions,
): Promise<void> {
  if (options?.signal?.aborted) return;
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  let stoppedByTransport = false;
  while (!stoppedByTransport && !options?.signal?.aborted) {
    const pending = (await getPendingSync(serverId)).filter((item) => {
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (pending.length === 0 || options?.signal?.aborted) break;
    for (const item of pending) {
      if (options?.signal?.aborted) {
        stoppedByTransport = true;
        break;
      }
      attempted.set(item.bookId, item);
      try {
        await client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
        options?.onUploaded?.();
        await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt);
      } catch (error) {
        if (
          options?.signal?.aborted ||
          isAbortError(error) ||
          (error instanceof KavitaError && error.transportDenied)
        ) {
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
