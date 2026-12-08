// @vitest-environment node

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSqliteTestAdapter } from '../database/fixtures/sqlite-test-adapter';

const nativeEnv = vi.hoisted(() => ({
  rootDir: '',
  databasePath: '',
  dataDir: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  connected: true,
  failConfirmSyncOnce: false,
  httpRequest: vi.fn(),
  createAdapter: null as (() => unknown) | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
  },
  CapacitorHttp: {
    request: (...args: unknown[]) => nativeEnv.httpRequest(...args),
    get: vi.fn(),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: nativeEnv.connected,
      connectionType: nativeEnv.connected ? 'wifi' : 'none',
    })),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Data: 'DATA',
  },
  Encoding: {
    UTF8: 'utf8',
  },
  Filesystem: {
    mkdir: vi.fn(async ({ path, recursive }: { path: string; recursive?: boolean }) => {
      mkdirSync(join(nativeEnv.dataDir, path), { recursive: Boolean(recursive) });
    }),
    readFile: vi.fn(async ({ path }: { path: string }) => {
      const target = join(nativeEnv.dataDir, path);
      if (!existsSync(target)) {
        throw new Error('File does not exist');
      }
      return { data: readFileSync(target, 'utf8') };
    }),
    writeFile: vi.fn(async ({ path, data }: { path: string; data: string }) => {
      const target = join(nativeEnv.dataDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data, 'utf8');
      return { uri: target };
    }),
    rename: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      const source = join(nativeEnv.dataDir, from);
      const destination = join(nativeEnv.dataDir, to);
      if (!existsSync(source)) {
        throw new Error('File does not exist');
      }
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(source, destination);
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => {
      const target = join(nativeEnv.dataDir, path);
      if (!existsSync(target)) {
        throw new Error('File does not exist');
      }
      rmSync(target, { force: true });
    }),
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: async () => {
      if (nativeEnv.database) nativeEnv.database.close();
      nativeEnv.database = null;
      nativeEnv.isOpen = false;
      rmSync(nativeEnv.databasePath, { force: true });
      rmSync(`${nativeEnv.databasePath}-wal`, { force: true });
      rmSync(`${nativeEnv.databasePath}-shm`, { force: true });
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: true };
    }

    async isConnection(): Promise<{ result: boolean }> {
      return { result: nativeEnv.isOpen };
    }

    async closeConnection(): Promise<void> {
      if (nativeEnv.database) nativeEnv.database.close();
      nativeEnv.database = null;
      nativeEnv.isOpen = false;
    }

    async retrieveConnection(): Promise<unknown> {
      return nativeEnv.createAdapter?.();
    }

    async createConnection(): Promise<unknown> {
      return nativeEnv.createAdapter?.();
    }
  },
}));

