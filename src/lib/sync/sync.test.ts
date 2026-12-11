// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as database from '../database/database';
import { saveLocalProgress } from '../database/database';
import { KavitaError } from '../kavita/client';
import { cancelProgressFlush, flushProgress } from './sync';
import * as unconfirmedUploads from './unconfirmed-uploads';

const STORAGE_KEY = 'turnleaf_browser_database_v1';

function readStoredSyncState<T>(): T {
  return JSON.parse(
    localStorage.getItem(database.BROWSER_READING_STATE_STORAGE_KEY) ??
      localStorage.getItem(STORAGE_KEY) ??
      '{}',
  ) as T;
}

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
    if (key === STORAGE_KEY) {
      this.values.delete(database.BROWSER_BOOKS_STORAGE_KEY);
      this.values.delete(database.BROWSER_FINGERPRINTS_STORAGE_KEY);
      this.values.delete(database.BROWSER_SHELVES_STORAGE_KEY);
      this.values.delete(database.BROWSER_READING_STATE_STORAGE_KEY);
    }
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
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  localStorage.clear();
});

afterEach(() => {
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
  const acknowledged = readStoredSyncState<typeof first>();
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

  const saved = readStoredSyncState<typeof state>();
  expect(saved.syncQueue['book-1']?.lastError).toBe('first item failed');
  expect(saved.syncQueue['book-2']).toBeUndefined();
  expect(saved.readingState['book-2']?.pendingSync).toBe(false);
});

it('runs independent server queues without sharing an in-flight flush promise', async () => {
  type QueueFixture = ReturnType<typeof pendingState>;
  const state = pendingState('2026-09-07T00:00:00.000Z', '{"pageNum":1}') as Omit<
    QueueFixture,
    'readingState' | 'syncQueue'
  > & {
    readingState: Record<string, QueueFixture['readingState']['book-1']>;
    syncQueue: Record<string, QueueFixture['syncQueue']['book-1']>;
  };
  state.books.push({ ...book, id: 'book-2', serverId: 'other' });
  state.readingState['book-2'] = { ...state.readingState['book-1']! };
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
  const saved = readStoredSyncState<typeof state>();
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

  const afterCancel = readStoredSyncState<ReturnType<typeof pendingState>>();
  expect(afterCancel.syncQueue['book-1']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });

  const timedOutSave = vi.fn().mockRejectedValueOnce(new Error('Kavita did not respond in time.'));
  await expect(flushProgress({ saveProgress: timedOutSave } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );

  const afterTimeout = readStoredSyncState<ReturnType<typeof pendingState>>();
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

  const afterBusy = readStoredSyncState<typeof state>();
  expect(afterBusy.syncQueue['book-1']?.attemptCount).toBe(0);
  expect(afterBusy.syncQueue['book-1']?.lastError).toBeNull();
  expect(afterBusy.syncQueue['book-2']).toBeUndefined();
  expect(afterBusy.readingState['book-2']?.pendingSync).toBe(false);

  // Retry confirms book-1 locally from memory without sending a duplicate saveProgress request.
  await expect(flushProgress({ saveProgress } as never, 'server')).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(2);
  expect(confirmSpy).toHaveBeenCalledTimes(3);

  const afterRetry = readStoredSyncState<typeof state>();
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
  const saved = readStoredSyncState<typeof state>();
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

  const afterJoinerAbort = readStoredSyncState<ReturnType<typeof pendingState>>();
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

  const afterInitiatorAbort = readStoredSyncState<ReturnType<typeof pendingState>>();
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

  const confirmed = readStoredSyncState<ReturnType<typeof pendingState>>();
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

  const saved = readStoredSyncState<ExpandableFixture>();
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
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'));
  const payloadJson = JSON.stringify({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 20,
    bookScrollId: '//body/p[20]',
  });
  const seeded = pendingState('2026-09-07T10:00:00.000Z', payloadJson);
  seeded.serverConfig = {
    id: 'server',
    displayName: 'Test Server',
    baseUrl: 'https://books.example.com',
    credentialRef: 'server_api_key',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  } as never;
  Object.assign(seeded.readingState['book-1'], {
    serverPageNum: 5,
    serverXpath: '//body/p[5]',
    serverUpdatedAt: '2026-09-07T09:00:00.000Z',
    syncRevision: 1,
  });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));

  // Persist an interrupted intent from a failed upload attempt at 10:00Z.
  const initialSave = vi.fn().mockRejectedValueOnce(new Error('network timeout'));
  await expect(flushProgress({ saveProgress: initialSave } as never, 'server')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toContain('"status":"intent"');

  // Case 1: Clock skew where Kavita still matches the reading_state baseline retries the upload.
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
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toContain('"status":"intent"');

  // Case 2: Genuine newer remote update from another device clears the stale intent, skips POST, and keeps pendingSync intact.
  const newerRemote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-07T10:05:00.000Z',
  };
  const getNewerRemote = vi.fn().mockResolvedValue(newerRemote);
  const saveShouldNotRun = vi.fn().mockResolvedValue(undefined);
  await expect(
    flushProgress(
      { getProgress: getNewerRemote, saveProgress: saveShouldNotRun } as never,
      'server',
    ),
  ).resolves.toBeUndefined();
  expect(saveShouldNotRun).not.toHaveBeenCalled();
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();

  const stillPending = readStoredSyncState<ReturnType<typeof pendingState>>();
  expect(stillPending.syncQueue['book-1']).toBeDefined();
  expect(stillPending.readingState['book-1']?.pendingSync).toBe(true);

  // Repeated flushes before conflict resolution still send zero POST requests.
  await expect(
    flushProgress(
      { getProgress: getNewerRemote, saveProgress: saveShouldNotRun } as never,
      'server',
    ),
  ).resolves.toBeUndefined();
  expect(saveShouldNotRun).not.toHaveBeenCalled();

  // Choosing the local position updates the saved server baseline first and uploads on the next flush.
  const currentLocal = await database.getReadingState('book-1');
  await expect(
    database.acknowledgeConflictBaseline(book, newerRemote, currentLocal!),
  ).resolves.toBe(true);

  const saveConfirmed = vi.fn().mockResolvedValueOnce(undefined);
  await expect(
    flushProgress({ getProgress: getNewerRemote, saveProgress: saveConfirmed } as never, 'server'),
  ).resolves.toBeUndefined();
  expect(saveConfirmed).toHaveBeenCalledOnce();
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

