// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveLocalProgress } from '../database/database';
import { KavitaClient, KavitaError } from '../kavita/client';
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

it('stops between queued uploads when transport drops or signal aborts without marking remaining items failed', async () => {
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
  expect(saveProgress).toHaveBeenNthCalledWith(1, expect.objectContaining({ pageNum: 1 }));
  const afterDisconnect = JSON.parse(
    localStorage.getItem(STORAGE_KEY) ?? '{}',
  ) as ExpandableFixture;
  expect(afterDisconnect.syncQueue['book-1']).toBeUndefined();
  expect(afterDisconnect.readingState['book-1']?.pendingSync).toBe(false);
  expect(afterDisconnect.syncQueue['book-2']).toMatchObject({
    bookId: 'book-2',
    attemptCount: 0,
    lastError: null,
  });
  expect(afterDisconnect.syncQueue['book-3']).toMatchObject({
    bookId: 'book-3',
    attemptCount: 0,
    lastError: null,
  });
  expect(afterDisconnect.readingState['book-2']?.pendingSync).toBe(true);
  expect(afterDisconnect.readingState['book-3']?.pendingSync).toBe(true);

  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  const abortBetweenController = new AbortController();
  saveProgress.mockReset();
  saveProgress.mockImplementation(async () => {
    abortBetweenController.abort();
  });

  await expect(
    flushProgress({ saveProgress } as never, 'server', abortBetweenController.signal),
  ).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(1);
  const afterAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ExpandableFixture;
  expect(afterAbort.syncQueue['book-1']).toBeUndefined();
  expect(afterAbort.syncQueue['book-2']).toMatchObject({
    bookId: 'book-2',
    attemptCount: 0,
    lastError: null,
  });
});

it('reports onUploaded only after confirmed saveProgress calls and chains behind an aborted flush', async () => {
  const emptyUploads = vi.fn();
  const unusedSave = vi.fn();
  await flushProgress({ saveProgress: unusedSave } as never, 'server', undefined, emptyUploads);
  expect(unusedSave).not.toHaveBeenCalled();
  expect(emptyUploads).not.toHaveBeenCalled();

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

  const deniedUploads = vi.fn();
  const deniedSave = vi.fn(async () => {
    throw new KavitaError('No network connection.', 'network', undefined, true);
  });
  await flushProgress({ saveProgress: deniedSave } as never, 'server', undefined, deniedUploads);
  expect(deniedUploads).not.toHaveBeenCalled();

  let releaseFirstItem!: () => void;
  const firstItemGate = new Promise<void>((resolve) => {
    releaseFirstItem = resolve;
  });
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });

  const firstGenSignal = new AbortController();
  const firstGenUploads = vi.fn();
  const secondGenUploads = vi.fn();
  const saveOrder: number[] = [];

  const firstClient = {
    saveProgress: vi.fn(async (payload: { pageNum: number }) => {
      saveOrder.push(payload.pageNum);
      markFirstStarted();
      await firstItemGate;
    }),
  };
  const secondClient = {
    saveProgress: vi.fn(async (payload: { pageNum: number }) => {
      saveOrder.push(payload.pageNum);
    }),
  };

  const firstFlush = flushProgress(
    firstClient as never,
    'server',
    firstGenSignal.signal,
    firstGenUploads,
  );
  await firstStarted;

  // Abort generation 1 while item 1 is still in flight, then start generation 2 before item 1 settles.
  firstGenSignal.abort();
  const secondFlush = flushProgress(secondClient as never, 'server', undefined, secondGenUploads);
  expect(secondFlush).not.toBe(firstFlush);
  expect(secondClient.saveProgress).not.toHaveBeenCalled();

  releaseFirstItem();
  await Promise.all([firstFlush, secondFlush]);

  expect(firstGenUploads).toHaveBeenCalledTimes(1);
  expect(secondGenUploads).toHaveBeenCalledTimes(1);
  expect(saveOrder).toEqual([1, 2]);
  const finalState = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ExpandableFixture;
  expect(finalState.syncQueue['book-1']).toBeUndefined();
  expect(finalState.syncQueue['book-2']).toBeUndefined();
});