function createSqliteAdapter() {
  const adapter = createSqliteTestAdapter(nativeEnv);
  return {
    ...adapter,
    async executeSet(
      tasks: capSQLiteSet[],
      transaction = true,
    ): Promise<{ changes: { changes: number } }> {
      if (
        nativeEnv.failConfirmSyncOnce &&
        tasks.some((task) => task.statement?.includes('DELETE FROM sync_queue'))
      ) {
        nativeEnv.failConfirmSyncOnce = false;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return adapter.executeSet(tasks, transaction);
    },
  };
}

const server = {
  id: 'primary',
  displayName: 'Library',
  baseUrl: 'https://books.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-09-07T00:00:00.000Z',
};

const book = {
  id: 'primary:1:10',
  serverId: 'primary',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Native Book',
  author: 'Author',
  series: null,
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

beforeEach(() => {
  nativeEnv.rootDir = mkdtempSync(join(tmpdir(), 'turnleaf-native-sync-'));
  nativeEnv.databasePath = join(nativeEnv.rootDir, 'turnleaf.sqlite');
  nativeEnv.dataDir = join(nativeEnv.rootDir, 'data');
  mkdirSync(nativeEnv.dataDir, { recursive: true });
  nativeEnv.database = null;
  nativeEnv.isOpen = false;
  nativeEnv.connected = true;
  nativeEnv.failConfirmSyncOnce = false;
  nativeEnv.httpRequest.mockReset();
  nativeEnv.createAdapter = createSqliteAdapter;
});

afterEach(() => {
  if (nativeEnv.database) {
    nativeEnv.database.close();
    nativeEnv.database = null;
  }
  nativeEnv.isOpen = false;
  rmSync(nativeEnv.rootDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetModules();
});

it('keeps replacement native uploads serialized behind an aborted in-flight POST so remote state stays newest', async () => {
  const { getPendingSync, getReadingState, reconcileBooks, saveLocalProgress, saveServer } =
    await import('../database/database');
  const { KavitaClient } = await import('../kavita/client');
  const { flushProgress } = await import('./sync');

  await saveServer(server);
  await reconcileBooks(server.id, [book]);
  await saveLocalProgress(book, 'epubcfi(/6/2!/4/2)', '//body/p[2]', 0.1);

  let remoteState: { pageNum: number; bookScrollId: string | null } | null = null;
  let resolveOldNativePost!: () => void;
  let resolveOldPostDispatched!: () => void;
  const oldPostDispatched = new Promise<void>((resolve) => {
    resolveOldPostDispatched = resolve;
  });

  nativeEnv.httpRequest.mockImplementation((options: { data?: Record<string, unknown> }) => {
    const body = options.data ?? {};
    const pageNum = Number(body.pageNum ?? 0);
    const bookScrollId = typeof body.bookScrollId === 'string' ? body.bookScrollId : null;
    if (pageNum === 10) {
      resolveOldPostDispatched();
      return new Promise((resolve) => {
        resolveOldNativePost = () => {
          remoteState = { pageNum, bookScrollId };
          resolve({ status: 200, headers: {}, url: '', data: '' });
        };
      });
    }
    remoteState = { pageNum, bookScrollId };
    return Promise.resolve({ status: 200, headers: {}, url: '', data: '' });
  });

  const oldClient = new KavitaClient('https://old.example.com', 'old-key');
  const newClient = new KavitaClient('https://new.example.com', 'new-key');

  const firstCaller = new AbortController();
  const abortedFlush = flushProgress(oldClient, server.id, firstCaller.signal);
  await oldPostDispatched;

  // Caller aborts while the old native CapacitorHttp POST (pageNum: 10) is still in flight.
  firstCaller.abort();
  await expect(abortedFlush).resolves.toBeUndefined();

  // Save newer local progress (pageNum: 25) and start a replacement flush on the new client.
  await saveLocalProgress(book, 'epubcfi(/6/2!/4/10)', '//body/p[10]', 0.25);
  const replacementFlush = flushProgress(newClient, server.id);

  // Give microtasks ample turns: the replacement POST must NOT dispatch before the old native POST settles.
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(1);
  expect(remoteState).toBeNull();

  // Now complete the aborted old native POST after the replacement flush was already queued.
  resolveOldNativePost();
  await expect(replacementFlush).resolves.toBeUndefined();

  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(2);
  expect(remoteState).toEqual({ pageNum: 25, bookScrollId: '//body/p[10]' });
  expect(await getPendingSync(server.id)).toEqual([]);
  expect(await getReadingState(book.id)).toMatchObject({
    cfi: 'epubcfi(/6/2!/4/10)',
    xpath: '//body/p[10]',
    pendingSync: false,
  });
});

it('recovers across a native app restart without re-uploading after SQLite confirmSync fails', async () => {
  const dbBefore = await import('../database/database');
  const { KavitaClient: ClientBefore } = await import('../kavita/client');
  const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushBefore } = await import('./sync');

  await dbBefore.saveServer(server);
  await dbBefore.reconcileBooks(server.id, [book]);
  await dbBefore.saveLocalProgress(book, 'epubcfi(/6/2!/4/8)', '//body/p[8]', 0.4);

  nativeEnv.httpRequest.mockResolvedValue({ status: 200, headers: {}, url: '', data: '' });
  nativeEnv.failConfirmSyncOnce = true;

  await expect(
    flushBefore(new ClientBefore(server.baseUrl, 'native-key'), server.id),
  ).rejects.toThrow('1 reading progress item failed to sync.');

  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(1);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);
  expect(await dbBefore.getPendingSync(server.id)).toHaveLength(1);

  // Simulate process termination and fresh app launch against the same SQLite DB and Directory.Data.
  nativeEnv.database?.close();
  nativeEnv.database = null;
  nativeEnv.isOpen = false;
  vi.resetModules();

  const dbAfter = await import('../database/database');
  const { KavitaClient: ClientAfter } = await import('../kavita/client');
  const { flushProgress: flushAfter } = await import('./sync');

  await expect(
    flushAfter(new ClientAfter(server.baseUrl, 'native-key'), server.id),
  ).resolves.toBeUndefined();

  // No duplicate POST after restart; local confirmation succeeded and cleaned up the journal file.
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(1);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
  expect(await dbAfter.getPendingSync(server.id)).toEqual([]);
  expect(await dbAfter.getReadingState(book.id)).toMatchObject({
    cfi: 'epubcfi(/6/2!/4/8)',
    xpath: '//body/p[8]',
    pendingSync: false,
  });
});

it('records a server-accepted native upload even when the caller aborted before the POST settled', async () => {
  const { getPendingSync, getReadingState, reconcileBooks, saveLocalProgress, saveServer } =
    await import('../database/database');
  const { KavitaClient } = await import('../kavita/client');
  const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress } = await import('./sync');

  await saveServer(server);
  await reconcileBooks(server.id, [book]);
  await saveLocalProgress(book, 'epubcfi(/6/2!/4/6)', '//body/p[6]', 0.3);

  let resolvePost!: () => void;
  let resolveDispatched!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    resolveDispatched = resolve;
  });

  nativeEnv.httpRequest.mockImplementationOnce(() => {
    resolveDispatched();
    return new Promise((resolve) => {
      resolvePost = () => resolve({ status: 200, headers: {}, url: '', data: '' });
    });
  });
  nativeEnv.failConfirmSyncOnce = true;

  const client = new KavitaClient(server.baseUrl, 'native-key');
  const caller = new AbortController();
  const initialFlush = flushProgress(client, server.id, caller.signal);
  await dispatched;

  caller.abort();
  await expect(initialFlush).resolves.toBeUndefined();

  // Server accepts the already-in-flight native POST, while confirmSync fails once with SQLITE_BUSY.
  resolvePost();

  // Replacement flush waits for settlement, sees the persisted unconfirmed upload, and confirms locally without re-POSTing.
  await expect(flushProgress(client, server.id)).resolves.toBeUndefined();
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(1);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
  expect(await getPendingSync(server.id)).toEqual([]);
  expect(await getReadingState(book.id)).toMatchObject({
    cfi: 'epubcfi(/6/2!/4/6)',
    xpath: '//body/p[6]',
    pendingSync: false,
  });
});

it('stops between queued books via beforeNativeRequest when connectivity drops without failing skipped items', async () => {
  const {
    getPendingSync,
    getReadingState,
    getSyncStatus,
    reconcileBooks,
    saveLocalProgress,
    saveServer,
  } = await import('../database/database');
  const { KavitaClient } = await import('../kavita/client');
  const { flushProgress } = await import('./sync');

  const queuedBooks = [
    book,
    ...[30, 31, 32, 33, 34].map((chapterId, index) => ({
      ...book,
      id: `primary:1:${chapterId}`,
      chapterId,
      title: `Native Book ${index + 2}`,
    })),
  ];

  await saveServer(server);
  await reconcileBooks(server.id, queuedBooks);
  for (const [index, entry] of queuedBooks.entries()) {
    await saveLocalProgress(
      entry,
      `epubcfi(/6/${(index + 1) * 2}!/4/${(index + 1) * 4})`,
      `//body/p[${(index + 1) * 4}]`,
      0.1 * (index + 1),
    );
  }

  let online = true;
  let gateCalls = 0;
  nativeEnv.httpRequest.mockImplementation(async () => ({
    status: 200,
    headers: {},
    url: '',
    data: '',
  }));

  const client = new KavitaClient(server.baseUrl, 'native-key', async () => {
    gateCalls += 1;
    if (!online) return false;
    if (gateCalls === 1) {
      online = false;
    }
    return true;
  });
  await expect(flushProgress(client, server.id)).resolves.toBeUndefined();

  // First book uploaded and confirmed; subsequent active-wave workers denied by beforeNativeRequest;
  // tail queued books beyond the 4-worker pool are never visited.
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(1);
  expect(gateCalls).toBeGreaterThanOrEqual(2);
  expect(gateCalls).toBeLessThanOrEqual(4);
  const stillPending = await getPendingSync(server.id);
  expect(stillPending.map((item) => item.bookId)).toEqual(
    queuedBooks.slice(1).map((entry) => entry.id),
  );
  await expect(getSyncStatus(server.id)).resolves.toMatchObject({
    pendingCount: queuedBooks.length - 1,
    failedCount: 0,
    lastError: null,
  });

  online = true;
  await expect(flushProgress(client, server.id)).resolves.toBeUndefined();
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(queuedBooks.length);
  expect(await getPendingSync(server.id)).toEqual([]);
  const lastBook = queuedBooks[queuedBooks.length - 1]!;
  expect(await getReadingState(lastBook.id)).toMatchObject({
    cfi: 'epubcfi(/6/12!/4/24)',
    xpath: '//body/p[24]',
    pendingSync: false,
  });
});

