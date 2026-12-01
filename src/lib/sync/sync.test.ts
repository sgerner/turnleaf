// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveLocalProgress } from '../database/database';
import { KavitaError, settleOnAbort } from '../kavita/client';
import { flushProgress } from './sync';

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
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  localStorage.clear();
});

afterEach(() => {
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

it('stops between requests when aborted without marking skipped items failed', async () => {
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

  const controller = new AbortController();
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const saveProgress = vi.fn().mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        firstStarted();
        releaseFirst = resolve;
      }),
  );

  const flush = flushProgress({ saveProgress } as never, 'server', controller.signal);
  await started;
  controller.abort();
  releaseFirst();
  await expect(flush).resolves.toBeUndefined();

  expect(saveProgress).toHaveBeenCalledOnce();
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof state;
  expect(saved.syncQueue['book-1']).toBeUndefined();
  expect(saved.syncQueue['book-2']).toMatchObject({ attemptCount: 0, lastError: null });
  expect(saved.readingState['book-2']?.pendingSync).toBe(true);
});

it('serializes replacement and reconnect flushes behind an in-flight saveProgress write', async () => {
  vi.useFakeTimers();
  const updatedAt = '2026-09-07T00:00:00.000Z';
  vi.setSystemTime(new Date(updatedAt));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(pendingState(updatedAt, '{"pageNum":10}')));

  let resolveFirstUpload!: () => void;
  let resolveFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    resolveFirstStarted = resolve;
  });
  const events: string[] = [];
  const saveProgress = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          events.push('upload:1:start');
          resolveFirstStarted();
          resolveFirstUpload = () => {
            events.push('upload:1:settled');
            resolve();
          };
        }),
    )
    .mockImplementationOnce(async () => {
      events.push('upload:2:start');
      events.push('upload:2:settled');
    });

  const client = { saveProgress } as never;
  const firstController = new AbortController();
  const firstFlush = flushProgress(client, 'server', firstController.signal);
  await firstStarted;

  const probe = new AbortController();
  const callerWait = settleOnAbort(firstFlush, probe.signal);
  probe.abort();
  await expect(callerWait).rejects.toMatchObject({ name: 'AbortError' });

  firstController.abort();
  vi.setSystemTime(new Date('2026-09-07T00:00:05.000Z'));
  await saveLocalProgress(book, 'cfi-newer', 'xpath-newer', 0.4);
  const reconnectFlush = flushProgress(client, 'server', new AbortController().signal);
  await Promise.resolve();

  expect(saveProgress).toHaveBeenCalledOnce();
  expect(events).toEqual(['upload:1:start']);

  resolveFirstUpload();
  await Promise.all([firstFlush, reconnectFlush]);

  expect(events).toEqual([
    'upload:1:start',
    'upload:1:settled',
    'upload:2:start',
    'upload:2:settled',
  ]);
  expect(saveProgress).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ pageNum: 10 }),
    firstController.signal,
  );
  expect(saveProgress).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ pageNum: 40, bookScrollId: 'xpath-newer' }),
    expect.any(AbortSignal),
  );
});

it('aborts flushProgress during a held request gate or between redirect hops without marking failures', async () => {
  const { KavitaClient } = await import('../kavita/client');
  const updatedAt = '2026-09-07T00:00:00.000Z';
  localStorage.setItem(STORAGE_KEY, JSON.stringify(pendingState(updatedAt, '{"pageNum":15}')));

  // 1. Abort while awaiting a held transport gate.
  let releaseGate!: (allowed: boolean) => void;
  let gateEntered!: () => void;
  const enteredGate = new Promise<void>((resolve) => {
    gateEntered = resolve;
  });
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);

  const gatedClient = new KavitaClient(
    'https://books.example.com',
    'abc123',
    () =>
      new Promise<boolean>((resolve) => {
        gateEntered();
        releaseGate = resolve;
      }),
  );
  const gateAbort = new AbortController();
  const gatedFlush = flushProgress(gatedClient, 'server', gateAbort.signal);
  await enteredGate;

  gateAbort.abort();
  await expect(gatedFlush).resolves.toBeUndefined();
  releaseGate(true);
  await Promise.resolve();
  expect(fetchSpy).not.toHaveBeenCalled();

  let stateAfterGateAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(stateAfterGateAbort.syncQueue['book-1']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });

  // 2. Abort between redirect hops prevents hop 2 and preserves attemptCount: 0.
  const redirectAbort = new AbortController();
  const redirectFetch = vi.fn(async () => {
    redirectAbort.abort();
    return {
      ok: false,
      status: 307,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? '/kavita/api/Reader/progress' : null,
      },
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', redirectFetch as unknown as typeof fetch);

  const liveClient = new KavitaClient('https://books.example.com', 'abc123', () => true);
  await expect(flushProgress(liveClient, 'server', redirectAbort.signal)).resolves.toBeUndefined();
  expect(redirectFetch).toHaveBeenCalledTimes(1);

  stateAfterGateAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(stateAfterGateAbort.syncQueue['book-1']).toMatchObject({
    attemptCount: 0,
    lastError: null,
  });
});

