// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as database from '../database/database';
import {
  acceptRemoteProgress,
  getPendingSync,
  getReadingState,
  getSyncStatus,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type ServerConfig,
} from '../database/database';
import { KavitaError } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import { cancelProgressFlush, cancelSyncEpoch, flushProgress, pauseSync } from './sync';

const STORAGE_KEY = 'turnleaf_browser_database_v1';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const pendingState = (updatedAt: string, payloadJson: string, revision = 1) => ({
  serverConfig: null,
  books: [{ ...book }],
  readingState: {
    'book-1': {
      cfi: 'cfi',
      xpath: null,
      percentage: payloadJson.includes('2') ? 0.2 : 0.1,
      localUpdatedAt: updatedAt,
      syncedLocalUpdatedAt: null,
      serverUpdatedAt: null,
      pendingSync: true,
    },
  },
  syncQueue: {
    'book-1': {
      bookId: 'book-1',
      serverId: 'server',
      payloadJson,
      attemptCount: 0,
      lastAttemptAt: null,
      lastError: null,
      createdAt: updatedAt,
      updatedAt,
      revision,
    },
  },
  preferences: {},
});

beforeEach(() => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  localStorage.clear();
});

afterEach(() => {
  cancelSyncEpoch('server');
  cancelSyncEpoch('other');
  cancelSyncEpoch('primary');
  cancelSyncEpoch('primary-test');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const book = {
  id: 'book-1',
  serverId: 'server',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 1,
  title: 'Book',
  author: null,
  series: null,
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 10,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

it('keeps and uploads a newer local relocation when an older upload completes', async () => {
  vi.useFakeTimers();
  const updatedAt = '2026-09-07T00:00:00.000Z';
  vi.setSystemTime(new Date(updatedAt));
  let resolveUploaded!: () => void;
  const uploaded = new Promise<void>((resolve) => {
    resolveUploaded = resolve;
  });
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const first = pendingState(updatedAt, '{"pageNum":1}');
  localStorage.setItem(STORAGE_KEY, JSON.stringify(first));

  const saveProgress = vi
    .fn()
    .mockImplementationOnce(async () => {
      resolveStarted();
      return uploaded;
    })
    .mockResolvedValue(undefined);
  const flush = flushProgress({ saveProgress } as never, 'server');
  await started;

  await saveLocalProgress(book, 'cfi-b', 'xpath-b', 0.2);
  resolveUploaded();
  await flush;

  expect(saveProgress).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ pageNum: 20, bookScrollId: 'xpath-b' }),
    expect.any(AbortSignal),
  );
  const acknowledged = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof first;
  expect(acknowledged.syncQueue['book-1']).toBeUndefined();
  expect(acknowledged.readingState['book-1']).toMatchObject({
    pendingSync: false,
    syncedLocalUpdatedAt: updatedAt,
  });
});

it('continues syncing later items when an earlier item fails', async () => {
  type PendingFixture = ReturnType<typeof pendingState>;
  type ExpandableFixture = Omit<PendingFixture, 'readingState' | 'syncQueue'> & {
    readingState: Record<string, PendingFixture['readingState']['book-1']>;
    syncQueue: Record<string, PendingFixture['syncQueue']['book-1']>;
  };
  const state = pendingState('2026-09-07T00:00:00.000Z', '{"pageNum":1}') as ExpandableFixture;
  state.books.push({ ...book, id: 'book-2' });
  state.readingState['book-2'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-07T00:00:01.000Z',
  };
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'server',
    payloadJson: '{"pageNum":2}',
    createdAt: '2026-09-07T00:00:01.000Z',
    updatedAt: '2026-09-07T00:00:01.000Z',
    revision: 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  const saveProgress = vi
    .fn()
    .mockRejectedValueOnce(new Error('first item failed'))
    .mockResolvedValueOnce(undefined);

  await expect(flushProgress({ saveProgress } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  expect(saveProgress).toHaveBeenCalledTimes(2);

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(saved.syncQueue['book-1']?.lastError).toBe('first item failed');
  expect(saved.syncQueue['book-2']).toBeUndefined();
  expect(saved.readingState['book-2']?.pendingSync).toBe(false);
});

it('runs independent server queues without sharing an in-flight flush promise', async () => {
  type QueueFixture = ReturnType<typeof pendingState>;
  const state = pendingState('2026-09-07T00:00:00.000Z', '{"pageNum":1}') as Omit<
    QueueFixture,
    'syncQueue'
  > & {
    syncQueue: Record<string, QueueFixture['syncQueue']['book-1']>;
  };
  state.books.push({ ...book, id: 'book-2', serverId: 'other' });
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'other',
    payloadJson: '{"pageNum":2}',
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstSave = vi.fn(() => firstBlocked);
  const secondSave = vi.fn().mockResolvedValue(undefined);

  const firstFlush = flushProgress({ saveProgress: firstSave } as never, 'server');
  const secondFlush = flushProgress({ saveProgress: secondSave } as never, 'other');
  await secondFlush;

  expect(firstSave).toHaveBeenCalledOnce();
  expect(secondSave).toHaveBeenCalledOnce();
  releaseFirst();
  await firstFlush;
});

it('allows a manual retry after an authorization failure', async () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T00:00:00.000Z', '{"pageNum":1}')),
  );
  const saveProgress = vi
    .fn()
    .mockRejectedValueOnce(new Error('Kavita rejected this auth key.'))
    .mockResolvedValueOnce(undefined);
  const client = { saveProgress } as never;

  await expect(flushProgress(client, 'server')).rejects.toThrow('1 reading progress item failed');
  await expect(flushProgress(client, 'server')).resolves.toBeUndefined();

  expect(saveProgress).toHaveBeenCalledTimes(2);
});

