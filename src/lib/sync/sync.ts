import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

const flushing = new Map<string, Promise<void>>();

export interface FlushProgressOptions {
  shouldSkipBook?: ((bookId: string) => boolean) | undefined;
  signal?: AbortSignal | undefined;
}

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  optionsOrSignal?: FlushProgressOptions | AbortSignal,
): Promise<void> {
  const pending = flushing.get(serverId);
  if (pending) return pending;
  const options: FlushProgressOptions | undefined =
    optionsOrSignal instanceof AbortSignal ? { signal: optionsOrSignal } : optionsOrSignal;
  const current = run(client, serverId, options).finally(() => {
    if (flushing.get(serverId) === current) flushing.delete(serverId);
  });
  flushing.set(serverId, current);
  return current;
}

async function run(
  client: KavitaClient,
  serverId: string,
  options?: FlushProgressOptions,
): Promise<void> {
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  let stoppedByTransport = false;
  while (!stoppedByTransport) {
    if (options?.signal?.aborted) {
      break;
    }
    const pending = (await getPendingSync(serverId)).filter((item) => {
      if (options?.shouldSkipBook?.(item.bookId)) return false;
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (pending.length === 0) break;
    for (const item of pending) {
      if (options?.signal?.aborted) {
        stoppedByTransport = true;
        break;
      }
      if (options?.shouldSkipBook?.(item.bookId)) {
        continue;
      }
      attempted.set(item.bookId, item);
      try {
        const payload = JSON.parse(item.payload) as KavitaProgress;
        if (options?.signal) {
          await client.saveProgress(payload, options.signal);
        } else {
          await client.saveProgress(payload);
        }
        await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt);
      } catch (error) {
        if (
          (error instanceof DOMException && error.name === 'AbortError') ||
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