function resetNativeProcess(): void {
  nativeEnv.database?.close();
  nativeEnv.database = null;
  nativeEnv.isOpen = false;
  vi.resetModules();
}

it.each(['mkdir-before-post', 'write-before-post'] as const)(
  'withholds POST on %s, then survives confirmSync failure and fresh-process retries with one POST',
  async (faultKind) => {
    const { Filesystem } = await import('@capacitor/filesystem');
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [book]);
    await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/14)', '//body/p[14]', 0.45);

    let postCount = 0;
    nativeEnv.httpRequest.mockImplementation(async (options: { method?: string }) => {
      if ((options.method ?? 'GET').toUpperCase() === 'POST') {
        postCount += 1;
      }
      return { status: 200, headers: {}, url: '', data: '' };
    });

    if (faultKind === 'mkdir-before-post') {
      vi.mocked(Filesystem.mkdir).mockRejectedValueOnce(new Error('ENOSPC: mkdir failed'));
    } else {
      vi.mocked(Filesystem.writeFile).mockRejectedValueOnce(new Error('ENOSPC: writeFile failed'));
    }
    nativeEnv.failConfirmSyncOnce = true;

    await expect(
      flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');

    expect(postCount).toBe(0);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(existsSync(join(nativeEnv.dataDir, `${UNCONFIRMED_SYNC_FILE_PATH}.tmp`))).toBe(false);
    expect(await dbProcess1.getPendingSync(server.id)).toHaveLength(1);

    // Fresh process #2: journal write recovers, POST succeeds once, receipt persists, confirmSync fails once.
    resetNativeProcess();

    const dbProcess2 = await import('../database/database');
    const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
    const { flushProgress: flushProcess2 } = await import('./sync');

    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');

    expect(postCount).toBe(1);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);
    expect(await dbProcess2.getPendingSync(server.id)).toHaveLength(1);

    // Fresh process #3: durable receipt confirms locally without sending a duplicate POST.
    resetNativeProcess();

    const dbProcess3 = await import('../database/database');
    const { KavitaClient: ClientProcess3 } = await import('../kavita/client');
    const { flushProgress: flushProcess3 } = await import('./sync');

    await expect(
      flushProcess3(new ClientProcess3(server.baseUrl, 'native-key'), server.id),
    ).resolves.toBeUndefined();

    expect(postCount).toBe(1);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(await dbProcess3.getPendingSync(server.id)).toEqual([]);
    expect(await dbProcess3.getReadingState(book.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/14)',
      xpath: '//body/p[14]',
      pendingSync: false,
    });
  },
);

it.each(['mkdir-after-post', 'write-after-post', 'rename-after-post'] as const)(
  'requires a durable receipt on %s, preserves pre-POST intent, and reconciles across confirmSync failure and fresh-process retries with one POST',
  async (faultKind) => {
    const { Filesystem } = await import('@capacitor/filesystem');
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [book]);
    await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/16)', '//body/p[16]', 0.5);

    let remoteProgress = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 0,
      bookScrollId: null as string | null,
      lastModifiedUtc: '2026-09-07T00:00:00.000Z',
    };
    let postCount = 0;
    let getCount = 0;

    nativeEnv.httpRequest.mockImplementation(
      async (options: { url?: string; method?: string; data?: Record<string, unknown> }) => {
        const method = (options.method ?? 'GET').toUpperCase();
        if (method === 'POST' && options.url?.includes('/api/Reader/progress')) {
          postCount += 1;
          const body = options.data ?? {};
          remoteProgress = {
            libraryId: Number(body.libraryId ?? book.libraryId),
            seriesId: Number(body.seriesId ?? book.seriesId),
            volumeId: Number(body.volumeId ?? book.volumeId),
            chapterId: Number(body.chapterId ?? book.chapterId),
            pageNum: Number(body.pageNum ?? 0),
            bookScrollId: typeof body.bookScrollId === 'string' ? body.bookScrollId : null,
            lastModifiedUtc: '2026-09-07T00:10:00.000Z',
          };
          return { status: 200, headers: {}, url: options.url, data: '' };
        }
        if (method === 'GET' && options.url?.includes('/api/Reader/get-progress')) {
          getCount += 1;
          return { status: 200, headers: {}, url: options.url, data: { ...remoteProgress } };
        }
        throw new Error(`Unexpected request: ${method} ${options.url ?? ''}`);
      },
    );

    const baseMkdir = vi.mocked(Filesystem.mkdir).getMockImplementation()!;
    const baseWriteFile = vi.mocked(Filesystem.writeFile).getMockImplementation()!;
    const baseRename = vi.mocked(Filesystem.rename).getMockImplementation()!;
    let mkdirCalls = 0;
    let writeCalls = 0;
    let renameCalls = 0;
    try {
      if (faultKind === 'mkdir-after-post') {
        vi.mocked(Filesystem.writeFile).mockImplementation(async (opts) => {
          writeCalls += 1;
          if (writeCalls === 2) {
            throw new Error('ENOENT: sync directory missing');
          }
          return baseWriteFile(opts);
        });
        vi.mocked(Filesystem.mkdir).mockImplementation(async (opts) => {
          mkdirCalls += 1;
          if (mkdirCalls === 2) {
            throw new Error('EACCES: post-POST mkdir failed');
          }
          return baseMkdir(opts);
        });
      } else if (faultKind === 'write-after-post') {
        vi.mocked(Filesystem.writeFile).mockImplementation(async (opts) => {
          writeCalls += 1;
          if (writeCalls === 2) {
            // Simulate partial/corrupt staging write before ENOSPC.
            const partialTarget = join(nativeEnv.dataDir, opts.path);
            mkdirSync(dirname(partialTarget), { recursive: true });
            writeFileSync(partialTarget, '{corrupt', 'utf8');
            throw new Error('ENOSPC: post-POST receipt write failed');
          }
          return baseWriteFile(opts);
        });
      } else {
        vi.mocked(Filesystem.rename).mockImplementation(async (opts) => {
          renameCalls += 1;
          if (renameCalls === 2) {
            throw new Error('EIO: post-POST rename failed');
          }
          return baseRename(opts);
        });
      }
      nativeEnv.failConfirmSyncOnce = true;

      // Process #1: pre-POST intent persists, POST succeeds (postCount === 1), receipt write fails -> confirmSync withheld.
      await expect(
        flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
      ).rejects.toThrow('1 reading progress item failed to sync.');

      expect(postCount).toBe(1);
      expect(getCount).toBe(0);
      expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);
      expect(existsSync(join(nativeEnv.dataDir, `${UNCONFIRMED_SYNC_FILE_PATH}.tmp`))).toBe(false);
      expect(await dbProcess1.getPendingSync(server.id)).toHaveLength(1);

      // Fresh process #2: reconciles surviving intent via GET, upgrades to durable receipt without re-POSTing, then hits confirmSync SQLITE_BUSY.
      resetNativeProcess();

      const dbProcess2 = await import('../database/database');
      const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
      const { flushProgress: flushProcess2 } = await import('./sync');

      await expect(
        flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
      ).rejects.toThrow('1 reading progress item failed to sync.');

      expect(postCount).toBe(1);
      expect(getCount).toBe(1);
      expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);
      expect(await dbProcess2.getPendingSync(server.id)).toHaveLength(1);

      // Fresh process #3: durable receipt confirms locally without another GET or POST.
      resetNativeProcess();

      const dbProcess3 = await import('../database/database');
      const { KavitaClient: ClientProcess3 } = await import('../kavita/client');
      const { flushProgress: flushProcess3 } = await import('./sync');

      await expect(
        flushProcess3(new ClientProcess3(server.baseUrl, 'native-key'), server.id),
      ).resolves.toBeUndefined();

      expect(postCount).toBe(1);
      expect(getCount).toBe(1);
      expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
      expect(await dbProcess3.getPendingSync(server.id)).toEqual([]);
      expect(await dbProcess3.getReadingState(book.id)).toMatchObject({
        cfi: 'epubcfi(/6/2!/4/16)',
        xpath: '//body/p[16]',
        pendingSync: false,
      });
    } finally {
      vi.mocked(Filesystem.mkdir).mockImplementation(baseMkdir);
      vi.mocked(Filesystem.writeFile).mockImplementation(baseWriteFile);
      vi.mocked(Filesystem.rename).mockImplementation(baseRename);
    }
  },
);