it('records serverPageNum and serverXpath on readingState after flushProgress succeeds', async () => {
  await database.saveServer({
    id: 'server',
    displayName: 'Test Server',
    baseUrl: 'https://books.example.com',
    credentialRef: 'server_api_key',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  });
  await database.reconcileBooks('server', [book]);
  await database.saveLocalProgress(
    book,
    'epubcfi(/6/2!/4/2)',
    '//body/DocFragment[1]/body/p[2]',
    0,
    0,
    'Prologue',
  );

  const saveProgress = vi.fn().mockResolvedValue(undefined);
  await flushProgress({ saveProgress } as never, 'server');

  expect(saveProgress).toHaveBeenCalledOnce();
  await expect(database.getReadingState(book.id)).resolves.toMatchObject({
    chapterLabel: 'Prologue',
    serverPageNum: 0,
    serverXpath: '//body/p[2]',
    pendingSync: false,
  });
});

it('re-verifies the active sync_queue revision before client.saveProgress and skips superseded queue rows', async () => {
  await database.saveServer({
    id: 'server',
    displayName: 'Test Server',
    baseUrl: 'https://books.example.com',
    credentialRef: 'server_api_key',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  });
  await database.reconcileBooks('server', [book]);
  await database.saveLocalProgress(
    book,
    'epubcfi(/6/2!/4/2)',
    '//body/DocFragment[1]/body/p[2]',
    0.1,
    0,
  );

  const originalRecordUpload = unconfirmedUploads.recordUnconfirmedUpload;
  let superseded = false;
  vi.spyOn(unconfirmedUploads, 'recordUnconfirmedUpload').mockImplementation(
    async (...args: Parameters<typeof unconfirmedUploads.recordUnconfirmedUpload>) => {
      await originalRecordUpload(...args);
      if (!superseded) {
        superseded = true;
        await database.saveLocalProgress(
          book,
          'epubcfi(/6/8!/4/6)',
          '//body/DocFragment[4]/body/p[9]',
          0.42,
          3,
        );
      }
    },
  );

  const saveProgress = vi.fn().mockResolvedValue(undefined);
  await flushProgress({ saveProgress } as never, 'server');

  // Revision 1 was superseded before client.saveProgress, so only revision 2 was POSTed.
  expect(saveProgress).toHaveBeenCalledTimes(1);
  expect(saveProgress).toHaveBeenCalledWith(
    expect.objectContaining({
      pageNum: 3,
      bookScrollId: '//body/p[9]',
    }),
    expect.any(AbortSignal),
  );
  await expect(database.getReadingState(book.id)).resolves.toMatchObject({
    serverPageNum: 3,
    serverXpath: '//body/p[9]',
    pendingSync: false,
  });
});