it('aborts a stalled upload and syncs via the new client when the client instance changes', async () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T01:00:00.000Z', '{"pageNum":3}')),
  );

  let stalledSignal: AbortSignal | undefined;
  let resolveStalledStarted!: () => void;
  const stalledStarted = new Promise<void>((resolve) => {
    resolveStalledStarted = resolve;
  });
  const oldSave = vi.fn((_progress: unknown, signal?: AbortSignal) => {
    stalledSignal = signal;
    resolveStalledStarted();
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  const newSave = vi.fn().mockResolvedValue(undefined);

  const staleFlush = flushProgress({ saveProgress: oldSave } as never, 'primary-test');
  // Re-populate under primary-test serverId to mirror preserved primary server ID.
  const state = pendingState('2026-09-07T01:00:00.000Z', '{"pageNum":3}');
  state.books[0]!.serverId = 'primary-test';
  state.syncQueue['book-1'].serverId = 'primary-test';
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  // Start stalled upload on oldClient, then replace with newClient on the same serverId.
  await staleFlush;
  const activeStale = flushProgress({ saveProgress: oldSave } as never, 'primary-test');
  await stalledStarted;
  expect(stalledSignal?.aborted).toBe(false);

  const nextFlush = flushProgress({ saveProgress: newSave } as never, 'primary-test');
  expect(stalledSignal?.aborted).toBe(true);

  await Promise.all([activeStale, nextFlush]);

  expect(newSave).toHaveBeenCalledOnce();
  expect(newSave).toHaveBeenCalledWith(
    expect.objectContaining({ pageNum: 3 }),
    expect.any(AbortSignal),
  );
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(saved.syncQueue['book-1']).toBeUndefined();
  expect(saved.readingState['book-1']?.pendingSync).toBe(false);
});

it('never increments retry counts on caller cancellation while recording timeouts', async () => {
  const updatedAt = '2026-09-07T02:00:00.000Z';
  localStorage.setItem(STORAGE_KEY, JSON.stringify(pendingState(updatedAt, '{"pageNum":4}')));

  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const cancellableSave = vi.fn((_progress: unknown, signal?: AbortSignal) => {
    resolveStarted();
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });

  const cancelledFlush = flushProgress({ saveProgress: cancellableSave } as never, 'server');
  await started;
  cancelProgressFlush('server');
  await expect(cancelledFlush).resolves.toBeUndefined();

  const afterCancel = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(afterCancel.syncQueue['book-1']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });

  const timedOutSave = vi.fn().mockRejectedValueOnce(new Error('Kavita did not respond in time.'));
  await expect(flushProgress({ saveProgress: timedOutSave } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );

  const afterTimeout = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(afterTimeout.syncQueue['book-1']).toMatchObject({
    attemptCount: 1,
    lastError: 'Kavita did not respond in time.',
  });
});