it('reconciles a surviving pre-POST intent when the prior POST never reached Kavita and uploads once', async () => {
  const dbProcess1 = await import('../database/database');
  const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
  const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

  await dbProcess1.saveServer(server);
  await dbProcess1.reconcileBooks(server.id, [book]);
  await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/20)', '//body/p[20]', 0.6);

  let failFirstPost = true;
  let postCount = 0;
  let getCount = 0;
  let remoteProgress = {
    libraryId: book.libraryId,
    seriesId: book.seriesId,
    volumeId: book.volumeId,
    chapterId: book.chapterId,
    pageNum: 0,
    bookScrollId: null as string | null,
    lastModifiedUtc: '0001-01-01T00:00:00',
  };

  nativeEnv.httpRequest.mockImplementation(
    async (options: { url?: string; method?: string; data?: Record<string, unknown> }) => {
      const method = (options.method ?? 'GET').toUpperCase();
      if (method === 'POST' && options.url?.includes('/api/Reader/progress')) {
        if (failFirstPost) {
          failFirstPost = false;
          throw new Error('Socket closed before request reached Kavita');
        }
        postCount += 1;
        const body = options.data ?? {};
        remoteProgress = {
          libraryId: Number(body.libraryId ?? book.libraryId),
          seriesId: Number(body.seriesId ?? book.seriesId),
          volumeId: Number(body.volumeId ?? book.volumeId),
          chapterId: Number(body.chapterId ?? book.chapterId),
          pageNum: Number(body.pageNum ?? 0),
          bookScrollId: typeof body.bookScrollId === 'string' ? body.bookScrollId : null,
          lastModifiedUtc: '2026-09-07T00:20:00.000Z',
        };
        return { status: 200, headers: {}, url: options.url, data: '' };
      }
      if (method === 'GET' && options.url?.includes('/api/Reader/get-progress')) {
        getCount += 1;
        return { status: 200, headers: {}, url: options.url, data: { ...remoteProgress } };
      }
      throw new Error(`Unexpected request: ${method} ${options.url ?? ''}`);
    },
  );

  await expect(
    flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
  ).rejects.toThrow('1 reading progress item failed to sync.');

  expect(postCount).toBe(0);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);

  resetNativeProcess();

  const dbProcess2 = await import('../database/database');
  const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
  const { flushProgress: flushProcess2 } = await import('./sync');

  await expect(
    flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
  ).resolves.toBeUndefined();

  expect(getCount).toBe(1);
  expect(postCount).toBe(1);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
  expect(await dbProcess2.getPendingSync(server.id)).toEqual([]);
  expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
    cfi: 'epubcfi(/6/2!/4/20)',
    xpath: '//body/p[20]',
    pendingSync: false,
  });
});

