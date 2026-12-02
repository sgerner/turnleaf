import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';

const FLUSH_SIGNAL = Symbol.for('turnleaf.flushSignal');

interface ActiveFlush {
  promise: Promise<void>;
  signal: AbortSignal | undefined;
}

const flushing = new Map<string, ActiveFlush>();

function resolveFlushSignal(client: KavitaClient, signal?: AbortSignal): AbortSignal | undefined {
  if (signal) return signal;
  const attached = (client as unknown as Record<symbol, unknown> | null)?.[FLUSH_SIGNAL];
  return attached instanceof AbortSignal ? attached : undefined;
}

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  signal?: AbortSignal,
  onUploaded?: () => void,
): Promise<void> {
  const effectiveSignal = resolveFlushSignal(client, signal);
  const existing = flushing.get(serverId);
  if (existing && !existing.signal?.aborted) return existing.promise;

  const start = () => run(client, serverId, effectiveSignal, onUploaded);
  const entry: ActiveFlush = {
    promise: Promise.resolve(),
    signal: effectiveSignal,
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

function isFlushCancellation(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(error)) return true;
  return error instanceof KavitaError && error.transportDenied;
}

async function run(
  client: KavitaClient,
  serverId: string,
  signal?: AbortSignal,
  onUploaded?: () => void,
): Promise<void> {
  if (signal?.aborted) return;
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  cancelled: while (!signal?.aborted) {
    const pending = (await getPendingSync(serverId)).filter((item) => {
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (pending.length === 0 || signal?.aborted) break;
    for (const item of pending) {
      if (signal?.aborted) break cancelled;
      attempted.set(item.bookId, item);
      try {
        const parsedPayload = JSON.parse(item.payload) as KavitaProgress;
        await (signal
          ? client.saveProgress(parsedPayload, signal)
          : client.saveProgress(parsedPayload));
        onUploaded?.();
        await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt);
      } catch (error) {
        if (isFlushCancellation(error, signal)) {
          break cancelled;
        }
        await markSyncFailure(
          item.bookId,
          error instanceof Error ? error.message : 'Sync failed',
          item.revision,
          item.updatedAt,
        );
        failures.push(error);
        if (signal?.aborted) break cancelled;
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