it('isolates SQLITE_BUSY during confirmSync and confirms locally on retry without duplicate uploads', async () => {
  type PendingFixture = ReturnType<typeof pendingState>;
  type ExpandableFixture = Omit<PendingFixture, 'readingState' | 'syncQueue'> & {
    readingState: Record<string, PendingFixture['readingState']['book-1']>;
    syncQueue: Record<string, PendingFixture['syncQueue']['book-1']>;
  };
  const state = pendingState('2026-09-07T03:00:00.000Z', '{"pageNum":5}') as ExpandableFixture;
  state.books.push({ ...book, id: 'book-2' });
  state.readingState['book-2'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-07T03:00:01.000Z',
  };
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'server',
    payloadJson: '{"pageNum":6}',
    createdAt: '2026-09-07T03:00:01.000Z',
    updatedAt: '2026-09-07T03:00:01.000Z',
    revision: 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  const realConfirm = database.confirmSync;
  const confirmSpy = vi
    .spyOn(database, 'confirmSync')
    .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
    .mockImplementation(realConfirm);
  const markFailureSpy = vi.spyOn(database, 'markSyncFailure');
  const saveProgress = vi.fn().mockResolvedValue(undefined);

  await expect(flushProgress({ saveProgress } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );

  expect(saveProgress).toHaveBeenCalledTimes(2);
  expect(markFailureSpy).not.toHaveBeenCalled();

  const afterBusy = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(afterBusy.syncQueue['book-1']?.attemptCount).toBe(0);
  expect(afterBusy.syncQueue['book-1']?.lastError).toBeNull();
  expect(afterBusy.syncQueue['book-2']).toBeUndefined();
  expect(afterBusy.readingState['book-2']?.pendingSync).toBe(false);

  // Retry confirms book-1 locally from memory without sending a duplicate saveProgress request.
  await expect(flushProgress({ saveProgress } as never, 'server')).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(2);
  expect(confirmSpy).toHaveBeenCalledTimes(3);

  const afterRetry = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(afterRetry.syncQueue['book-1']).toBeUndefined();
  expect(afterRetry.readingState['book-1']?.pendingSync).toBe(false);
});

it('continues syncing remaining books when markSyncFailure throws SQLITE_BUSY', async () => {
  type PendingFixture = ReturnType<typeof pendingState>;
  type ExpandableFixture = Omit<PendingFixture, 'readingState' | 'syncQueue'> & {
    readingState: Record<string, PendingFixture['readingState']['book-1']>;
    syncQueue: Record<string, PendingFixture['syncQueue']['book-1']>;
  };
  const state = pendingState('2026-09-07T04:00:00.000Z', '{"pageNum":7}') as ExpandableFixture;
  state.books.push({ ...book, id: 'book-2' });
  state.readingState['book-2'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-07T04:00:01.000Z',
  };
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'server',
    payloadJson: '{"pageNum":8}',
    createdAt: '2026-09-07T04:00:01.000Z',
    updatedAt: '2026-09-07T04:00:01.000Z',
    revision: 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  vi.spyOn(database, 'markSyncFailure').mockRejectedValueOnce(
    new Error('SQLITE_BUSY: database is locked'),
  );
  const saveProgress = vi
    .fn()
    .mockRejectedValueOnce(new Error('network error'))
    .mockResolvedValueOnce(undefined);

  await expect(flushProgress({ saveProgress } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );

  expect(saveProgress).toHaveBeenCalledTimes(2);
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(saved.syncQueue['book-1']).toBeDefined();
  expect(saved.syncQueue['book-2']).toBeUndefined();
  expect(saved.readingState['book-2']?.pendingSync).toBe(false);
});

it('uses caller-local cancellation when two callers share a flush and only one aborts', async () => {
  // Case 1: joining caller aborts while initiating caller continues awaiting.
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T05:00:00.000Z', '{"pageNum":12}')),
  );

  let uploadSignal1: AbortSignal | undefined;
  let resolveUpload1!: () => void;
  let startedUpload1!: () => void;
  const uploadStarted1 = new Promise<void>((resolve) => {
    startedUpload1 = resolve;
  });
  const saveProgress1 = vi.fn((_payload: unknown, signal?: AbortSignal) => {
    uploadSignal1 = signal;
    startedUpload1();
    return new Promise<void>((resolve, reject) => {
      resolveUpload1 = resolve;
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  const sharedClient1 = { saveProgress: saveProgress1 } as never;

  const callerA = new AbortController();
  const callerB = new AbortController();
  const flushA = flushProgress(sharedClient1, 'server', callerA.signal);
  const flushB = flushProgress(sharedClient1, 'server', callerB.signal);
  await uploadStarted1;

  callerB.abort();
  await expect(flushB).resolves.toBeUndefined();
  expect(uploadSignal1?.aborted).toBe(false);

  resolveUpload1();
  await expect(flushA).resolves.toBeUndefined();

  const afterJoinerAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(afterJoinerAbort.syncQueue['book-1']).toBeUndefined();
  expect(afterJoinerAbort.readingState['book-1']?.pendingSync).toBe(false);

  // Case 2: initiating caller aborts while joining caller continues awaiting.
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T05:05:00.000Z', '{"pageNum":15}')),
  );

  let uploadSignal2: AbortSignal | undefined;
  let resolveUpload2!: () => void;
  let startedUpload2!: () => void;
  const uploadStarted2 = new Promise<void>((resolve) => {
    startedUpload2 = resolve;
  });
  const saveProgress2 = vi.fn((_payload: unknown, signal?: AbortSignal) => {
    uploadSignal2 = signal;
    startedUpload2();
    return new Promise<void>((resolve, reject) => {
      resolveUpload2 = resolve;
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  const sharedClient2 = { saveProgress: saveProgress2 } as never;

  const initiator = new AbortController();
  const joiner = new AbortController();
  const initiatorFlush = flushProgress(sharedClient2, 'server', initiator.signal);
  const joinerFlush = flushProgress(sharedClient2, 'server', joiner.signal);
  await uploadStarted2;

  initiator.abort();
  await expect(initiatorFlush).resolves.toBeUndefined();
  expect(uploadSignal2?.aborted).toBe(false);

  resolveUpload2();
  await expect(joinerFlush).resolves.toBeUndefined();

  const afterInitiatorAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(afterInitiatorAbort.syncQueue['book-1']).toBeUndefined();
  expect(afterInitiatorAbort.readingState['book-1']?.pendingSync).toBe(false);

  // Case 3: when every subscribed caller aborts, the underlying upload controller aborts.
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T05:10:00.000Z', '{"pageNum":18}')),
  );
  let uploadSignal3: AbortSignal | undefined;
  let startedUpload3!: () => void;
  const uploadStarted3 = new Promise<void>((resolve) => {
    startedUpload3 = resolve;
  });
  const saveProgress3 = vi.fn((_payload: unknown, signal?: AbortSignal) => {
    uploadSignal3 = signal;
    startedUpload3();
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  const sharedClient3 = { saveProgress: saveProgress3 } as never;
  const c1 = new AbortController();
  const c2 = new AbortController();
  const f1 = flushProgress(sharedClient3, 'server', c1.signal);
  const f2 = flushProgress(sharedClient3, 'server', c2.signal);
  await uploadStarted3;
  c1.abort();
  expect(uploadSignal3?.aborted).toBe(false);
  c2.abort();
  expect(uploadSignal3?.aborted).toBe(true);
  await Promise.all([f1, f2]);
});

it('suppresses duplicate uploads after an app restart when confirmSync previously failed', async () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T06:00:00.000Z', '{"pageNum":22}')),
  );

  vi.spyOn(database, 'confirmSync').mockRejectedValueOnce(
    new Error('SQLITE_BUSY: database is locked'),
  );
  const saveProgressBeforeRestart = vi.fn().mockResolvedValue(undefined);

  await expect(
    flushProgress({ saveProgress: saveProgressBeforeRestart } as never, 'server'),
  ).rejects.toThrow('1 reading progress item failed to sync.');
  expect(saveProgressBeforeRestart).toHaveBeenCalledOnce();
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).not.toBeNull();

  // Simulate full app restart: reload modules while retaining persistent storage.
  vi.restoreAllMocks();
  vi.resetModules();
  const restartedSync = await import('./sync');
  const saveProgressAfterRestart = vi.fn().mockResolvedValue(undefined);

  await expect(
    restartedSync.flushProgress({ saveProgress: saveProgressAfterRestart } as never, 'server'),
  ).resolves.toBeUndefined();
  expect(saveProgressAfterRestart).not.toHaveBeenCalled();
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();

  const confirmed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(confirmed.syncQueue['book-1']).toBeUndefined();
  expect(confirmed.readingState['book-1']?.pendingSync).toBe(false);

  // If newer local progress is saved after an unconfirmed upload before restart, the newer revision uploads.
  const restartedDb = await import('../database/database');
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T06:05:00.000Z', '{"pageNum":24}', 1)),
  );
  vi.spyOn(restartedDb, 'confirmSync').mockRejectedValueOnce(
    new Error('SQLITE_BUSY: database is locked'),
  );
  const firstAttempt = vi.fn().mockResolvedValue(undefined);
  await expect(
    restartedSync.flushProgress({ saveProgress: firstAttempt } as never, 'server'),
  ).rejects.toThrow('1 reading progress item failed to sync.');
  vi.restoreAllMocks();

  await restartedDb.saveLocalProgress(book, 'cfi-newer', 'xpath-newer', 0.35);
  vi.resetModules();
  const thirdSync = await import('./sync');
  const uploadNewer = vi.fn().mockResolvedValue(undefined);
  await expect(
    thirdSync.flushProgress({ saveProgress: uploadNewer } as never, 'server'),
  ).resolves.toBeUndefined();
  expect(uploadNewer).toHaveBeenCalledOnce();
  expect(uploadNewer).toHaveBeenCalledWith(
    expect.objectContaining({ pageNum: 35, bookScrollId: 'xpath-newer' }),
    expect.any(AbortSignal),
  );
});

it('clears stale unconfirmed-upload journal entries when reconcileBooks remaps book IDs and uploads to the new chapter', async () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(
      pendingState(
        '2026-09-07T07:00:00.000Z',
        JSON.stringify({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 1,
          pageNum: 30,
          bookScrollId: 'xpath-before-remap',
        }),
      ),
    ),
  );

  vi.spyOn(database, 'confirmSync').mockRejectedValueOnce(
    new Error('SQLITE_BUSY: database is locked'),
  );
  const saveBeforeRemap = vi.fn().mockResolvedValue(undefined);
  await expect(flushProgress({ saveProgress: saveBeforeRemap } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  vi.restoreAllMocks();
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toContain('book-1');

  const remappedBook = {
    ...book,
    id: 'book-2',
    seriesId: 2,
    volumeId: 20,
    chapterId: 200,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none' as const,
    fileSize: null,
  };
  const remapped = await database.reconcileBooks('server', [remappedBook]);
  expect(remapped.get('book-1')).toBe('book-2');
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();

  const saveAfterRemap = vi.fn().mockResolvedValue(undefined);
  await expect(
    flushProgress({ saveProgress: saveAfterRemap } as never, 'server'),
  ).resolves.toBeUndefined();
  expect(saveAfterRemap).toHaveBeenCalledOnce();
  expect(saveAfterRemap).toHaveBeenCalledWith(
    expect.objectContaining({
      seriesId: 2,
      volumeId: 20,
      chapterId: 200,
      pageNum: 30,
      bookScrollId: 'xpath-before-remap',
    }),
    expect.any(AbortSignal),
  );
});

it('stops flushing at a transport denial without counting skipped items as upload failures', async () => {
  type PendingFixture = ReturnType<typeof pendingState>;
  type ExpandableFixture = Omit<PendingFixture, 'readingState' | 'syncQueue'> & {
    readingState: Record<string, PendingFixture['readingState']['book-1']>;
    syncQueue: Record<string, PendingFixture['syncQueue']['book-1']>;
  };
  const state = pendingState('2026-09-07T00:00:00.000Z', '{"pageNum":1}') as ExpandableFixture;
  state.books.push({ ...book, id: 'book-2' }, { ...book, id: 'book-3' });
  state.readingState['book-2'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-07T00:00:01.000Z',
  };
  state.readingState['book-3'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-07T00:00:02.000Z',
  };
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'server',
    payloadJson: '{"pageNum":2}',
    createdAt: '2026-09-07T00:00:01.000Z',
    updatedAt: '2026-09-07T00:00:01.000Z',
    revision: 1,
  };
  state.syncQueue['book-3'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-3',
    serverId: 'server',
    payloadJson: '{"pageNum":3}',
    createdAt: '2026-09-07T00:00:02.000Z',
    updatedAt: '2026-09-07T00:00:02.000Z',
    revision: 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  const saveProgress = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new KavitaError('No network connection.', 'network', undefined, true));

  await expect(flushProgress({ saveProgress } as never, 'server')).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(2);

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ExpandableFixture;
  expect(saved.syncQueue['book-1']).toBeUndefined();
  expect(saved.syncQueue['book-2']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });
  expect(saved.syncQueue['book-3']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });
});

it('does not confirm an interrupted intent from differing clock-skewed or newer remote progress', async () => {
  const payloadJson = JSON.stringify({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 20,
    bookScrollId: '//body/p[20]',
  });
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T10:00:00.000Z', payloadJson)),
  );

  // Persist an interrupted intent from a failed upload attempt at 10:00Z.
  const initialSave = vi.fn().mockRejectedValueOnce(new Error('network timeout'));
  await expect(flushProgress({ saveProgress: initialSave } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toContain('"status":"intent"');

  // Case 1: Clock skew where an older remote location carries a future timestamp.
  const getSkewedRemote = vi.fn().mockResolvedValue({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 5,
    bookScrollId: '//body/p[5]',
    lastModifiedUtc: '2026-09-07T12:00:00.000Z',
  });
  const saveBlocked = vi.fn().mockRejectedValueOnce(new Error('still offline'));
  await expect(
    flushProgress({ getProgress: getSkewedRemote, saveProgress: saveBlocked } as never, 'server'),
  ).rejects.toThrow('1 reading progress item failed to sync.');
  expect(saveBlocked).toHaveBeenCalledOnce();

  // Case 2: Genuine newer remote update from another device must also leave pendingSync intact until resolved.
  const getNewerRemote = vi.fn().mockResolvedValue({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-07T10:05:00.000Z',
  });
  const saveBlockedAgain = vi.fn().mockRejectedValueOnce(new Error('still offline'));
  await expect(
    flushProgress(
      { getProgress: getNewerRemote, saveProgress: saveBlockedAgain } as never,
      'server',
    ),
  ).rejects.toThrow('1 reading progress item failed to sync.');
  expect(saveBlockedAgain).toHaveBeenCalledOnce();

  const stillPending = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(stillPending.syncQueue['book-1']).toBeDefined();
  expect(stillPending.readingState['book-1']?.pendingSync).toBe(true);

  // When an outbound flush later succeeds (e.g. choosing local), the local payload uploads cleanly.
  const saveConfirmed = vi.fn().mockResolvedValueOnce(undefined);
  await expect(
    flushProgress({ getProgress: getNewerRemote, saveProgress: saveConfirmed } as never, 'server'),
  ).resolves.toBeUndefined();
  expect(saveConfirmed).toHaveBeenCalledWith(
    expect.objectContaining({ pageNum: 20, bookScrollId: '//body/p[20]' }),
    expect.any(AbortSignal),
  );
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();
});

it.each(['reset', 'removeServer'] as const)(
  'guards late POST settlement across %s without recreating journal or replacement state',
  async (teardownKind) => {
    const serverConfig: database.ServerConfig = {
      id: 'server',
      displayName: 'Test Server',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-09-07T00:00:00.000Z',
    };
    const state = {
      ...pendingState('2026-09-07T08:00:00.000Z', '{"pageNum":14}'),
      serverConfig,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

    let resolveHeldSave!: () => void;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const saveProgress = vi.fn(() => {
      notifyStarted();
      return new Promise<void>((resolve) => {
        resolveHeldSave = resolve;
      });
    });

    const activeFlush = flushProgress({ saveProgress } as never, 'server');
    await started;
    expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).not.toBeNull();

    if (teardownKind === 'reset') {
      await database.resetLocalDatabase();
    } else {
      await database.removeServer('server');
    }
    expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();

    // Seed replacement server/book data under the same IDs before the held POST resolves.
    await database.saveServer(serverConfig);
    await database.reconcileBooks('server', [book]);
    await database.saveLocalProgress(book, 'cfi-replacement', 'xpath-replacement', 0.65);

    resolveHeldSave();
    await expect(activeFlush).resolves.toBeUndefined();

    expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();
    expect(await database.getPendingSync('server')).toHaveLength(1);
    expect(await database.getReadingState('book-1')).toMatchObject({
      cfi: 'cfi-replacement',
      xpath: 'xpath-replacement',
      pendingSync: true,
    });
  },
);

it('pauses mid-flush on disconnect without offline requests or marking remaining books failed', async () => {
  const primaryServer: ServerConfig = {
    id: 'primary',
    displayName: 'Books',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred-primary',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  const book1 = { ...book, id: 'primary:1:1', serverId: 'primary', chapterId: 1 };
  const book2 = { ...book, id: 'primary:1:2', serverId: 'primary', chapterId: 2 };
  const book3 = { ...book, id: 'primary:1:3', serverId: 'primary', chapterId: 3 };
  await saveServer(primaryServer);
  await reconcileBooks('primary', [book1, book2, book3]);
  await saveLocalProgress(book1, 'cfi-1', '/p[1]', 0.1);
  await saveLocalProgress(book2, 'cfi-2', '/p[2]', 0.2);
  await saveLocalProgress(book3, 'cfi-3', '/p[3]', 0.3);

  let releaseSecond!: (error?: Error) => void;
  const saveProgress = vi.fn();
  const secondUploadStarted = new Promise<void>((resolve) => {
    const secondGate = new Promise<void>((res, rej) => {
      releaseSecond = (error?: Error) => (error ? rej(error) : res());
    });
    saveProgress
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        resolve();
        return secondGate;
      })
      .mockResolvedValue(undefined);
  });

  let stopReason: string | null = null;
  const flush = flushProgress({ saveProgress } as never, 'primary', {
    credentialRef: primaryServer.credentialRef,
    onStop: (reason) => {
      stopReason = reason;
    },
  });

  await secondUploadStarted;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  pauseSync('primary');
  releaseSecond(new Error('network dropped'));

  await expect(flush).resolves.toBeUndefined();
  expect(stopReason).toBe('paused');
  expect(saveProgress).toHaveBeenCalledTimes(2);
  await expect(getPendingSync('primary')).resolves.toMatchObject([
    { bookId: book2.id },
    { bookId: book3.id },
  ]);
  await expect(getSyncStatus('primary')).resolves.toMatchObject({
    pendingCount: 2,
    failedCount: 0,
    lastError: null,
  });
});

it('waits for an in-flight primary POST to settle before running a replacement epoch so remote retains newer progress', async () => {
  const oldServer: ServerConfig = {
    id: 'primary',
    displayName: 'Books',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred-old',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  const primaryBook = { ...book, id: 'primary:1:10', serverId: 'primary', chapterId: 10 };
  await saveServer(oldServer);
  await reconcileBooks('primary', [primaryBook]);
  await saveLocalProgress(primaryBook, 'cfi-old', '/p[20]', 0.2);

  let remoteProgress: KavitaProgress | null = null;
  let oldStartedResolve!: () => void;
  const oldStarted = new Promise<void>((resolve) => {
    oldStartedResolve = resolve;
  });
  let finishOld!: (error?: Error) => void;
  const oldBlocked = new Promise<void>((resolve, reject) => {
    finishOld = (error?: Error) => (error ? reject(error) : resolve());
  });

  const oldSaveProgress = vi.fn(async (progress: KavitaProgress) => {
    oldStartedResolve();
    await oldBlocked;
    remoteProgress = progress;
  });
  const newSaveProgress = vi.fn(async (progress: KavitaProgress) => {
    remoteProgress = progress;
  });

  let oldStoppedReason: string | null = null;
  const oldFlush = flushProgress({ saveProgress: oldSaveProgress } as never, 'primary', {
    credentialRef: oldServer.credentialRef,
    onStop: (reason) => {
      oldStoppedReason = reason;
    },
  });
  await oldStarted;

  // Reader advances locally while the old POST (page 20) is still in flight, then credentials rotate
  await saveLocalProgress(primaryBook, 'cfi-newer', '/p[65]', 0.65);
  cancelSyncEpoch('primary');
  const newServer: ServerConfig = {
    ...oldServer,
    credentialRef: 'cred-new',
    lastConnectedAt: '2026-09-07T00:01:00.000Z',
  };
  await saveServer(newServer);

  const newFlush = flushProgress({ saveProgress: newSaveProgress } as never, 'primary', {
    credentialRef: newServer.credentialRef,
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(newSaveProgress).not.toHaveBeenCalled();

  // Even when the old POST settles late on the server (writing page 20), the replacement epoch
  // runs strictly afterwards so the remote server retains the newer progress (page 65).
  finishOld();
  await expect(oldFlush).resolves.toBeUndefined();
  await expect(newFlush).resolves.toBeUndefined();

  expect(oldStoppedReason).toBe('canceled');
  expect(newSaveProgress).toHaveBeenCalledOnce();
  expect(remoteProgress).toMatchObject({ chapterId: 10, pageNum: 65, bookScrollId: '/p[65]' });
  await expect(getPendingSync('primary')).resolves.toEqual([]);
  await expect(getSyncStatus('primary')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
  });
  await expect(getReadingState(primaryBook.id)).resolves.toMatchObject({
    pendingSync: false,
  });

  // Also verify direct replacement without cancelSyncEpoch when old POST rejects with 401
  await saveLocalProgress(primaryBook, 'cfi-direct-old', '/p[30]', 0.3);
  let secondOldStartedResolve!: () => void;
  const secondOldStarted = new Promise<void>((resolve) => {
    secondOldStartedResolve = resolve;
  });
  let finishSecondOld!: (error?: Error) => void;
  const secondOldBlocked = new Promise<void>((resolve, reject) => {
    finishSecondOld = (error?: Error) => (error ? reject(error) : resolve());
  });
  const secondOldSave = vi.fn(async () => {
    secondOldStartedResolve();
    return secondOldBlocked;
  });
  const secondOldFlush = flushProgress({ saveProgress: secondOldSave } as never, 'primary', {
    credentialRef: newServer.credentialRef,
  });
  await secondOldStarted;

  await saveLocalProgress(primaryBook, 'cfi-direct-newer', '/p[75]', 0.75);
  const rotatedServer: ServerConfig = { ...newServer, credentialRef: 'cred-rotated-2' };
  await saveServer(rotatedServer);
  newSaveProgress.mockClear();

  const secondNewFlush = flushProgress({ saveProgress: newSaveProgress } as never, 'primary', {
    credentialRef: rotatedServer.credentialRef,
  });
  await Promise.resolve();
  expect(newSaveProgress).not.toHaveBeenCalled();

  finishSecondOld(new Error('Kavita rejected this auth key.'));
  await expect(secondOldFlush).resolves.toBeUndefined();
  await expect(secondNewFlush).resolves.toBeUndefined();

  expect(newSaveProgress).toHaveBeenCalledOnce();
  expect(remoteProgress).toMatchObject({ chapterId: 10, pageNum: 75, bookScrollId: '/p[75]' });
  await expect(getSyncStatus('primary')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
  });
});

it('clears prior book failures when a newer revision confirms or leaves the queue', async () => {
  const serverConfig: ServerConfig = {
    id: 'server',
    displayName: 'Books',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  const secondBook = { ...book, id: 'book-2', chapterId: 2 };
  await saveServer(serverConfig);
  await reconcileBooks('server', [book, secondBook]);
  await saveLocalProgress(book, 'cfi-1', '/p[1]', 0.1);
  await saveLocalProgress(secondBook, 'cfi-2', '/p[2]', 0.2);

  let secondStartedResolve!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    secondStartedResolve = resolve;
  });
  let finishSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });

  const saveProgress = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary server error'))
    .mockImplementationOnce(async () => {
      secondStartedResolve();
      return secondGate;
    })
    .mockResolvedValueOnce(undefined);

  const flush = flushProgress({ saveProgress } as never, 'server', {
    credentialRef: serverConfig.credentialRef,
  });
  await secondStarted;

  // Reader turns to a newer page on book-1 while book-2 is finishing
  await saveLocalProgress(book, 'cfi-1-newer', '/p[3]', 0.3);
  finishSecond();

  await expect(flush).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(3);
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
  });

  // Also verify clearing when a failed revision leaves the queue via acceptRemoteProgress
  await saveLocalProgress(book, 'cfi-conflict', '/p[4]', 0.4);
  await saveLocalProgress(secondBook, 'cfi-second-2', '/p[5]', 0.5);
  const failedState = (await getReadingState(book.id))!;

  let secondRunStartedResolve!: () => void;
  const secondRunStarted = new Promise<void>((resolve) => {
    secondRunStartedResolve = resolve;
  });
  let finishSecondRun!: () => void;
  const secondRunGate = new Promise<void>((resolve) => {
    finishSecondRun = resolve;
  });

  saveProgress.mockReset();
  saveProgress
    .mockRejectedValueOnce(new Error('temporary server error'))
    .mockImplementationOnce(async () => {
      secondRunStartedResolve();
      return secondRunGate;
    });

  const secondFlush = flushProgress({ saveProgress } as never, 'server', {
    credentialRef: serverConfig.credentialRef,
  });
  await secondRunStarted;

  await acceptRemoteProgress(
    book,
    {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 60,
      bookScrollId: '/p[60]',
      lastModifiedUtc: '2026-09-07T00:05:00.000Z',
    },
    failedState.syncRevision!,
    failedState.localUpdatedAt,
  );
  finishSecondRun();

  await expect(secondFlush).resolves.toBeUndefined();
  await expect(getPendingSync('server')).resolves.toEqual([]);
});