it('does not treat a differing remote position under clock skew as an accepted receipt for an interrupted intent', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'));
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

    // Server clock is skewed 2 hours ahead of the device clock on an older chapter position.
    let remoteProgress = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 5,
      bookScrollId: '//body/p[5]' as string | null,
      lastModifiedUtc: '2026-09-07T12:00:00.000Z',
    };

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [book]);
    await dbProcess1.saveRemoteProgress(book, remoteProgress, null, 'epubcfi(/6/2!/4/5)');
    await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/25)', '//body/p[25]', 0.25);
    let failPost = true;
    let postCount = 0;
    let getCount = 0;

    nativeEnv.httpRequest.mockImplementation(
      async (options: { url?: string; method?: string; data?: Record<string, unknown> }) => {
        const method = (options.method ?? 'GET').toUpperCase();
        if (method === 'POST' && options.url?.includes('/api/Reader/progress')) {
          if (failPost) {
            throw new Error('Connection reset before POST reached Kavita');
          }
          postCount += 1;
          const body = options.data ?? {};
          remoteProgress = {
            libraryId: Number(body.libraryId ?? book.libraryId),
            seriesId: Number(body.seriesId ?? book.seriesId),
            volumeId: Number(body.volumeId ?? book.volumeId),
            chapterId: Number(body.chapterId ?? book.chapterId),
            pageNum: Number(body.pageNum ?? 0),
            bookScrollId: typeof body.bookScrollId === 'string' ? body.bookScrollId : null,
            lastModifiedUtc: '2026-09-07T12:01:00.000Z',
          };
          return { status: 200, headers: {}, url: options.url, data: '' };
        }
        if (method === 'GET' && options.url?.includes('/api/Reader/get-progress')) {
          getCount += 1;
          return { status: 200, headers: {}, url: options.url, data: { ...remoteProgress } };
        }
        throw new Error(`Unexpected request: ${method} ${options.url ?? ''}`);
      },
    );

    await expect(
      flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');
    expect(postCount).toBe(0);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);

    // Retry while POST still fails: GET sees skewed future timestamp on page 5, must NOT confirm locally.
    resetNativeProcess();
    const dbProcess2 = await import('../database/database');
    const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
    const { flushProgress: flushProcess2 } = await import('./sync');

    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');
    expect(getCount).toBe(1);
    expect(postCount).toBe(0);
    expect(await dbProcess2.getPendingSync(server.id)).toHaveLength(1);
    expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
      xpath: '//body/p[25]',
      pendingSync: true,
    });

    // Once POST can reach Kavita, local progress uploads and confirms cleanly.
    failPost = false;
    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).resolves.toBeUndefined();

    expect(getCount).toBe(2);
    expect(postCount).toBe(1);
    expect(remoteProgress).toMatchObject({
      pageNum: 25,
      bookScrollId: '//body/p[25]',
    });
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(await dbProcess2.getPendingSync(server.id)).toEqual([]);
    expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
      xpath: '//body/p[25]',
      serverPageNum: 25,
      serverXpath: '//body/p[25]',
      pendingSync: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps receipt confirmation separate from conflict resolution when another device writes genuine newer remote progress', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'));
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [book]);
    await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/20)', '//body/p[20]', 0.2);

    let remoteProgress = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 0,
      bookScrollId: null as string | null,
      lastModifiedUtc: '0001-01-01T00:00:00',
    };
    let failFirstPost = true;
    let postCount = 0;
    let getCount = 0;

    nativeEnv.httpRequest.mockImplementation(
      async (options: { url?: string; method?: string; data?: Record<string, unknown> }) => {
        const method = (options.method ?? 'GET').toUpperCase();
        if (method === 'POST' && options.url?.includes('/api/Reader/progress')) {
          if (failFirstPost) {
            failFirstPost = false;
            throw new Error('Interrupted before POST reached Kavita');
          }
          postCount += 1;
          const body = options.data ?? {};
          remoteProgress = {
            libraryId: Number(body.libraryId ?? book.libraryId),
            seriesId: Number(body.seriesId ?? book.seriesId),
            volumeId: Number(body.volumeId ?? book.volumeId),
            chapterId: Number(body.chapterId ?? book.chapterId),
            pageNum: Number(body.pageNum ?? 0),
            bookScrollId: typeof body.bookScrollId === 'string' ? body.bookScrollId : null,
            lastModifiedUtc: '2026-09-07T10:07:00.000Z',
          };
          return { status: 200, headers: {}, url: options.url, data: '' };
        }
        if (method === 'GET' && options.url?.includes('/api/Reader/get-progress')) {
          getCount += 1;
          return { status: 200, headers: {}, url: options.url, data: { ...remoteProgress } };
        }
        throw new Error(`Unexpected request: ${method} ${options.url ?? ''}`);
      },
    );

    // Process #1 writes pre-POST intent at 10:00Z, then fails before POST reaches Kavita.
    await expect(
      flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');
    expect(postCount).toBe(0);

    // Another device genuinely advances remote progress at 10:05Z while local intent is interrupted.
    vi.setSystemTime(new Date('2026-09-07T10:06:00.000Z'));
    remoteProgress = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-07T10:05:00.000Z',
    };

    // Process #2 reconciles the surviving intent via GET: must clear the stale intent, skip POST, and keep pendingSync true.
    resetNativeProcess();
    const dbProcess2 = await import('../database/database');
    const { chooseOpenProgress } = await import('./conflict');
    const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
    const { flushProgress: flushProcess2 } = await import('./sync');

    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).resolves.toBeUndefined();

    expect(getCount).toBe(1);
    expect(postCount).toBe(0);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(remoteProgress).toMatchObject({
      pageNum: 80,
      bookScrollId: '//body/p[80]',
    });

    // Follow-up background/post-refresh flushes before conflict resolution still send zero POSTs.
    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).resolves.toBeUndefined();
    expect(getCount).toBe(1);
    expect(postCount).toBe(0);

    const pendingAfterReconcile = await dbProcess2.getPendingSync(server.id);
    expect(pendingAfterReconcile).toHaveLength(1);
    const localState = await dbProcess2.getReadingState(book.id);
    expect(localState).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/20)',
      xpath: '//body/p[20]',
      pendingSync: true,
    });

    // Because pendingSync was preserved instead of falsely confirmed or overwritten, open-progress resolution surfaces 'conflict'.
    expect(chooseOpenProgress(localState, remoteProgress, book.pages, false)).toBe('conflict');

    // Adopting the remote position via conflict resolution clears the queue row and updates reading_state.
    await expect(
      dbProcess2.acceptRemoteProgress(
        book,
        remoteProgress,
        pendingAfterReconcile[0]!.revision,
        pendingAfterReconcile[0]!.updatedAt,
      ),
    ).resolves.toBe(true);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(await dbProcess2.getPendingSync(server.id)).toEqual([]);
    expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
      xpath: '//body/p[80]',
      pendingSync: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(['reset-empty', 'reset-replacement', 'remove-empty', 'remove-replacement'] as const)(
  'does not recreate journal or overwrite replacement data when a held native POST succeeds after %s',
  async (scenario) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'));
      const {
        getPendingSync,
        getReadingState,
        getServer,
        reconcileBooks,
        removeServer,
        resetLocalDatabase,
        saveLocalProgress,
        saveServer,
      } = await import('../database/database');
      const { KavitaClient } = await import('../kavita/client');
      const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress } = await import('./sync');

      await saveServer(server);
      await reconcileBooks(server.id, [book]);
      await saveLocalProgress(book, 'epubcfi(/6/2!/4/15)', '//body/p[15]', 0.15);

      let resolveHeldPost!: () => void;
      let resolveDispatched!: () => void;
      const postDispatched = new Promise<void>((resolve) => {
        resolveDispatched = resolve;
      });

      nativeEnv.httpRequest.mockImplementationOnce((options: { url?: string }) => {
        resolveDispatched();
        return new Promise((resolve) => {
          resolveHeldPost = () =>
            resolve({ status: 200, headers: {}, url: options.url ?? '', data: '' });
        });
      });

      // Start an un-aborted flush (as on ordinary reader closure or backgrounding) and hold the POST.
      const client = new KavitaClient(server.baseUrl, 'native-key');
      const inFlightFlush = flushProgress(client, server.id);
      await postDispatched;
      expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);

      if (scenario === 'reset-empty' || scenario === 'reset-replacement') {
        await resetLocalDatabase();
        expect(existsSync(nativeEnv.databasePath)).toBe(false);
        expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
      } else {
        await removeServer(server.id);
        expect(await getServer()).toBeNull();
        expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
      }

      if (scenario === 'reset-replacement' || scenario === 'remove-replacement') {
        // Seed replacement data at the exact same timestamp and revision=1 to verify epoch isolation.
        const replacementServer = {
          ...server,
          baseUrl: 'https://replacement.example.com',
        };
        await saveServer(replacementServer);
        await reconcileBooks(replacementServer.id, [book]);
        await saveLocalProgress(book, 'epubcfi(/6/2!/4/75)', '//body/p[75]', 0.75);
      }

      // Release 200 OK from the held pre-teardown native POST.
      resolveHeldPost();
      await expect(inFlightFlush).resolves.toBeUndefined();

      expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
      expect(existsSync(join(nativeEnv.dataDir, `${UNCONFIRMED_SYNC_FILE_PATH}.tmp`))).toBe(false);

      if (scenario === 'reset-empty') {
        expect(existsSync(nativeEnv.databasePath)).toBe(false);
      } else if (scenario === 'remove-empty') {
        expect(await getServer()).toBeNull();
        expect(await getPendingSync(server.id)).toEqual([]);
        expect(await getReadingState(book.id)).toBeNull();
      } else {
        expect(await getServer()).toMatchObject({
          id: server.id,
          baseUrl: 'https://replacement.example.com',
        });
        const replacementPending = await getPendingSync(server.id);
        expect(replacementPending).toHaveLength(1);
        expect(JSON.parse(replacementPending[0]!.payload)).toMatchObject({
          pageNum: 75,
          bookScrollId: '//body/p[75]',
        });
        expect(await getReadingState(book.id)).toMatchObject({
          cfi: 'epubcfi(/6/2!/4/75)',
          xpath: '//body/p[75]',
          pendingSync: true,
        });
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it('uploads pending local progress after conflict resolution acknowledges the newer remote baseline', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'));
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { flushProgress: flushProcess1 } = await import('./sync');

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [book]);
    await dbProcess1.saveLocalProgress(book, 'epubcfi(/6/2!/4/20)', '//body/p[20]', 0.2);

    let failFirstPost = true;
    let postCount = 0;
    let remoteProgress = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]' as string | null,
      lastModifiedUtc: '2026-09-07T10:05:00.000Z',
    };

    nativeEnv.httpRequest.mockImplementation(
      async (options: { url?: string; method?: string; data?: Record<string, unknown> }) => {
        const method = (options.method ?? 'GET').toUpperCase();
        if (method === 'POST' && options.url?.includes('/api/Reader/progress')) {
          if (failFirstPost) {
            failFirstPost = false;
            throw new Error('Interrupted before POST reached Kavita');
          }
          postCount += 1;
          const body = options.data ?? {};
          remoteProgress = {
            libraryId: Number(body.libraryId ?? book.libraryId),
            seriesId: Number(body.seriesId ?? book.seriesId),
            volumeId: Number(body.volumeId ?? book.volumeId),
            chapterId: Number(body.chapterId ?? book.chapterId),
            pageNum: Number(body.pageNum ?? 0),
            bookScrollId: typeof body.bookScrollId === 'string' ? body.bookScrollId : null,
            lastModifiedUtc: '2026-09-07T10:08:00.000Z',
          };
          return { status: 200, headers: {}, url: options.url, data: '' };
        }
        if (method === 'GET' && options.url?.includes('/api/Reader/get-progress')) {
          return { status: 200, headers: {}, url: options.url, data: { ...remoteProgress } };
        }
        throw new Error(`Unexpected request: ${method} ${options.url ?? ''}`);
      },
    );

    await expect(
      flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');

    vi.setSystemTime(new Date('2026-09-07T10:06:00.000Z'));
    resetNativeProcess();
    const dbProcess2 = await import('../database/database');
    const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
    const { flushProgress: flushProcess2 } = await import('./sync');
    const client = new ClientProcess2(server.baseUrl, 'native-key');

    await expect(flushProcess2(client, server.id)).resolves.toBeUndefined();
    expect(postCount).toBe(0);

    const localState = await dbProcess2.getReadingState(book.id);
    expect(localState?.pendingSync).toBe(true);
    await expect(
      dbProcess2.acknowledgeConflictBaseline(book, remoteProgress, localState!),
    ).resolves.toBe(true);
    expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
      serverPageNum: 80,
      serverXpath: '//body/p[80]',
      pendingSync: true,
    });

    await expect(flushProcess2(client, server.id)).resolves.toBeUndefined();
    expect(postCount).toBe(1);
    expect(remoteProgress).toMatchObject({
      pageNum: 20,
      bookScrollId: '//body/p[20]',
    });
    expect(await dbProcess2.getReadingState(book.id)).toMatchObject({
      serverPageNum: 20,
      serverXpath: '//body/p[20]',
      pendingSync: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(['volume-refresh', 'incompatible-spine', 'multi-file-rekey'] as const)(
  'confirms a file-backed accepted receipt across %s after SQLITE_BUSY without re-uploading',
  async (scenario) => {
    const dbProcess1 = await import('../database/database');
    const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
    const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

    const initialBook =
      scenario === 'incompatible-spine'
        ? {
            ...book,
            downloadPath: 'books/primary-1-10.epub',
            downloadStatus: 'available' as const,
            fileSize: 4096,
            remoteFileSize: 4096,
            downloadedBytes: 4096,
            downloadedPages: 100,
          }
        : book;

    await dbProcess1.saveServer(server);
    await dbProcess1.reconcileBooks(server.id, [initialBook]);
    await dbProcess1.saveLocalProgress(
      initialBook,
      'epubcfi(/6/2!/4/8)',
      '//body/DocFragment[8]/body/p[2]',
      0.4,
      7,
    );

    let postCount = 0;
    let acceptedBody = null as { pageNum?: number; bookScrollId?: string | null } | null;
    nativeEnv.httpRequest.mockImplementation(
      async (options: { method?: string; data?: Record<string, unknown> }) => {
        if ((options.method ?? 'GET').toUpperCase() === 'POST') {
          postCount += 1;
          acceptedBody = { ...(options.data ?? {}) } as {
            pageNum?: number;
            bookScrollId?: string | null;
          };
        }
        return { status: 200, headers: {}, url: '', data: '' };
      },
    );
    nativeEnv.failConfirmSyncOnce = true;

    await expect(
      flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
    ).rejects.toThrow('1 reading progress item failed to sync.');

    expect(postCount).toBe(1);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);

    if (scenario === 'volume-refresh') {
      await dbProcess1.reconcileBooks(server.id, [{ ...initialBook, volumeId: 22 }]);
    } else if (scenario === 'incompatible-spine') {
      await dbProcess1.reconcileBooks(server.id, [
        {
          ...initialBook,
          pages: 150,
          fileSize: 8192,
          remoteFileSize: 8192,
        },
      ]);
    } else {
      await dbProcess1.reconcileBooks(server.id, [
        {
          ...initialBook,
          id: 'primary:1:10:501',
          fileId: 501,
          chapterEpubIndex: 0,
          multiFileChapter: true,
          syncProgress: true,
        },
      ]);
    }

    resetNativeProcess();
    const dbProcess2 = await import('../database/database');
    const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
    const { flushProgress: flushProcess2 } = await import('./sync');

    await expect(
      flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
    ).resolves.toBeUndefined();

    expect(postCount).toBe(1);
    expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
    expect(await dbProcess2.getPendingSync(server.id)).toEqual([]);

    const finalBookId = scenario === 'multi-file-rekey' ? 'primary:1:10:501' : initialBook.id;
    expect(await dbProcess2.getReadingState(finalBookId)).toMatchObject({
      serverPageNum: Number(acceptedBody?.pageNum),
      serverXpath: acceptedBody?.bookScrollId ?? null,
      pendingSync: false,
    });
  },
);

it('deletes unconfirmed upload receipts when reconcileBooks disables syncProgress on a multi-file split', async () => {
  const db = await import('../database/database');
  const { KavitaClient } = await import('../kavita/client');
  const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress } = await import('./sync');

  await db.saveServer(server);
  await db.reconcileBooks(server.id, [
    {
      ...book,
      id: 'primary:1:10:501',
      fileId: 501,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    },
  ]);
  await db.saveLocalProgress(
    {
      ...book,
      id: 'primary:1:10:501',
      fileId: 501,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    },
    'epubcfi(/6/2!/4/4)',
    '//body/p[4]',
    0.2,
  );

  nativeEnv.httpRequest.mockResolvedValue({ status: 200, headers: {}, url: '', data: '' });
  nativeEnv.failConfirmSyncOnce = true;

  await expect(
    flushProgress(new KavitaClient(server.baseUrl, 'native-key'), server.id),
  ).rejects.toThrow('1 reading progress item failed to sync.');
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);

  await db.reconcileBooks(server.id, [
    {
      ...book,
      id: 'primary:1:10:500',
      fileId: 500,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    },
    {
      ...book,
      id: 'primary:1:10:501',
      fileId: 501,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
    },
  ]);

  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
  expect(await db.getPendingSync(server.id)).toEqual([]);
  expect(await db.getReadingState('primary:1:10:501')).toMatchObject({
    pendingSync: false,
  });
});

