// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acceptRemoteProgress,
  getPendingSync,
  getReadingState,
  getSyncStatus,
  markBookCompleted,
  reconcileBooks,
  saveLocalProgress,
} from '../database/database';
import { KavitaError } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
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

it('retries queued progress when catalog reconciliation updates routing IDs mid-flush and clears superseded errors', async () => {
  const updatedAt = '2026-09-07T00:00:00.000Z';
  const initialPayload = JSON.stringify({
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    pageNum: 40,
    bookScrollId: '/html/body/p[4]',
  });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(pendingState(updatedAt, initialPayload)));

  const saveProgress = vi.fn().mockImplementation(async (progress: { libraryId: number }) => {
    if (progress.libraryId === 1) {
      await reconcileBooks('server', [{ ...book, libraryId: 2, volumeId: 22 }]);
      throw new Error('Kavita returned HTTP 400.');
    }
  });

  await expect(flushProgress({ saveProgress } as never, 'server')).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(2);
  expect(saveProgress).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ libraryId: 1, volumeId: 1, pageNum: 40 }),
  );
  expect(saveProgress).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ libraryId: 2, volumeId: 22, pageNum: 40 }),
  );
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
  });
});

it('preserves and sends updated target progress when a paused successful upload finishes after reconciliation changes routing or completed pages', async () => {
  const completedBook = {
    ...book,
    id: 'book-2',
    chapterId: 2,
    pages: 100,
    pagesRead: 0,
  };
  await reconcileBooks('server', [book, completedBook]);
  await saveLocalProgress(book, 'cfi-40', '/html/body/p[4]', 0.4);
  await markBookCompleted(completedBook);

  let releaseStaleBook!: () => void;
  const staleBookGate = new Promise<void>((resolve) => {
    releaseStaleBook = resolve;
  });
  let resolveStaleBookStarted!: () => void;
  const staleBookStarted = new Promise<void>((resolve) => {
    resolveStaleBookStarted = resolve;
  });

  let releaseStaleCompleted!: () => void;
  const staleCompletedGate = new Promise<void>((resolve) => {
    releaseStaleCompleted = resolve;
  });
  let resolveStaleCompletedStarted!: () => void;
  const staleCompletedStarted = new Promise<void>((resolve) => {
    resolveStaleCompletedStarted = resolve;
  });

  let releaseUpdatedWave!: () => void;
  const updatedWaveGate = new Promise<void>((resolve) => {
    releaseUpdatedWave = resolve;
  });
  let resolveUpdatedStarted!: () => void;
  const updatedStarted = new Promise<void>((resolve) => {
    resolveUpdatedStarted = resolve;
  });

  const sentPayloads: KavitaProgress[] = [];
  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    sentPayloads.push(progress);
    if (progress.chapterId === 1 && progress.libraryId === 1) {
      resolveStaleBookStarted();
      await staleBookGate;
      return;
    }
    if (progress.chapterId === 2 && progress.pageNum === 100) {
      resolveStaleCompletedStarted();
      await staleCompletedGate;
      return;
    }
    resolveUpdatedStarted();
    await updatedWaveGate;
  });

  const flush = flushProgress({ saveProgress } as never, 'server');

  // 1. Pause initial upload for book-1, reroute book-1 during reconciliation, then let initial upload succeed
  await staleBookStarted;
  await reconcileBooks('server', [{ ...book, libraryId: 2, volumeId: 22 }, completedBook]);
  releaseStaleBook();

  // 2. Next item in batch (completedBook at pageNum=100) starts; book-1 must STILL be pendingSync=true!
  await staleCompletedStarted;
  await expect(getReadingState(book.id)).resolves.toMatchObject({ pendingSync: true });

  // Expand completedBook pages during reconciliation while its pageNum=100 upload is paused, then let it succeed
  await reconcileBooks('server', [
    { ...book, libraryId: 2, volumeId: 22 },
    { ...completedBook, pages: 160 },
  ]);
  releaseStaleCompleted();

  // 3. Second flush iteration starts with both updated payloads still pending rather than acknowledged away
  await updatedStarted;
  await expect(getReadingState(book.id)).resolves.toMatchObject({ pendingSync: true });
  await expect(getReadingState(completedBook.id)).resolves.toMatchObject({ pendingSync: true });
  expect(await getPendingSync('server')).toHaveLength(2);

  releaseUpdatedWave();
  await flush;

  expect(sentPayloads).toEqual([
    expect.objectContaining({ chapterId: 1, libraryId: 1, volumeId: 1, pageNum: 40 }),
    expect.objectContaining({ chapterId: 2, pageNum: 100 }),
    expect.objectContaining({ chapterId: 1, libraryId: 2, volumeId: 22, pageNum: 40 }),
    expect.objectContaining({ chapterId: 2, pageNum: 160 }),
  ]);
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getReadingState(book.id)).resolves.toMatchObject({ pendingSync: false });
  await expect(getReadingState(completedBook.id)).resolves.toMatchObject({ pendingSync: false });
});