it('matches accepted receipts across routing rewrites and same-chapter rekeys while recording the receipt baseline', async () => {
  await database.saveServer({
    id: 'primary',
    displayName: 'Test Server',
    baseUrl: 'https://books.example.com',
    credentialRef: 'primary_api_key',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  });
  const singleFileBook = {
    ...book,
    id: 'primary:1:10',
    serverId: 'primary',
    chapterId: 10,
    downloadPath: 'books/primary-1-10.epub',
    downloadStatus: 'available',
    fileSize: 4096,
    remoteFileSize: 4096,
    downloadedBytes: 4096,
    downloadedPages: 100,
  };
  await database.reconcileBooks('primary', [singleFileBook]);
  await database.saveLocalProgress(
    singleFileBook,
    'epubcfi(/6/6!/4/4)',
    '//body/DocFragment[3]/body/p[4]',
    0.25,
    2,
  );

  const realConfirm = database.confirmSync;
  vi.spyOn(database, 'confirmSync')
    .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
    .mockImplementation(realConfirm);
  const saveProgress = vi.fn().mockResolvedValue(undefined);

  await expect(flushProgress({ saveProgress } as never, 'primary')).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  expect(saveProgress).toHaveBeenCalledTimes(1);

  // Refresh metadata: volumeId changes, remote pages change (flipping incompatibleSpine), and single-file chapter migrates to multi-file ID.
  const multiFileBook = {
    ...singleFileBook,
    id: 'primary:1:10:501',
    volumeId: 99,
    pages: 160,
    fileSize: 8192,
    remoteFileSize: 8192,
    fileId: 501,
    chapterEpubIndex: 0,
    multiFileChapter: true,
    syncProgress: true,
  };
  const remapped = await database.reconcileBooks('primary', [multiFileBook]);
  expect(remapped.get('primary:1:10')).toBe('primary:1:10:501');

  await expect(flushProgress({ saveProgress } as never, 'primary')).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('turnleaf_unconfirmed_sync_v1')).toBeNull();
  await expect(database.getReadingState('primary:1:10:501')).resolves.toMatchObject({
    serverPageNum: 2,
    serverXpath: '//body/p[4]',
    pendingSync: false,
  });
});

it('fences rekeyUnconfirmedUploads behind SyncStorageEpoch and supports cycle-safe swaps', async () => {
  const epoch = unconfirmedUploads.getSyncStorageEpoch('primary');
  await unconfirmedUploads.recordUnconfirmedUpload('primary', 'primary:1:10:501', {
    status: 'accepted',
    revision: 1,
    updatedAt: '2026-09-07T01:00:00.000Z',
    payload: '{"chapterId":10,"pageNum":12}',
    serverUpdatedAt: '2026-09-07T01:00:01.000Z',
  });
  await unconfirmedUploads.recordUnconfirmedUpload('primary', 'primary:1:10:502', {
    status: 'accepted',
    revision: 2,
    updatedAt: '2026-09-07T01:05:00.000Z',
    payload: '{"chapterId":11,"pageNum":24}',
    serverUpdatedAt: '2026-09-07T01:05:01.000Z',
  });

  await unconfirmedUploads.rekeyUnconfirmedUploads(
    'primary',
    new Map([
      ['primary:1:10:501', 'primary:1:10:502'],
      ['primary:1:10:502', 'primary:1:10:501'],
    ]),
    { expectedEpoch: epoch },
  );
  expect(unconfirmedUploads.getUnconfirmedUpload('primary', 'primary:1:10:501')).toMatchObject({
    revision: 2,
  });
  expect(unconfirmedUploads.getUnconfirmedUpload('primary', 'primary:1:10:502')).toMatchObject({
    revision: 1,
  });

  await unconfirmedUploads.clearUnconfirmedUploads('primary');
  await unconfirmedUploads.rekeyUnconfirmedUploads(
    'primary',
    new Map([['primary:1:10:501', 'primary:1:10:503']]),
    { expectedEpoch: epoch },
  );
  expect(unconfirmedUploads.getUnconfirmedUpload('primary', 'primary:1:10:503')).toBeUndefined();
});