it('coalesces overlapping native journal mutations into one atomic write and never resolves before disk persistence', async () => {
  const { Filesystem } = await import('@capacitor/filesystem');
  const { deleteUnconfirmedUpload, getUnconfirmedUpload, recordUnconfirmedUpload } =
    await import('./unconfirmed-uploads');

  const baseWriteFile = vi.mocked(Filesystem.writeFile).getMockImplementation()!;
  const baseRename = vi.mocked(Filesystem.rename).getMockImplementation()!;

  let writeCalls = 0;
  let renameCalls = 0;
  let firstWriteStartedResolve!: () => void;
  const firstWriteStarted = new Promise<void>((resolve) => {
    firstWriteStartedResolve = resolve;
  });
  let releaseFirstWrite!: () => void;
  const firstWriteGate = new Promise<void>((resolve) => {
    releaseFirstWrite = resolve;
  });
  let secondRenameCompleted = false;

  vi.mocked(Filesystem.writeFile).mockImplementation(async (opts) => {
    writeCalls += 1;
    if (writeCalls === 1) {
      firstWriteStartedResolve();
      await firstWriteGate;
    }
    return baseWriteFile(opts);
  });
  vi.mocked(Filesystem.rename).mockImplementation(async (opts) => {
    renameCalls += 1;
    const result = await baseRename(opts);
    if (renameCalls === 2) {
      secondRenameCompleted = true;
    }
    return result;
  });

  try {
    const firstWrite = recordUnconfirmedUpload(server.id, 'book-a', {
      status: 'intent',
      revision: 1,
      updatedAt: '2026-09-07T00:00:00.000Z',
      payload: '{"chapterId":1,"pageNum":1}',
    });
    await firstWriteStarted;

    // Enqueue 3 overlapping mutations while the first filesystem write is active.
    const resolvedBeforeRename: string[] = [];
    const writeB = recordUnconfirmedUpload(server.id, 'book-b', {
      status: 'intent',
      revision: 1,
      updatedAt: '2026-09-07T00:00:01.000Z',
      payload: '{"chapterId":2,"pageNum":2}',
    }).then(() => {
      if (!secondRenameCompleted) resolvedBeforeRename.push('book-b');
    });
    const writeC = recordUnconfirmedUpload(server.id, 'book-c', {
      status: 'accepted',
      revision: 1,
      updatedAt: '2026-09-07T00:00:02.000Z',
      payload: '{"chapterId":3,"pageNum":3}',
      serverUpdatedAt: '2026-09-07T00:00:03.000Z',
    }).then(() => {
      if (!secondRenameCompleted) resolvedBeforeRename.push('book-c');
    });
    const deleteA = deleteUnconfirmedUpload(server.id, 'book-a').then(() => {
      if (!secondRenameCompleted) resolvedBeforeRename.push('delete-a');
    });

    releaseFirstWrite();
    await Promise.all([firstWrite, writeB, writeC, deleteA]);

    expect(writeCalls).toBe(2);
    expect(renameCalls).toBe(2);
    expect(resolvedBeforeRename).toEqual([]);
    expect(await getUnconfirmedUpload(server.id, 'book-a')).toBeUndefined();
    expect(await getUnconfirmedUpload(server.id, 'book-b')).toMatchObject({ status: 'intent' });
    expect(await getUnconfirmedUpload(server.id, 'book-c')).toMatchObject({ status: 'accepted' });

    // Verify failure propagation: when a coalesced write fails, all callers reject and in-memory state stays unchanged.
    vi.mocked(Filesystem.writeFile).mockRejectedValueOnce(new Error('ENOSPC: disk full'));
    const failD = recordUnconfirmedUpload(server.id, 'book-d', {
      status: 'intent',
      revision: 1,
      updatedAt: '2026-09-07T00:00:04.000Z',
      payload: '{"chapterId":4,"pageNum":4}',
    });
    const failE = recordUnconfirmedUpload(server.id, 'book-e', {
      status: 'intent',
      revision: 1,
      updatedAt: '2026-09-07T00:00:05.000Z',
      payload: '{"chapterId":5,"pageNum":5}',
    });
    await expect(failD).rejects.toThrow('ENOSPC: disk full');
    await expect(failE).rejects.toThrow('ENOSPC: disk full');
    expect(await getUnconfirmedUpload(server.id, 'book-d')).toBeUndefined();
    expect(await getUnconfirmedUpload(server.id, 'book-e')).toBeUndefined();
  } finally {
    vi.mocked(Filesystem.writeFile).mockImplementation(baseWriteFile);
    vi.mocked(Filesystem.rename).mockImplementation(baseRename);
  }
});