it('persists rerouted progress instead of acknowledging it away when the updated target goes unavailable before follow-up upload', async () => {
  await reconcileBooks('server', [book]);
  await saveLocalProgress(book, 'cfi-65', '/html/body/p[65]', 0.65);

  let releaseInitialUpload!: () => void;
  const initialUpload = new Promise<void>((resolve) => {
    releaseInitialUpload = resolve;
  });
  let resolveInitialStarted!: () => void;
  const initialStarted = new Promise<void>((resolve) => {
    resolveInitialStarted = resolve;
  });

  const sentPayloads: KavitaProgress[] = [];
  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    sentPayloads.push(progress);
    if (progress.libraryId === 1) {
      resolveInitialStarted();
      await initialUpload;
    }
  });

  const flush = flushProgress({ saveProgress } as never, 'server');
  await initialStarted;

  await reconcileBooks('server', [{ ...book, libraryId: 3, volumeId: 33 }]);
  await reconcileBooks('server', []);

  releaseInitialUpload();
  await flush;

  expect(sentPayloads).toEqual([
    expect.objectContaining({ libraryId: 1, volumeId: 1, pageNum: 65 }),
  ]);
  await expect(getReadingState(book.id)).resolves.toMatchObject({
    cfi: 'cfi-65',
    pendingSync: true,
  });
  const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as {
    syncQueue: Record<string, { payloadJson: string }>;
  };
  expect(JSON.parse(stored.syncQueue[book.id]?.payloadJson ?? '{}')).toMatchObject({
    libraryId: 3,
    volumeId: 33,
    pageNum: 65,
    bookScrollId: '/html/body/p[65]',
  });

  await reconcileBooks('server', [{ ...book, libraryId: 3, volumeId: 33 }]);
  await flushProgress({ saveProgress } as never, 'server');

  expect(sentPayloads).toEqual([
    expect.objectContaining({ libraryId: 1, volumeId: 1, pageNum: 65 }),
    expect.objectContaining({ libraryId: 3, volumeId: 33, pageNum: 65 }),
  ]);
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getReadingState(book.id)).resolves.toMatchObject({ pendingSync: false });
});

it('stops starting subsequent queued uploads when canContinue becomes false without marking failures', async () => {
  const secondBook = { ...book, id: 'book-2', chapterId: 2 };
  await reconcileBooks('server', [book, secondBook]);
  await saveLocalProgress(book, 'cfi-10', '/html/body/p[1]', 0.1);
  await saveLocalProgress(secondBook, 'cfi-20', '/html/body/p[2]', 0.2);

  let online = true;
  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    if (progress.chapterId === 1) {
      online = false;
    }
  });

  await expect(
    flushProgress({ saveProgress } as never, 'server', () => online),
  ).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(1);
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
    failedCount: 0,
    lastError: null,
  });

  online = true;
  await expect(
    flushProgress({ saveProgress } as never, 'server', () => online),
  ).resolves.toBeUndefined();
  expect(saveProgress).toHaveBeenCalledTimes(2);
  await expect(getPendingSync('server')).resolves.toEqual([]);
});

it('revalidates queued items before each POST so rerouted or lineage-remapped second items send zero stale POSTs after blocked first item resolves', async () => {
  const reroutedBook = {
    ...book,
    id: 'server:2:20',
    seriesId: 2,
    volumeId: 20,
    chapterId: 20,
    title: 'Rerouted Book',
    pages: 100,
  };
  const remappedBook = {
    ...book,
    id: 'server:3:30',
    seriesId: 3,
    volumeId: 30,
    chapterId: 30,
    title: 'Lineage Book',
    pages: 100,
    chapterKey: 'isbn:9780000000330',
  };
  await reconcileBooks('server', [book, reroutedBook, remappedBook]);
  await saveLocalProgress(book, 'cfi-a', '/body/a', 0.25);
  await saveLocalProgress(reroutedBook, 'cfi-b', '/body/b', 0.5);
  await markBookCompleted(remappedBook);

  let releaseBlockedFirst!: () => void;
  const blockedFirst = new Promise<void>((resolve) => {
    releaseBlockedFirst = resolve;
  });
  let markBlockedFirstStarted!: () => void;
  const blockedFirstStarted = new Promise<void>((resolve) => {
    markBlockedFirstStarted = resolve;
  });

  const sentPayloads: KavitaProgress[] = [];
  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    sentPayloads.push(progress);
    if (progress.chapterId === 1) {
      markBlockedFirstStarted();
      await blockedFirst;
    }
  });

  const flush = flushProgress({ saveProgress } as never, 'server');
  await blockedFirstStarted;

  // While A (chapterId=1) is blocked, reconcile reroutes B in place and remaps C (3:30 -> 33:303, 180 pages)
  await reconcileBooks('server', [
    book,
    { ...reroutedBook, libraryId: 7, volumeId: 77 },
    {
      ...remappedBook,
      id: 'server:33:303',
      libraryId: 8,
      seriesId: 33,
      volumeId: 330,
      chapterId: 303,
      pages: 180,
    },
  ]);

  releaseBlockedFirst();
  await flush;

  // Zero stale POSTs to reroutedBook's old libraryId=1/volumeId=20 or remappedBook's old chapterId=30/pageNum=100
  expect(sentPayloads).toEqual([
    expect.objectContaining({ chapterId: 1, libraryId: 1, volumeId: 1, pageNum: 25 }),
    expect.objectContaining({
      chapterId: 20,
      seriesId: 2,
      libraryId: 7,
      volumeId: 77,
      pageNum: 50,
      bookScrollId: '/body/b',
    }),
    expect.objectContaining({
      chapterId: 303,
      seriesId: 33,
      libraryId: 8,
      volumeId: 330,
      pageNum: 180,
    }),
  ]);
  await expect(getPendingSync('server')).resolves.toEqual([]);
});