it('persists conflict holds in sync_queue before deleting unconfirmed uploads and keeps uploads paused across restart and page turns', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);

  const remoteAhead = {
    libraryId: heldBook.libraryId,
    seriesId: heldBook.seriesId,
    volumeId: heldBook.volumeId,
    chapterId: heldBook.chapterId,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: new Date(Date.now() + 60_000).toISOString(),
  };
  const client = {
    getProgress: vi.fn().mockResolvedValue(remoteAhead),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  const events: string[] = [];
  const realMarkHold = database.markSyncConflictHold;
  const realDeleteUnconfirmed = unconfirmedUploads.deleteUnconfirmedUpload;
  vi.spyOn(database, 'markSyncConflictHold').mockImplementation(async (...args) => {
    events.push('markSyncConflictHold');
    return realMarkHold(...args);
  });
  vi.spyOn(unconfirmedUploads, 'deleteUnconfirmedUpload').mockImplementation(async (...args) => {
    events.push('deleteUnconfirmedUpload');
    return realDeleteUnconfirmed(...args);
  });

  // Seed an unconfirmed upload intent to verify ordering
  const pendingItem = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: pendingItem.revision,
    updatedAt: pendingItem.updatedAt,
    payload: pendingItem.payload,
  });

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(events).toEqual(['markSyncConflictHold', 'deleteUnconfirmedUpload']);

  // Turn pages while held and simulate a full app restart (vi.resetModules)
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/45)', '//body/p[45]', 0.45, 45);
  vi.resetModules();
  const restartedSync = await import('./sync');
  const restartedDb = await import('../database/database');

  client.getProgress.mockClear();
  client.saveProgress.mockClear();

  await expect(
    restartedSync.flushProgress(client as never, heldBook.serverId),
  ).resolves.toBeUndefined();
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(client.getProgress).not.toHaveBeenCalled();

  const status = await restartedDb.getSyncStatus(heldBook.serverId);
  expect(status.conflictCount).toBe(1);
  expect(status.conflicts[0]?.bookId).toBe(heldBook.id);
});

it('leaves unconfirmed-uploads intact if persisting sync_queue conflict hold fails', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const pendingItem = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: pendingItem.revision,
    updatedAt: pendingItem.updatedAt,
    payload: pendingItem.payload,
  });

  const remoteAhead = {
    libraryId: heldBook.libraryId,
    seriesId: heldBook.seriesId,
    volumeId: heldBook.volumeId,
    chapterId: heldBook.chapterId,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: new Date(Date.now() + 60_000).toISOString(),
  };
  const client = {
    getProgress: vi.fn().mockResolvedValue(remoteAhead),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  vi.spyOn(database, 'markSyncConflictHold').mockRejectedValueOnce(
    new Error('SQLITE_BUSY: database is locked'),
  );

  await expect(flushProgress(client as never, heldBook.serverId)).rejects.toThrow(
    '1 reading progress item failed to sync.',
  );
  expect(client.saveProgress).not.toHaveBeenCalled();
  // unconfirmed-uploads record must remain intact so next flush repeats reconciliation
  expect(unconfirmedUploads.getUnconfirmedUpload(heldBook.serverId, heldBook.id)).toBeDefined();

  // Next flush succeeds in persisting the hold and only then deletes unconfirmed-uploads
  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(unconfirmedUploads.getUnconfirmedUpload(heldBook.serverId, heldBook.id)).toBeUndefined();
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(1);
});

it('reconciles a superseded upload intent before uploading and holds conflicts without overwriting remote progress', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    intentRecordedAt: '2026-09-01T01:00:00.000Z',
  });

  // User turns a page offline before reconnect reconciliation runs
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);

  const remoteAhead = {
    libraryId: heldBook.libraryId,
    seriesId: heldBook.seriesId,
    volumeId: heldBook.volumeId,
    chapterId: heldBook.chapterId,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-01T02:00:00.000Z',
  };
  const client = {
    getProgress: vi.fn().mockResolvedValue(remoteAhead),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(unconfirmedUploads.getUnconfirmedUpload(heldBook.serverId, heldBook.id)).toBeUndefined();
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(1);
});

it('deletes a superseded intent and uploads the newer local revision when Kavita already accepted the prior intent', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    intentRecordedAt: '2026-09-01T01:00:00.000Z',
  });

  // User turns to page 21 after the interrupted upload of page 20
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);

  const client = {
    getProgress: vi.fn().mockResolvedValue({
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 20,
      bookScrollId: '//body/p[20]',
      lastModifiedUtc: '2026-09-01T01:00:05.000Z',
    }),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).toHaveBeenCalledWith(
    expect.objectContaining({ pageNum: 21, bookScrollId: '//body/p[21]' }),
    expect.any(AbortSignal),
  );
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(0);
  expect(await database.getPendingSync(heldBook.serverId)).toEqual([]);
  expect(unconfirmedUploads.getUnconfirmedUpload(heldBook.serverId, heldBook.id)).toBeUndefined();
});

