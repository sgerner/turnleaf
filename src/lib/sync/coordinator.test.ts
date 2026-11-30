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
});
