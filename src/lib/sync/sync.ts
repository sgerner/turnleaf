import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  resolveRemappedBookId,
  type PendingSyncItem,
} from '../database/database';
import type { KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

const flushing = new Map<string, Promise<void>>();

export function flushProgress(client: KavitaClient, serverId: string): Promise<void> {
  const pending = flushing.get(serverId);
  if (pending) return pending;
  const current = run(client, serverId).finally(() => {
    if (flushing.get(serverId) === current) flushing.delete(serverId);
  });
  flushing.set(serverId, current);
  return current;
}

function clearMatchingFailures(
  failures: Map<string, unknown>,
  bookId: string,
  includeDirectMatch: boolean,
): void {
  for (const failedBookId of failures.keys()) {
    if (
      (includeDirectMatch && failedBookId === bookId) ||
      (failedBookId !== bookId && resolveRemappedBookId(failedBookId) === bookId)
    ) {
      failures.delete(failedBookId);
    }
  }
}

async function run(client: KavitaClient, serverId: string): Promise<void> {
  const failures = new Map<string, unknown>();
  const attempted = new Map<string, PendingSyncItem>();
  while (true) {
    const pending = (await getPendingSync(serverId)).filter((item) => {
      const previous = attempted.get(item.bookId);
      return (
        previous?.revision !== item.revision ||
        previous.updatedAt !== item.updatedAt ||
        previous.payload !== item.payload
      );
    });
    if (pending.length === 0) break;
    for (const item of pending) {
      attempted.set(item.bookId, item);
      try {
        await client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
        await confirmSync(
          item.bookId,
          new Date().toISOString(),
          item.revision,
          item.updatedAt,
          item.payload,
        );
        clearMatchingFailures(failures, item.bookId, true);
      } catch (error) {
        const recorded = await markSyncFailure(
          item.bookId,
          error instanceof Error ? error.message : 'Sync failed',
          item.revision,
          item.updatedAt,
          item.payload,
        );
        if (recorded) {
          clearMatchingFailures(failures, item.bookId, false);
          failures.set(item.bookId, error);
        }
      }
    }
  }
  if (failures.size > 0) {
    const errors = [...failures.values()];
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