it('confirms the current queued revision without re-uploading when remote matches the newer payload during superseded-intent reconciliation', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    intentRecordedAt: '2026-09-01T01:00:00.000Z',
  });
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);

  const client = {
    getProgress: vi.fn().mockResolvedValue({
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 21,
      bookScrollId: '//body/p[21]',
      lastModifiedUtc: '2026-09-01T01:05:00.000Z',
    }),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(0);
  expect(await database.getPendingSync(heldBook.serverId)).toEqual([]);
  expect(await database.getReadingState(heldBook.id)).toMatchObject({
    serverPageNum: 21,
    pendingSync: false,
  });
});

it('persists a conflict hold on the newer revision when a local page turn lands while getProgress is in flight', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    intentRecordedAt: '2026-09-01T01:00:00.000Z',
  });

  const remoteAhead = {
    libraryId: heldBook.libraryId,
    seriesId: heldBook.seriesId,
    volumeId: heldBook.volumeId,
    chapterId: heldBook.chapterId,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-01T02:00:00.000Z',
  };
  const client = {
    getProgress: vi.fn(async () => {
      // User turns a page while getProgress is in flight
      await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);
      return remoteAhead;
    }),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  const holdSpy = vi.spyOn(database, 'markSyncConflictHold');

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(holdSpy).toHaveBeenCalledTimes(1);
  await expect(holdSpy.mock.results[0]?.value).resolves.toBe(true);
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(1);
  expect(unconfirmedUploads.getUnconfirmedUpload(heldBook.serverId, heldBook.id)).toBeUndefined();
});

it('discards a stale conflict hold and stops retrying in the same flush when concurrent resolution updates server baseline during getProgress', async () => {
  const heldBook = { ...book, pages: 100 };
  await database.reconcileBooks(heldBook.serverId, [heldBook]);
  await database.saveRemoteProgress(
    heldBook,
    {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(heldBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(heldBook.serverId, heldBook.id, {
    status: 'intent',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    intentRecordedAt: '2026-09-01T01:00:00.000Z',
  });

  const remoteAhead = {
    libraryId: heldBook.libraryId,
    seriesId: heldBook.seriesId,
    volumeId: heldBook.volumeId,
    chapterId: heldBook.chapterId,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-01T02:00:00.000Z',
  };
  const client = {
    getProgress: vi.fn(async () => {
      // User resolves the conflict while getProgress is in flight
      const currentState = (await database.getReadingState(heldBook.id))!;
      await database.acknowledgeConflictBaseline(heldBook, remoteAhead, currentState);
      return remoteAhead;
    }),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  const holdSpy = vi.spyOn(database, 'markSyncConflictHold');

  await expect(flushProgress(client as never, heldBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(holdSpy).toHaveBeenCalledTimes(1);
  await expect(holdSpy.mock.results[0]?.value).resolves.toBe(false);
  expect((await database.getSyncStatus(heldBook.serverId)).conflictCount).toBe(0);
  expect((await database.getPendingSync(heldBook.serverId))[0]?.conflictHold).toBeUndefined();
});

it('keeps accepted receipt invalidation unchanged and makes zero getProgress calls on normal flushes', async () => {
  const normalBook = { ...book, pages: 100 };
  await database.reconcileBooks(normalBook.serverId, [normalBook]);
  await database.saveLocalProgress(normalBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await database.getPendingSync(normalBook.serverId))[0]!;
  await unconfirmedUploads.recordUnconfirmedUpload(normalBook.serverId, normalBook.id, {
    status: 'accepted',
    revision: rev1.revision,
    updatedAt: rev1.updatedAt,
    payload: rev1.payload,
    serverUpdatedAt: '2026-09-01T01:00:00.000Z',
  });
  await database.saveLocalProgress(normalBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);

  const client = {
    getProgress: vi.fn(),
    saveProgress: vi.fn().mockResolvedValue(undefined),
  };

  await expect(flushProgress(client as never, normalBook.serverId)).resolves.toBeUndefined();
  expect(client.getProgress).not.toHaveBeenCalled();
  expect(client.saveProgress).toHaveBeenCalledTimes(1);
  expect(client.saveProgress).toHaveBeenCalledWith(
    expect.objectContaining({ pageNum: 21 }),
    expect.any(AbortSignal),
  );
});
