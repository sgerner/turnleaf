import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IDLE_SYNC_DELAY_MS,
  ProgressSyncCoordinator,
  type RelocationPosition,
} from './coordinator';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const book = { id: 'book-1' };

function pos(cfi: string, spineIndex = 0, percentage = 0.25): RelocationPosition {
  return {
    cfi,
    xpath: `//body/DocFragment[${spineIndex + 1}]/body/p[1]`,
    percentage,
    spineIndex,
  };
}

describe('ProgressSyncCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serializes relocated writes and drains them before runSync executes', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const firstWriteGate = deferred<void>();

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async (_book, location) => {
        order.push(`save:start:${location.cfi}`);
        if (location.cfi === 'cfi-1') await firstWriteGate.promise;
        order.push(`save:end:${location.cfi}`);
      },
      runSync: async () => {
        order.push('sync:run');
      },
      onStatusChanged: () => {
        order.push('status:refresh');
      },
    });

    void coordinator.recordRelocation(book, pos('cfi-1', 0, 0.1));
    void coordinator.recordRelocation(book, pos('cfi-2', 0, 0.2));
    const syncPromise = coordinator.sync(false);

    await Promise.resolve();
    expect(order).toEqual(['save:start:cfi-1']);

    firstWriteGate.resolve();
    await syncPromise;

    expect(order).toEqual([
      'save:start:cfi-1',
      'save:end:cfi-1',
      'status:refresh',
      'save:start:cfi-2',
      'save:end:cfi-2',
      'status:refresh',
      'sync:run',
    ]);
  });

  it('reschedules the 2,500 ms timer within a chapter and flushes immediately on spineIndex change', async () => {
    vi.useFakeTimers();
    const runSync = vi.fn(async () => {});
    const saveLocal = vi.fn(async () => {});

    const coordinator = new ProgressSyncCoordinator({
      saveLocal,
      runSync,
    });

    await coordinator.recordRelocation(book, pos('ch1-p1', 0, 0.1));
    expect(coordinator.hasIdleTimer).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(runSync).not.toHaveBeenCalled();

    // Same spineIndex resets the 2,500 ms idle deadline
    await coordinator.recordRelocation(book, pos('ch1-p2', 0, 0.15));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runSync).not.toHaveBeenCalled();

    // Changing spineIndex cancels the timer and flushes immediately
    await coordinator.recordRelocation(book, pos('ch2-p1', 1, 0.3));
    expect(coordinator.hasIdleTimer).toBe(false);
    await vi.waitFor(() => {
      expect(runSync).toHaveBeenCalledExactlyOnceWith(false);
    });

    // Advancing past the old deadline does not fire a second flush
    await vi.advanceTimersByTimeAsync(IDLE_SYNC_DELAY_MS * 2);
    expect(runSync).toHaveBeenCalledOnce();
  });

  it('awaits local writes in flushOnExit without blocking on slow network uploads', async () => {
    vi.useFakeTimers();
    const writeGate = deferred<void>();
    const networkGate = deferred<void>();
    let writeDone = false;
    let uploadStarted = false;
    let uploadDone = false;

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {
        await writeGate.promise;
        writeDone = true;
      },
      runSync: async () => {
        uploadStarted = true;
        await networkGate.promise;
        uploadDone = true;
      },
    });

    void coordinator.recordRelocation(book, pos('ch1-p3', 0, 0.3));
    expect(coordinator.hasIdleTimer).toBe(true);

    let exitResolved = false;
    const exitPromise = coordinator.flushOnExit(book.id).then(() => {
      exitResolved = true;
    });

    await Promise.resolve();
    expect(coordinator.hasIdleTimer).toBe(false);
    expect(exitResolved).toBe(false);

    writeGate.resolve();
    await exitPromise;

    expect(writeDone).toBe(true);
    expect(exitResolved).toBe(true);
    expect(uploadStarted).toBe(true);
    expect(uploadDone).toBe(false);

    networkGate.resolve();
    await coordinator.activeSync;
    expect(uploadDone).toBe(true);
  });

  it('defers guarded sync requests, updates status, and replays once all guards clear', async () => {
    const runSync = vi.fn(async () => {});
    const onStatusChanged = vi.fn();
    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {},
      runSync,
      onStatusChanged,
    });

    coordinator.setGuard('resolvingOpenProgress', true);
    await coordinator.sync(false);
    expect(runSync).not.toHaveBeenCalled();
    expect(onStatusChanged).toHaveBeenCalledTimes(1);

    // Transition into conflict and acceptingRemoteProgress before clearing resolvingOpenProgress
    coordinator.setGuard('conflict', true);
    coordinator.setGuard('resolvingOpenProgress', false);
    expect(runSync).not.toHaveBeenCalled();

    await coordinator.sync(true);
    expect(runSync).not.toHaveBeenCalled();
    expect(onStatusChanged).toHaveBeenCalledTimes(2);

    coordinator.setGuard('acceptingRemoteProgress', true);
    coordinator.setGuard('conflict', false);
    expect(runSync).not.toHaveBeenCalled();

    // Clearing the final guard replays the deferred sync with preserved showFeedback=true
    coordinator.setGuard('acceptingRemoteProgress', false);
    await vi.waitFor(() => {
      expect(runSync).toHaveBeenCalledExactlyOnceWith(true);
    });
  });

  it('runs a follow-up sync pass when a new write is enqueued during an active upload', async () => {
    const firstUploadGate = deferred<void>();
    let runs = 0;

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {},
      runSync: async () => {
        runs += 1;
        if (runs === 1) await firstUploadGate.promise;
      },
    });

    const firstSync = coordinator.sync(false);
    expect(runs).toBe(1);

    // Chapter change during active upload enqueues a new writeRevision and requests sync
    await coordinator.recordRelocation(book, pos('ch1', 0, 0.2));
    await coordinator.recordRelocation(book, pos('ch2', 1, 0.4));
    expect(runs).toBe(1);

    firstUploadGate.resolve();
    await firstSync;
    expect(runs).toBe(2);
  });

  it('preserves tracked spineIndex across remapBooks so chapter changes flush immediately after lineage remaps', async () => {
    vi.useFakeTimers();
    const runSync = vi.fn(async () => {});
    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {},
      runSync,
    });

    await coordinator.recordRelocation({ id: 'primary:42:100' }, pos('ch1-p1', 0, 0.1));
    expect(runSync).not.toHaveBeenCalled();

    coordinator.remapBooks(new Map([['primary:42:100', 'primary:42:101']]));
    expect(coordinator.resolveBookId('primary:42:100')).toBe('primary:42:101');
    coordinator.remapBooks(new Map([['primary:42:101', 'primary:42:102']]));
    expect(coordinator.resolveBookId('primary:42:100')).toBe('primary:42:102');
    expect(coordinator.resolveBookId('primary:42:101')).toBe('primary:42:102');

    await coordinator.recordRelocation({ id: 'primary:42:102' }, pos('ch2-p1', 1, 0.3));
    expect(coordinator.hasIdleTimer).toBe(false);
    await vi.waitFor(() => {
      expect(runSync).toHaveBeenCalledExactlyOnceWith(false);
    });
  });

  it('replays deferred sync when the active guard clears while executeSync awaits onStatusChanged', async () => {
    const writeGate = deferred<void>();
    const statusGate = deferred<void>();
    const statusEntered = deferred<void>();
    const runSync = vi.fn(async () => {});
    let pauseStatus = false;

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {
        await writeGate.promise;
      },
      runSync,
      onStatusChanged: async () => {
        if (pauseStatus) {
          statusEntered.resolve();
          await statusGate.promise;
        }
      },
    });

    // Enqueue a write and start an unguarded sync so executeSync drains writes first.
    void coordinator.recordRelocation(book, pos('ch1-p1', 0, 0.2));
    const syncPromise = coordinator.sync(true);

    // Activate a guard while executeSync is draining writes, then let the write finish.
    coordinator.setGuard('resolvingOpenProgress', true);
    pauseStatus = true;
    writeGate.resolve();

    await statusEntered.promise;
    expect(runSync).not.toHaveBeenCalled();

    // Clear the guard while executeSync is still awaiting onStatusChanged().
    coordinator.setGuard('resolvingOpenProgress', false);
    statusGate.resolve();

    await syncPromise;
    expect(runSync).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('holds uploads on a failed chapter-boundary save with an older revision queued until retry succeeds', async () => {
    vi.useFakeTimers();
    const persistedQueue = new Map<string, string>();
    const uploadedRevisions: string[] = [];
    let failBook1Save = false;
    const runSync = vi.fn(async () => {
      for (const [queuedBookId, cfi] of [...persistedQueue]) {
        if (coordinator.isBookHeld(queuedBookId)) continue;
        uploadedRevisions.push(`${queuedBookId}:${cfi}`);
        persistedQueue.delete(queuedBookId);
      }
    });

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async (targetBook, location, context) => {
        if (!context.isCurrent()) return;
        if (targetBook.id === book.id && failBook1Save) {
          throw new Error('SQLite busy');
        }
        persistedQueue.set(targetBook.id, location.cfi);
      },
      hasUnheldUploads: (heldIds) => {
        for (const queuedBookId of persistedQueue.keys()) {
          if (!heldIds.has(queuedBookId)) return true;
        }
        return false;
      },
      runSync,
    });

    // Seed an older persisted Chapter 1 revision in the local queue without uploading yet.
    await coordinator.recordRelocation(book, pos('ch1-p2', 0, 0.2));
    expect(persistedQueue.get(book.id)).toBe('ch1-p2');
    expect(uploadedRevisions).toEqual([]);
    expect(runSync).not.toHaveBeenCalled();

    // Chapter-boundary relocation (spineIndex 0 -> 1) fails locally.
    failBook1Save = true;
    await expect(coordinator.recordRelocation(book, pos('ch2-p1', 1, 0.45))).rejects.toThrow(
      'SQLite busy',
    );
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    // Neither the immediate chapter-boundary flush, idle timer, nor flushOnExit may upload stale ch1-p2 while ch2-p1 is held.
    await vi.advanceTimersByTimeAsync(IDLE_SYNC_DELAY_MS * 2);
    await coordinator.flushOnExit(book.id);
    await vi.advanceTimersByTimeAsync(50);
    expect(runSync).not.toHaveBeenCalled();
    expect(uploadedRevisions).toEqual([]);
    expect(persistedQueue.get(book.id)).toBe('ch1-p2');
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    // Enqueue two rapid relocations behind an in-flight write so the first is superseded before running
    // and the newest still fails: the superseded relocation must not clear the hold.
    const inFlightGate = deferred<void>();
    const blocker = coordinator.enqueueWrite(() => inFlightGate.promise);
    const supersededWrite = coordinator.recordRelocation(book, pos('ch2-p2', 1, 0.5));
    const latestFailingWrite = coordinator.recordRelocation(book, pos('ch2-p3', 1, 0.55));
    inFlightGate.resolve();
    await blocker;
    await expect(supersededWrite).resolves.toBeUndefined();
    await expect(latestFailingWrite).rejects.toThrow('SQLite busy');
    expect(coordinator.isBookHeld(book.id)).toBe(true);
    expect(runSync).not.toHaveBeenCalled();
    expect(uploadedRevisions).toEqual([]);
    expect(persistedQueue.get(book.id)).toBe('ch1-p2');

    // Once local storage recovers, the next sync retries ch2-p3 locally and uploads ch2-p3 (never ch1-p2).
    failBook1Save = false;
    await coordinator.sync(false);

    expect(coordinator.isBookHeld(book.id)).toBe(false);
    expect(runSync).toHaveBeenCalledTimes(1);
    expect(uploadedRevisions).toEqual(['book-1:ch2-p3']);
    expect(persistedQueue.size).toBe(0);
  });

  it('allows unaffected books to upload while preserving held state across rejected CAS and invalidating on generation reset', async () => {
    const otherBook = { id: 'book-2' };
    const persistedQueue = new Map<string, string>();
    const uploadedRevisions: string[] = [];
    let generation = 1;
    let failBook1 = false;

    const coordinator = new ProgressSyncCoordinator({
      getGeneration: () => generation,
      saveLocal: async (targetBook, location) => {
        if (targetBook.id === book.id && failBook1) {
          throw new Error('QuotaExceededError');
        }
        persistedQueue.set(targetBook.id, location.cfi);
      },
      hasUnheldUploads: (heldIds) => {
        for (const queuedBookId of persistedQueue.keys()) {
          if (!heldIds.has(queuedBookId)) return true;
        }
        return false;
      },
      runSync: async () => {
        for (const [queuedBookId, cfi] of [...persistedQueue]) {
          if (coordinator.isBookHeld(queuedBookId)) continue;
          uploadedRevisions.push(`${queuedBookId}:${cfi}`);
          persistedQueue.delete(queuedBookId);
        }
      },
    });

    await coordinator.recordRelocation(book, pos('b1-ch1', 0, 0.15));
    failBook1 = true;
    await expect(coordinator.recordRelocation(book, pos('b1-ch2', 1, 0.4))).rejects.toThrow(
      'QuotaExceededError',
    );
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    // Unaffected book-2 saves and uploads while book-1 remains held with zero stale uploads.
    await coordinator.recordRelocation(otherBook, pos('b2-ch1', 0, 0.3));
    await coordinator.sync(false);
    expect(uploadedRevisions).toEqual(['book-2:b2-ch1']);
    expect(coordinator.isBookHeld(book.id)).toBe(true);
    expect(persistedQueue.get(book.id)).toBe('b1-ch1');

    // Rejected CAS or thrown authoritative write must preserve book-1's hold.
    const casRejected = await coordinator.enqueueAuthoritativeWrite(book.id, async () => false, {
      clearHoldWhen: Boolean,
    });
    expect(casRejected).toBe(false);
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    await expect(
      coordinator.enqueueAuthoritativeWrite(book.id, async () => {
        throw new Error('CAS write failed');
      }),
    ).rejects.toThrow('CAS write failed');
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    // Newer successful local save clears the hold and uploads immediately because the earlier chapter flush was overdue.
    failBook1 = false;
    await coordinator.recordRelocation(book, pos('b1-ch2-p2', 1, 0.5));
    await vi.waitFor(() => {
      expect(uploadedRevisions).toEqual(['book-2:b2-ch1', 'book-1:b1-ch2-p2']);
    });
    expect(coordinator.isBookHeld(book.id)).toBe(false);

    // Pre-reset held writes are invalidated and dropped if database generation advances.
    failBook1 = true;
    await expect(coordinator.recordRelocation(book, pos('b1-ch3', 2, 0.8))).rejects.toThrow(
      'QuotaExceededError',
    );
    expect(coordinator.isBookHeld(book.id)).toBe(true);

    generation += 1;
    persistedQueue.clear();
    failBook1 = false;
    expect(coordinator.isBookHeld(book.id)).toBe(false);
    await coordinator.retryHeldWrites();
    expect(persistedQueue.size).toBe(0);
  });

  it('skips background sync in flushOnExit when no uploads are pending at exit', async () => {
    const statusGate = deferred<void>();
    const runSync = vi.fn(async () => {});
    let externalQueuedCount = 0;

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async () => {},
      hasUnheldUploads: () => externalQueuedCount > 0,
      onStatusChanged: () => statusGate.promise,
      runSync,
    });

    const exitPromise = coordinator.flushOnExit(book.id);
    await Promise.resolve();
    // Simulate a subsequent external write happening while onStatusChanged is still unwinding.
    externalQueuedCount = 1;
    statusGate.resolve();
    await exitPromise;
    await Promise.resolve();

    expect(runSync).not.toHaveBeenCalled();
  });

  it('serializes and retries local-only books (syncProgress: false) without scheduling network syncs', async () => {
    vi.useFakeTimers();
    const localOnlyBook = { id: 'secondary-epub', syncProgress: false };
    const saved: string[] = [];
    let failOnce = false;
    const runSync = vi.fn(async () => {});

    const coordinator = new ProgressSyncCoordinator({
      saveLocal: async (_book, location) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('Transient local storage busy');
        }
        saved.push(location.cfi);
      },
      hasUnheldUploads: () => false,
      runSync,
    });

    await coordinator.recordRelocation(localOnlyBook, pos('sec-ch1', 0, 0.2));
    expect(coordinator.hasIdleTimer).toBe(false);
    await coordinator.recordRelocation(localOnlyBook, pos('sec-ch2', 1, 0.5));
    expect(runSync).not.toHaveBeenCalled();

    failOnce = true;
    await expect(
      coordinator.recordRelocation(localOnlyBook, pos('sec-ch3', 2, 0.8)),
    ).rejects.toThrow('Transient local storage busy');
    expect(coordinator.isBookHeld(localOnlyBook.id)).toBe(true);
    expect(coordinator.isHeldBookSyncable(localOnlyBook.id)).toBe(false);

    await coordinator.flushOnExit(localOnlyBook.id);
    expect(coordinator.isBookHeld(localOnlyBook.id)).toBe(false);
    expect(saved).toEqual(['sec-ch1', 'sec-ch2', 'sec-ch3']);
    await vi.advanceTimersByTimeAsync(IDLE_SYNC_DELAY_MS * 2);
    expect(runSync).not.toHaveBeenCalled();
  });
});