it('revalidates queued items before each POST so removed or remote-adopted second items send zero POSTs after blocked first item resolves', async () => {
  const removedBook = {
    ...book,
    id: 'server:4:40',
    seriesId: 4,
    volumeId: 40,
    chapterId: 40,
    title: 'Removed Book',
  };
  const adoptedBook = {
    ...book,
    id: 'server:5:50',
    seriesId: 5,
    volumeId: 50,
    chapterId: 50,
    title: 'Adopted Book',
  };
  await reconcileBooks('server', [book, removedBook, adoptedBook]);
  await saveLocalProgress(book, 'cfi-a', '/body/a', 0.3);
  await saveLocalProgress(removedBook, 'cfi-removed', '/body/removed', 0.6);
  await saveLocalProgress(adoptedBook, 'cfi-adopted', '/body/adopted', 0.7);
  const adoptedState = (await getReadingState(adoptedBook.id))!;

  let releaseBlockedFirst!: () => void;
  const blockedFirst = new Promise<void>((resolve) => {
    releaseBlockedFirst = resolve;
  });
  let markBlockedFirstStarted!: () => void;
  const blockedFirstStarted = new Promise<void>((resolve) => {
    markBlockedFirstStarted = resolve;
  });

  const sentPayloads: KavitaProgress[] = [];
  const saveProgress = vi.fn(async (progress: KavitaProgress) => {
    sentPayloads.push(progress);
    if (progress.chapterId === 1) {
      markBlockedFirstStarted();
      await blockedFirst;
    }
  });

  const flush = flushProgress({ saveProgress } as never, 'server');
  await blockedFirstStarted;

  // Remove removedBook from remote catalog and adopt remote progress for adoptedBook before their POSTs begin
  await reconcileBooks('server', [book, adoptedBook]);
  await acceptRemoteProgress(
    adoptedBook,
    {
      libraryId: 1,
      seriesId: 5,
      volumeId: 50,
      chapterId: 50,
      pageNum: 85,
      bookScrollId: '/remote/85',
      lastModifiedUtc: '2026-09-08T00:00:00.000Z',
    },
    adoptedState.syncRevision!,
    adoptedState.localUpdatedAt,
  );

  releaseBlockedFirst();
  await flush;

  // Only blocked first item A was ever posted; zero stale POSTs for removedBook or adoptedBook
  expect(sentPayloads).toEqual([expect.objectContaining({ chapterId: 1, pageNum: 30 })]);
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getReadingState(removedBook.id)).resolves.toMatchObject({
    cfi: 'cfi-removed',
    pendingSync: true,
  });
  await expect(getReadingState(adoptedBook.id)).resolves.toMatchObject({
    xpath: '/remote/85',
    pendingSync: false,
  });

  // When removedBook returns to the remote catalog, its preserved local progress uploads cleanly
  await reconcileBooks('server', [book, { ...removedBook, libraryId: 9, volumeId: 99 }]);
  await flushProgress({ saveProgress } as never, 'server');
  expect(sentPayloads).toEqual([
    expect.objectContaining({ chapterId: 1, pageNum: 30 }),
    expect.objectContaining({
      chapterId: 40,
      libraryId: 9,
      volumeId: 99,
      pageNum: 60,
      bookScrollId: '/body/removed',
    }),
  ]);
  await expect(getPendingSync('server')).resolves.toEqual([]);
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

it('awaits an asynchronous canContinue gate after getPendingSync and sends zero dispatches when it resolves false', async () => {
  await reconcileBooks('server', [book]);
  await saveLocalProgress(book, 'cfi-15', '/html/body/p[15]', 0.15);

  let gateCalls = 0;
  const asyncGate = vi.fn(async () => {
    gateCalls += 1;
    await Promise.resolve();
    return gateCalls === 1;
  });
  const saveProgress = vi.fn();

  await expect(
    flushProgress({ saveProgress } as never, 'server', asyncGate),
  ).resolves.toBeUndefined();

  expect(asyncGate).toHaveBeenCalledTimes(2);
  expect(saveProgress).not.toHaveBeenCalled();
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
    failedCount: 0,
    lastError: null,
  });
});
