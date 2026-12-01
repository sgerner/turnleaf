import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import {
  confirmSync,
  getPendingSync,
  markSyncFailure,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import { hasActiveTransport } from '../kavita/reachability';
import type { KavitaProgress } from '../kavita/types';

export type SyncStopReason = 'paused' | 'canceled';

export interface FlushProgressOptions {
  credentialRef?: string | undefined;
  onStop?: ((reason: SyncStopReason) => void) | undefined;
}

interface SyncEpoch {
  client: KavitaClient;
  credentialRef: string | undefined;
  paused: boolean;
  canceled: boolean;
  loopOpen: boolean;
  stopListeners: Set<(reason: SyncStopReason) => void>;
  promise: Promise<void>;
}

interface RecordedFailure {
  revision: number;
  updatedAt: string;
  error: unknown;
}

const activeEpochs = new Map<string, SyncEpoch>();
let credentialRotationCounter = 0;

function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

async function isNativeOnline(): Promise<boolean> {
  if (!isBrowserOnline()) return false;
  if (typeof window === 'undefined') return true;
  const status = await Network.getStatus().catch(() => null);
  return hasActiveTransport(status, { native: true, browserOnline: isBrowserOnline() });
}

export function rotateCredentialRef(previousCredentialRef: string): string {
  credentialRotationCounter += 1;
  const base = previousCredentialRef.replace(/_r\d+_[0-9a-z]+$/, '');
  return `${base}_r${credentialRotationCounter}_${Date.now().toString(36)}`;
}

export function pauseSync(serverId: string): void {
  const active = activeEpochs.get(serverId);
  if (active && !active.canceled) {
    active.paused = true;
  }
}

export function resumeSync(serverId: string): boolean {
  const active = activeEpochs.get(serverId);
  if (!active || active.canceled || !active.loopOpen) return false;
  active.paused = false;
  return true;
}

export function cancelSyncEpoch(serverId: string): void {
  const active = activeEpochs.get(serverId);
  if (active) {
    active.canceled = true;
    activeEpochs.delete(serverId);
  }
}

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  options: FlushProgressOptions = {},
): Promise<void> {
  const existing = activeEpochs.get(serverId);
  if (
    existing &&
    !existing.canceled &&
    existing.client === client &&
    existing.credentialRef === options.credentialRef
  ) {
    if (options.onStop) existing.stopListeners.add(options.onStop);
    if (existing.paused && isBrowserOnline()) {
      existing.paused = false;
    }
    return existing.promise;
  }
  if (existing) {
    existing.canceled = true;
  }
  const stopListeners = new Set<(reason: SyncStopReason) => void>();
  if (options.onStop) stopListeners.add(options.onStop);
  const epoch: SyncEpoch = {
    client,
    credentialRef: options.credentialRef,
    paused: false,
    canceled: false,
    loopOpen: true,
    stopListeners,
    promise: Promise.resolve(),
  };
  const current = run(epoch, serverId).finally(() => {
    epoch.loopOpen = false;
    if (activeEpochs.get(serverId) === epoch) {
      activeEpochs.delete(serverId);
    }
  });
  epoch.promise = current;
  activeEpochs.set(serverId, epoch);
  return current;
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

function notifyStopped(epoch: SyncEpoch, reason: SyncStopReason): void {
  for (const listener of epoch.stopListeners) {
    listener(reason);
  }
}

async function run(epoch: SyncEpoch, serverId: string): Promise<void> {
  const failures = new Map<string, RecordedFailure>();
  const attempted = new Map<string, PendingSyncItem>();
  while (true) {
    if (epoch.canceled || epoch.paused) break;
    if (!(Capacitor.isNativePlatform() ? await isNativeOnline() : isBrowserOnline())) {
      epoch.paused = true;
      break;
    }
    if (epoch.canceled || epoch.paused) break;

    const allPending = await getPendingSync(serverId);
    if (epoch.canceled) break;
    pruneSupersededFailures(failures, allPending);
    if (epoch.paused) break;

    const pending = allPending.filter((item) => {
      const previous = attempted.get(item.bookId);
      return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
    });
    if (pending.length === 0) break;

    for (const item of pending) {
      if (epoch.canceled || epoch.paused) break;
      if (!(Capacitor.isNativePlatform() ? await isNativeOnline() : isBrowserOnline())) {
        epoch.paused = true;
        break;
      }
      if (epoch.canceled || epoch.paused) break;

      attempted.set(item.bookId, item);
      try {
        await epoch.client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
        if (epoch.canceled) break;
        await confirmSync(
          item.bookId,
          new Date().toISOString(),
          item.revision,
          item.updatedAt,
          epoch.credentialRef,
        );
        if (epoch.canceled) break;
        failures.delete(item.bookId);
      } catch (error) {
        if (epoch.canceled) break;
        if (error instanceof KavitaError && error.transportDenied) {
          epoch.paused = true;
          break;
        }
        const stillOnline = Capacitor.isNativePlatform()
          ? await isNativeOnline()
          : isBrowserOnline();
        if (epoch.canceled) break;
        if (!stillOnline) {
          epoch.paused = true;
          break;
        }
        await markSyncFailure(
          item.bookId,
          error instanceof Error ? error.message : 'Sync failed',
          item.revision,
          item.updatedAt,
          epoch.credentialRef,
        );
        if (epoch.canceled) break;
        failures.set(item.bookId, {
          revision: item.revision,
          updatedAt: item.updatedAt,
          error,
        });
      }
    }
  }

  epoch.loopOpen = false;
  if (epoch.canceled) {
    notifyStopped(epoch, 'canceled');
    return;
  }
  if (epoch.paused) {
    notifyStopped(epoch, 'paused');
    if (failures.size === 0) return;
  }
  if (failures.size > 0) {
    const remaining = await getPendingSync(serverId);
    if (epoch.canceled) {
      notifyStopped(epoch, 'canceled');
      return;
    }
    pruneSupersededFailures(failures, remaining);
  }
  if (failures.size > 0) {
    const errors = [...failures.values()].map((entry) => entry.error);
    throw new AggregateError(
      errors,
      `${errors.length} reading progress item${errors.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
