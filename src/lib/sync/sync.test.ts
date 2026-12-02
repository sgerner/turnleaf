// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getPendingSync,
  getReadingState,
  reconcileBooks,
  removeServer,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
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
    serverPageNum: 20,
    serverXPath: 'xpath-b',
  });
});

it('records acknowledged server baseline when an older upload succeeds after a newer local save and the newer upload fails', async () => {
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
  const first = pendingState(updatedAt, '{"pageNum":10,"bookScrollId":"xpath-a"}');
  localStorage.setItem(STORAGE_KEY, JSON.stringify(first));

  const saveProgress = vi
    .fn()
    .mockImplementationOnce(async () => {
      resolveStarted();
      return uploaded;
    })
    .mockRejectedValueOnce(new Error('network dropped'));
  const flush = flushProgress({ saveProgress } as never, 'server');
  await started;

  await saveLocalProgress(book, 'cfi-b', 'xpath-b', 0.2);
  resolveUploaded();
  await expect(flush).rejects.toThrow('1 reading progress item failed to sync.');

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as typeof first;
  expect(saved.syncQueue['book-1']).toMatchObject({
    revision: 2,
    lastError: 'network dropped',
  });
  expect(saved.readingState['book-1']).toMatchObject({
    pendingSync: true,
    serverPageNum: 10,
    serverXPath: 'xpath-a',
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

it('keeps the server at B when old upload A is held before server commit across reset/reconnect and released after B is acknowledged', async () => {
  const serverConfig = {
    id: 'server',
    displayName: 'Kavita',
    baseUrl: 'https://kavita.example.test',
    credentialRef: 'server',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  await saveServer(serverConfig);
  await reconcileBooks('server', [{ ...book }]);
  await saveLocalProgress(book, 'cfi-a', '//body/DocFragment[1]/body/p[2]', 0.1);

  let serverProgressByChapter = new Map<number, KavitaProgress>();
  let notifyAHeld!: () => void;
  const aHeld = new Promise<void>((resolve) => {
    notifyAHeld = resolve;
  });
  let releaseACommit!: () => void;
  const aCommitGate = new Promise<void>((resolve) => {
    releaseACommit = resolve;
  });

  const clientA = {
    baseUrl: serverConfig.baseUrl,
    saveProgress: vi.fn(async (progress: KavitaProgress) => {
      notifyAHeld();
      await aCommitGate;
      serverProgressByChapter.set(progress.chapterId, { ...progress });
    }),
  };

  // Hold upload A before it commits on the server.
  const flushA = flushProgress(clientA as never, 'server');
  await aHeld;
  expect(serverProgressByChapter.get(book.chapterId)).toBeUndefined();

  // Reset local database, reconnect the same server, and flush/acknowledge newer upload B.
  await resetLocalDatabase();
  await saveServer(serverConfig);
  await reconcileBooks('server', [{ ...book }]);
  await saveLocalProgress(book, 'cfi-b', '//body/DocFragment[4]/body/p[9]', 0.45);

  const clientB = {
    baseUrl: serverConfig.baseUrl,
    saveProgress: vi.fn(async (progress: KavitaProgress) => {
      serverProgressByChapter.set(progress.chapterId, { ...progress });
    }),
  };
  await flushProgress(clientB as never, 'server');
  expect(serverProgressByChapter.get(book.chapterId)).toMatchObject({
    chapterId: book.chapterId,
    pageNum: 45,
    bookScrollId: '//body/DocFragment[4]/body/p[9]',
  });
  expect(await getReadingState(book.id)).toMatchObject({
    cfi: 'cfi-b',
    pendingSync: false,
    serverPageNum: 45,
    serverXPath: '//body/DocFragment[4]/body/p[9]',
  });

  // Release old upload A and assert both the remote server and local baseline remain at B.
  releaseACommit();
  await flushA;

  expect(serverProgressByChapter.get(book.chapterId)).toMatchObject({
    chapterId: book.chapterId,
    pageNum: 45,
    bookScrollId: '//body/DocFragment[4]/body/p[9]',
  });
  expect(await getPendingSync('server')).toEqual([]);
  expect(await getReadingState(book.id)).toMatchObject({
    cfi: 'cfi-b',
    pendingSync: false,
    serverPageNum: 45,
    serverXPath: '//body/DocFragment[4]/body/p[9]',
  });

  // Also cover removeServer + reconnecting the same server URL under a newly generated serverId,
  // including offline replay fallback that re-queues B with the stale baseline so the next flush restores B.
  serverProgressByChapter = new Map<number, KavitaProgress>();
  await saveLocalProgress(book, 'cfi-a2', '//body/DocFragment[1]/body/p[3]', 0.12);
  let notifyA2Held!: () => void;
  const a2Held = new Promise<void>((resolve) => {
    notifyA2Held = resolve;
  });
  let releaseA2Commit!: () => void;
  const a2CommitGate = new Promise<void>((resolve) => {
    releaseA2Commit = resolve;
  });
  const clientA2 = {
    baseUrl: serverConfig.baseUrl,
    saveProgress: vi.fn(async (progress: KavitaProgress) => {
      notifyA2Held();
      await a2CommitGate;
      serverProgressByChapter.set(progress.chapterId, { ...progress });
    }),
  };
  const flushA2 = flushProgress(clientA2 as never, 'server');
  await a2Held;

  await removeServer('server');
  const reconnectedServer = { ...serverConfig, id: 'server-reconnected' };
  const reconnectedBook = { ...book, id: 'server-reconnected:1:1', serverId: reconnectedServer.id };
  await saveServer(reconnectedServer);
  await reconcileBooks(reconnectedServer.id, [reconnectedBook]);
  await saveLocalProgress(reconnectedBook, 'cfi-b2', '//body/DocFragment[5]/body/p[7]', 0.55);

  let replayOnline = true;
  const clientB2 = {
    baseUrl: reconnectedServer.baseUrl,
    saveProgress: vi.fn(async (progress: KavitaProgress) => {
      if (!replayOnline) {
        throw new KavitaError('No network connection.', 'network', undefined, true);
      }
      serverProgressByChapter.set(progress.chapterId, { ...progress });
    }),
  };
  await flushProgress(clientB2 as never, reconnectedServer.id);
  expect(serverProgressByChapter.get(reconnectedBook.chapterId)).toMatchObject({
    pageNum: 55,
    bookScrollId: '//body/DocFragment[5]/body/p[7]',
  });

  // Drop offline right when A2 finally commits remotely: B2 is re-queued with baseline 12,
  // and flushing when back online restores the server to B2.
  replayOnline = false;
  releaseA2Commit();
  await flushA2;

  expect(await getReadingState(reconnectedBook.id)).toMatchObject({
    cfi: 'cfi-b2',
    pendingSync: true,
    serverPageNum: 12,
    serverXPath: '//body/DocFragment[1]/body/p[3]',
  });
  replayOnline = true;
  await flushProgress(clientB2 as never, reconnectedServer.id);
  expect(serverProgressByChapter.get(reconnectedBook.chapterId)).toMatchObject({
    pageNum: 55,
    bookScrollId: '//body/DocFragment[5]/body/p[7]',
  });
  expect(await getReadingState(reconnectedBook.id)).toMatchObject({
    cfi: 'cfi-b2',
    pendingSync: false,
    serverPageNum: 55,
    serverXPath: '//body/DocFragment[5]/body/p[7]',
  });
});
