import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

export interface FlushProgressOptions {
  shouldSkipBook?: (bookId: string) => Promise<boolean> | boolean;
}

const flushing = new Map<string, Promise<void>>();
const flushingOptions = new Map<string, FlushProgressOptions | undefined>();

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  options?: FlushProgressOptions,
): Promise<void> {
  if (options) {
    flushingOptions.set(serverId, options);
  }
  const pending = flushing.get(serverId);
  if (pending) return pending;
  const current = run(client, serverId, () => flushingOptions.get(serverId)).finally(() => {
    if (flushing.get(serverId) === current) {
      flushing.delete(serverId);
      flushingOptions.delete(serverId);
    }
  });
  flushing.set(serverId, current);
  return current;
}

async function run(
  client: KavitaClient,
  serverId: string,
  getOptions: () => FlushProgressOptions | undefined,
): Promise<void> {
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  let stoppedByTransport = false;
  while (!stoppedByTransport) {
    const allPending = await getPendingSync(serverId);
    const pending: PendingSyncItem[] = [];
    for (const item of allPending) {
      const skip = getOptions()?.shouldSkipBook?.(item.bookId);
      if (typeof skip === 'boolean' ? skip : skip ? await skip : false) continue;
      const previous = attempted.get(item.bookId);
      if (previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt) {
        pending.push(item);
      }
    }
    if (pending.length === 0) break;
    for (const item of pending) {
      const skip = getOptions()?.shouldSkipBook?.(item.bookId);
      if (typeof skip === 'boolean' ? skip : skip ? await skip : false) continue;
      attempted.set(item.bookId, item);
      try {
        await client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
        await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt);
      } catch (error) {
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