it('settles old upload success and old upload failure cleanly when a newer revision has been queued', async () => {
  vi.useFakeTimers();
  const initialTime = '2026-09-07T00:00:00.000Z';
  vi.setSystemTime(new Date(initialTime));

  // Case A: Old upload succeeds after abort while a newer revision is queued -> keeps newer revision queued without uploading until reconnect.
  localStorage.setItem(STORAGE_KEY, JSON.stringify(pendingState(initialTime, '{"pageNum":10}', 1)));
  let resolveOldSuccess!: () => void;
  let oldSuccessStarted!: () => void;
  const startedSuccess = new Promise<void>((resolve) => {
    oldSuccessStarted = resolve;
  });
  const saveSuccessThenReconnect = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          oldSuccessStarted();
          resolveOldSuccess = resolve;
        }),
    )
    .mockResolvedValueOnce(undefined);

  const abortDuringOldSuccess = new AbortController();
  const firstFlush = flushProgress(
    { saveProgress: saveSuccessThenReconnect } as never,
    'server',
    abortDuringOldSuccess.signal,
  );
  await startedSuccess;

  vi.setSystemTime(new Date('2026-09-07T00:00:05.000Z'));
  await saveLocalProgress(book, 'cfi-v2', 'xpath-v2', 0.35);
  abortDuringOldSuccess.abort();
  resolveOldSuccess();
  await expect(firstFlush).resolves.toBeUndefined();

  expect(saveSuccessThenReconnect).toHaveBeenCalledTimes(1);
  let snapshot = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(snapshot.syncQueue['book-1']).toMatchObject({
    revision: 2,
    attemptCount: 0,
    lastError: null,
  });
  expect(snapshot.readingState['book-1']?.pendingSync).toBe(true);

  await expect(
    flushProgress(
      { saveProgress: saveSuccessThenReconnect } as never,
      'server',
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();
  expect(saveSuccessThenReconnect).toHaveBeenCalledTimes(2);
  expect(saveSuccessThenReconnect).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ pageNum: 35, bookScrollId: 'xpath-v2' }),
    expect.any(AbortSignal),
  );

  // Case B: Old upload fails while online and a newer revision is queued -> uploads newer revision and resolves without AggregateError.
  vi.setSystemTime(new Date('2026-09-07T00:01:00.000Z'));
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T00:01:00.000Z', '{"pageNum":12}', 1)),
  );
  let rejectOldOnlineFailure!: (reason?: unknown) => void;
  let oldOnlineFailureStarted!: () => void;
  const startedOnlineFailure = new Promise<void>((resolve) => {
    oldOnlineFailureStarted = resolve;
  });
  const saveFailThenNewerSuccess = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          oldOnlineFailureStarted();
          rejectOldOnlineFailure = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);

  const onlineFlush = flushProgress(
    { saveProgress: saveFailThenNewerSuccess } as never,
    'server',
    new AbortController().signal,
  );
  await startedOnlineFailure;

  vi.setSystemTime(new Date('2026-09-07T00:01:05.000Z'));
  await saveLocalProgress(book, 'cfi-v3', 'xpath-v3', 0.55);
  rejectOldOnlineFailure(new Error('Kavita returned an error (500).'));
  await expect(onlineFlush).resolves.toBeUndefined();

  expect(saveFailThenNewerSuccess).toHaveBeenCalledTimes(2);
  snapshot = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(snapshot.syncQueue['book-1']).toBeUndefined();
  expect(snapshot.readingState['book-1']?.pendingSync).toBe(false);

  // Case C: Old upload fails after abort while a newer revision is queued -> preserves newer revision at attemptCount 0 with no AggregateError.
  vi.setSystemTime(new Date('2026-09-07T00:02:00.000Z'));
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(pendingState('2026-09-07T00:02:00.000Z', '{"pageNum":18}', 1)),
  );
  let rejectOldAbortedFailure!: (reason?: unknown) => void;
  let oldAbortedFailureStarted!: () => void;
  const startedAbortedFailure = new Promise<void>((resolve) => {
    oldAbortedFailureStarted = resolve;
  });
  const saveFailAfterAbort = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          oldAbortedFailureStarted();
          rejectOldAbortedFailure = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);

  const abortDuringOldFailure = new AbortController();
  const abortedFailureFlush = flushProgress(
    { saveProgress: saveFailAfterAbort } as never,
    'server',
    abortDuringOldFailure.signal,
  );
  await startedAbortedFailure;

  vi.setSystemTime(new Date('2026-09-07T00:02:05.000Z'));
  await saveLocalProgress(book, 'cfi-v4', 'xpath-v4', 0.75);
  abortDuringOldFailure.abort();
  rejectOldAbortedFailure(new Error('Socket closed during teardown'));
  await expect(abortedFailureFlush).resolves.toBeUndefined();

  snapshot = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ReturnType<
    typeof pendingState
  >;
  expect(snapshot.syncQueue['book-1']).toMatchObject({
    revision: 2,
    attemptCount: 0,
    lastError: null,
  });

  await expect(
    flushProgress(
      { saveProgress: saveFailAfterAbort } as never,
      'server',
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();
  expect(saveFailAfterAbort).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ pageNum: 75, bookScrollId: 'xpath-v4' }),
    expect.any(AbortSignal),
  );
});
