import {
  confirmSync,
  getPendingSync,
  getSyncEpoch,
  markSyncFailure,
  resolveRemappedBookId,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

const flushing = new Map<string, Promise<void>>();

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  canContinue?: () => boolean | Promise<boolean>,
): Promise<void> {
  const pending = flushing.get(serverId);
  if (pending) return pending;
  const current = run(client, serverId, canContinue).finally(() => {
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

async function run(
  client: KavitaClient,
  serverId: string,
  canContinue?: () => boolean | Promise<boolean>,
): Promise<void> {
  const failures = new Map<string, unknown>();
  const attempted = new Map<string, PendingSyncItem>();
  while (true) {
    const checkBeforeItem = canContinue?.();
    if (
      checkBeforeItem === false ||
      (checkBeforeItem !== undefined && checkBeforeItem !== true && !(await checkBeforeItem))
    ) {
      break;
    }
    const epochBeforeRead = getSyncEpoch(serverId);
    const eligible = (await getPendingSync(serverId)).filter((candidate) => {
      const previous = attempted.get(candidate.bookId);
      return (
        previous?.revision !== candidate.revision ||
        previous.updatedAt !== candidate.updatedAt ||
        previous.payload !== candidate.payload
      );
    });
    const item = eligible.find((candidate) => !attempted.has(candidate.bookId)) ?? eligible[0];
    if (!item || getSyncEpoch(serverId) !== epochBeforeRead) break;
    const checkAfterRead = canContinue?.();
    if (
      checkAfterRead === false ||
      (checkAfterRead !== undefined && checkAfterRead !== true && !(await checkAfterRead)) ||
      getSyncEpoch(serverId) !== epochBeforeRead
    ) {
      break;
    }
    attempted.set(item.bookId, item);
    try {
      await client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
      if (getSyncEpoch(serverId) !== epochBeforeRead) break;
      await confirmSync(
        item.bookId,
        new Date().toISOString(),
        item.revision,
        item.updatedAt,
        item.payload,
      );
      clearMatchingFailures(failures, item.bookId, true);
    } catch (error) {
      if (error instanceof KavitaError && error.transportDenied) {
        break;
      }
      if (getSyncEpoch(serverId) !== epochBeforeRead) break;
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
  if (failures.size > 0) {
    const errors = [...failures.values()];
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