it('caches native directory creation once per cold session, resets on clearUnconfirmedUploads, and runs getActivePendingSyncItem once per fresh book', async () => {
  const { Filesystem } = await import('@capacitor/filesystem');
  const db = await import('../database/database');
  const { KavitaClient } = await import('../kavita/client');
  const { clearUnconfirmedUploads, flushProgress } = await import('./sync');

  let activeItemQueries = 0;
  const baseAdapterFactory = nativeEnv.createAdapter!;
  nativeEnv.createAdapter = () => {
    const adapter = baseAdapterFactory() as {
      query: (statement: string, values?: unknown[]) => Promise<{ values: unknown[] }>;
    };
    return {
      ...adapter,
      async query(statement: string, values?: unknown[]) {
        if (statement.includes('sync_queue.book_id=? AND sync_queue.revision=?')) {
          activeItemQueries += 1;
        }
        return adapter.query(statement, values);
      },
    };
  };

  const books = Array.from({ length: 6 }, (_, index) => ({
    ...book,
    id: `primary:1:${100 + index}`,
    chapterId: 100 + index,
    title: `Batch Book ${index + 1}`,
  }));

  await db.saveServer(server);
  await db.reconcileBooks(server.id, books);
  for (const [index, entry] of books.entries()) {
    await db.saveLocalProgress(
      entry,
      `epubcfi(/6/2!/4/${index + 2})`,
      `//body/p[${index + 2}]`,
      0.1 * (index + 1),
    );
  }

  vi.mocked(Filesystem.mkdir).mockClear();
  nativeEnv.httpRequest.mockResolvedValue({ status: 200, headers: {}, url: '', data: '' });

  await expect(
    flushProgress(new KavitaClient(server.baseUrl, 'native-key'), server.id),
  ).resolves.toBeUndefined();

  expect(vi.mocked(Filesystem.mkdir)).toHaveBeenCalledTimes(1);
  expect(activeItemQueries).toBe(books.length);
  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(books.length);

  // Clearing unconfirmed uploads resets the directory cache so the next write re-verifies the directory.
  await clearUnconfirmedUploads(server.id);
  await db.saveLocalProgress(books[0]!, 'epubcfi(/6/2!/4/50)', '//body/p[50]', 0.5);
  await expect(
    flushProgress(new KavitaClient(server.baseUrl, 'native-key'), server.id),
  ).resolves.toBeUndefined();
  expect(vi.mocked(Filesystem.mkdir)).toHaveBeenCalledTimes(2);
});