it('threads signal into saveProgress, cancels hung pre-dispatch probes without post-abort failure bookkeeping, and drains in order on reconnect', async () => {
  type PendingFixture = ReturnType<typeof pendingState>;
  type ExpandableFixture = Omit<PendingFixture, 'readingState' | 'syncQueue'> & {
    readingState: Record<string, PendingFixture['readingState']['book-1']>;
    syncQueue: Record<string, PendingFixture['syncQueue']['book-1']>;
  };
  const state = pendingState('2026-09-08T00:00:00.000Z', '{"pageNum":11}') as ExpandableFixture;
  state.books.push({ ...book, id: 'book-2' });
  state.readingState['book-2'] = {
    ...state.readingState['book-1']!,
    localUpdatedAt: '2026-09-08T00:00:01.000Z',
  };
  state.syncQueue['book-2'] = {
    ...state.syncQueue['book-1']!,
    bookId: 'book-2',
    serverId: 'server',
    payloadJson: '{"pageNum":22}',
    createdAt: '2026-09-08T00:00:01.000Z',
    updatedAt: '2026-09-08T00:00:01.000Z',
    revision: 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  // Never-resolving status probe simulating an obsolete pre-disconnect native Network.getStatus() call.
  const neverSettlingProbe = new Promise<boolean>(() => {});
  let probeEntered!: () => void;
  const probeEnteredPromise = new Promise<void>((resolve) => {
    probeEntered = resolve;
  });

  const receivedSignals: Array<AbortSignal | undefined> = [];
  const stalledClient = new KavitaClient('https://books.example.com', 'abc123', async (signal) => {
    receivedSignals.push(signal);
    probeEntered();
    if (!signal) return neverSettlingProbe;
    return await Promise.race([
      neverSettlingProbe,
      new Promise<boolean>((resolve) => {
        if (signal.aborted) {
          resolve(false);
          return;
        }
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    ]);
  });

  const preDisconnectController = new AbortController();
  const stalledFlush = flushProgress(stalledClient, 'server', preDisconnectController.signal);
  await probeEnteredPromise;
  expect(receivedSignals[0]).toBe(preDisconnectController.signal);

  // Abort pre-disconnect flush: it must unblock immediately without waiting on neverSettlingProbe
  // and without recording attemptCount or lastError on book-1 or book-2.
  preDisconnectController.abort();
  await expect(stalledFlush).resolves.toBeUndefined();

  const afterAbort = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ExpandableFixture;
  expect(afterAbort.syncQueue['book-1']).toMatchObject({ attemptCount: 0, lastError: null });
  expect(afterAbort.syncQueue['book-2']).toMatchObject({ attemptCount: 0, lastError: null });

  // Also verify caller-aborted browser fetch wrapped by KavitaClient does not record markSyncFailure.
  const browserAbortController = new AbortController();
  const originalFetch = globalThis.fetch;
  let fetchEntered!: () => void;
  const fetchEnteredPromise = new Promise<void>((resolve) => {
    fetchEntered = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn((_input: unknown, init?: RequestInit) => {
      fetchEntered();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    }),
  );
  try {
    const abortingBrowserFlush = flushProgress(
      new KavitaClient('https://books.example.com', 'abc123', () => true),
      'server',
      browserAbortController.signal,
    );
    await fetchEnteredPromise;
    browserAbortController.abort();
    await expect(abortingBrowserFlush).resolves.toBeUndefined();
  } finally {
    vi.stubGlobal('fetch', originalFetch);
  }

  const afterFetchAbort = JSON.parse(
    localStorage.getItem(STORAGE_KEY) ?? '{}',
  ) as ExpandableFixture;
  expect(afterFetchAbort.syncQueue['book-1']).toMatchObject({ attemptCount: 0, lastError: null });
  expect(afterFetchAbort.syncQueue['book-2']).toMatchObject({ attemptCount: 0, lastError: null });

  // Also verify a late ordinary failure (e.g. native socket reset after radio drop) post-abort never marks the item failed.
  const lateFailureController = new AbortController();
  let rejectLateUpload!: (reason?: unknown) => void;
  let lateUploadStarted!: () => void;
  const lateUploadEntered = new Promise<void>((resolve) => {
    lateUploadStarted = resolve;
  });
  const lateFailureFlush = flushProgress(
    {
      saveProgress: vi.fn(() => {
        lateUploadStarted();
        return new Promise<void>((_resolve, reject) => {
          rejectLateUpload = reject;
        });
      }),
    } as never,
    'server',
    lateFailureController.signal,
  );
  await lateUploadEntered;
  lateFailureController.abort();
  rejectLateUpload(
    new KavitaError('Kavita could not be reached. Check the address and network.', 'network'),
  );
  await expect(lateFailureFlush).resolves.toBeUndefined();

  const afterLateFailure = JSON.parse(
    localStorage.getItem(STORAGE_KEY) ?? '{}',
  ) as ExpandableFixture;
  expect(afterLateFailure.syncQueue['book-1']).toMatchObject({ attemptCount: 0, lastError: null });
  expect(afterLateFailure.syncQueue['book-2']).toMatchObject({ attemptCount: 0, lastError: null });

  // Reconnect flush drains queued items immediately in exact [11, 22] order.
  const drainedOrder: number[] = [];
  const reconnectController = new AbortController();
  await flushProgress(
    {
      saveProgress: vi.fn(async (payload: { pageNum: number }, signal?: AbortSignal) => {
        expect(signal).toBe(reconnectController.signal);
        drainedOrder.push(payload.pageNum);
      }),
    } as never,
    'server',
    reconnectController.signal,
  );
  expect(drainedOrder).toEqual([11, 22]);
  const drainedState = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as ExpandableFixture;
  expect(drainedState.syncQueue).toEqual({});
});