it('skips rows adopted or removed while an earlier upload is in flight so remote retains newer progress', async () => {
  const serverConfig: ServerConfig = {
    id: 'server',
    displayName: 'Books',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  const adoptedBook = { ...book, id: 'book-2', chapterId: 2 };
  const removedBook = { ...book, id: 'book-3', chapterId: 3 };
  await saveServer(serverConfig);
  await reconcileBooks('server', [book, adoptedBook, removedBook]);
  await saveLocalProgress(book, 'cfi-1', '/p[10]', 0.1);
  await saveLocalProgress(adoptedBook, 'cfi-2-stale', '/p[15]', 0.15);
  await saveLocalProgress(removedBook, 'cfi-3-stale', '/p[25]', 0.25);

  const adoptedInitialState = (await getReadingState(adoptedBook.id))!;

  // Remote server already holds newer progress on chapters 2 and 3
  const remoteProgressByChapter = new Map<number, KavitaProgress>([
    [
      2,
      {
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 2,
        pageNum: 80,
        bookScrollId: '/p[80]',
        lastModifiedUtc: '2026-09-07T00:10:00.000Z',
      },
    ],
    [
      3,
      {
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 3,
        pageNum: 90,
        bookScrollId: '/p[90]',
        lastModifiedUtc: '2026-09-07T00:10:00.000Z',
      },
    ],
  ]);

  let firstStartedResolve!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstStartedResolve = resolve;
  });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });

  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    if (progress.chapterId === 1) {
      firstStartedResolve();
      await firstGate;
    }
    remoteProgressByChapter.set(progress.chapterId, progress);
  });

  const flush = flushProgress({ saveProgress } as never, 'server', {
    credentialRef: serverConfig.credentialRef,
  });
  await firstStarted;

  // While book-1 is uploading, user adopts newer remote progress on book-2 and catalog refresh removes book-3
  await expect(
    acceptRemoteProgress(
      adoptedBook,
      remoteProgressByChapter.get(2)!,
      adoptedInitialState.syncRevision!,
      adoptedInitialState.localUpdatedAt,
    ),
  ).resolves.toBe(true);
  await reconcileBooks('server', [book, adoptedBook]);

  finishFirst();
  await expect(flush).resolves.toBeUndefined();

  expect(saveProgress).toHaveBeenCalledTimes(1);
  expect(remoteProgressByChapter.get(1)?.pageNum).toBe(10);
  expect(remoteProgressByChapter.get(2)).toMatchObject({ pageNum: 80, bookScrollId: '/p[80]' });
  expect(remoteProgressByChapter.get(3)).toMatchObject({ pageNum: 90, bookScrollId: '/p[90]' });
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getReadingState(adoptedBook.id)).resolves.toMatchObject({
    pendingSync: false,
    xpath: '/p[80]',
  });
});