it('isolates SQLITE_BUSY on one book during a concurrent native flush and recovers on retry without duplicate POSTs', async () => {
  const dbProcess1 = await import('../database/database');
  const { KavitaClient: ClientProcess1 } = await import('../kavita/client');
  const { UNCONFIRMED_SYNC_FILE_PATH, flushProgress: flushProcess1 } = await import('./sync');

  const books = Array.from({ length: 6 }, (_, index) => ({
    ...book,
    id: `primary:1:${200 + index}`,
    chapterId: 200 + index,
    title: `Concurrent Book ${index + 1}`,
  }));

  await dbProcess1.saveServer(server);
  await dbProcess1.reconcileBooks(server.id, books);
  for (const [index, entry] of books.entries()) {
    await dbProcess1.saveLocalProgress(
      entry,
      `epubcfi(/6/2!/4/${index + 2})`,
      `//body/p[${index + 2}]`,
      0.1 * (index + 1),
    );
  }

  nativeEnv.httpRequest.mockResolvedValue({ status: 200, headers: {}, url: '', data: '' });
  nativeEnv.failConfirmSyncOnce = true;

  await expect(
    flushProcess1(new ClientProcess1(server.baseUrl, 'native-key'), server.id),
  ).rejects.toThrow('1 reading progress item failed to sync.');

  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(books.length);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(true);
  expect(await dbProcess1.getPendingSync(server.id)).toHaveLength(1);

  // Restart process and retry: busy book confirms from its durable receipt with zero extra POSTs.
  resetNativeProcess();
  const dbProcess2 = await import('../database/database');
  const { KavitaClient: ClientProcess2 } = await import('../kavita/client');
  const { flushProgress: flushProcess2 } = await import('./sync');

  await expect(
    flushProcess2(new ClientProcess2(server.baseUrl, 'native-key'), server.id),
  ).resolves.toBeUndefined();

  expect(nativeEnv.httpRequest).toHaveBeenCalledTimes(books.length);
  expect(existsSync(join(nativeEnv.dataDir, UNCONFIRMED_SYNC_FILE_PATH))).toBe(false);
  expect(await dbProcess2.getPendingSync(server.id)).toEqual([]);
});

it('round-trips large multi-byte UTF-8 journal payloads through chunked base64 encoding', async () => {
  const { recordUnconfirmedUpload } = await import('./unconfirmed-uploads');
  const largePayload = JSON.stringify({
    chapterId: 99,
    pageNum: 42,
    bookScrollId: `//body/p[${'日本語📖'.repeat(4000)}]`,
  });

  await recordUnconfirmedUpload(server.id, 'primary:1:99', {
    status: 'accepted',
    revision: 1,
    updatedAt: '2026-09-07T00:00:00.000Z',
    payload: largePayload,
    serverUpdatedAt: '2026-09-07T00:00:01.000Z',
  });

  resetNativeProcess();
  const { getUnconfirmedUpload } = await import('./unconfirmed-uploads');
  const reloaded = await getUnconfirmedUpload(server.id, 'primary:1:99');
  expect(reloaded).toMatchObject({
    status: 'accepted',
    revision: 1,
    payload: largePayload,
  });
});
