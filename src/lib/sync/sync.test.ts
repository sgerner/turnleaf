// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  deleteBookAnnotation,
  deleteBookBookmark,
  getBookAnnotations,
  getBookBookmarks,
  getSyncStatus,
  reconcileBookAnnotations,
  reconcileBooks,
  renameBookBookmark,
  saveBookAnnotation,
  saveBookBookmark,
  saveLocalProgress,
  updateBookAnnotationNote,
} from '../database/database';
import { KavitaError } from '../kavita/client';
import type { KavitaAnnotation } from '../kavita/types';
import { flushProgress, syncBookStudyData, syncLibraryAnnotations } from './sync';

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

it('flushes offline annotation and PToC bookmark creates, edits, and deletes idempotently', async () => {
  await reconcileBooks('server', [book]);
  const createdAnnotation = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    endingXPath: '//body/DocFragment[1]/body/p[1]',
    pageNumber: 0,
    excerpt: 'Offline highlight',
    note: 'Offline note',
  });
  const createdBookmark = await saveBookBookmark(book.id, {
    cfi: 'epubcfi(/6/2!/4/2)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    href: 'ch1.xhtml',
    percentage: 0.1,
    pageNumber: 0,
    label: 'Offline bookmark',
  });

  const remoteAnnotation = {
    id: 99,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[1]/body/p[1]',
    endingXPath: '//body/DocFragment[1]/body/p[1]',
    selectedText: 'Offline highlight',
    comment: '',
    commentHtml: '<p>Offline note</p>',
    commentPlainText: 'Offline note',
    chapterTitle: null,
    context: 'Offline highlight',
    highlightCount: 17,
    containsSpoiler: false,
    pageNumber: 0,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-07T00:00:00Z',
    lastModifiedUtc: '2026-09-07T00:00:00Z',
  };

  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    createAnnotation: vi.fn().mockResolvedValue(remoteAnnotation),
    updateAnnotation: vi.fn().mockImplementation(async (input: { note: string }) => ({
      ...remoteAnnotation,
      commentPlainText: input.note,
    })),
    deleteAnnotation: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn().mockResolvedValue([]),
    createPersonalToc: vi
      .fn()
      // First call simulates duplicate 400 retry recovery from an earlier interrupted response
      .mockRejectedValueOnce(new KavitaError('Duplicate PToC', 'server', 400))
      .mockResolvedValue(undefined),
    deletePersonalToc: vi.fn().mockResolvedValue(undefined),
    getPersonalToc: vi.fn().mockResolvedValue([
      {
        id: 77,
        chapterId: 1,
        pageNumber: 0,
        title: 'Offline bookmark',
        bookScrollId: '//body/DocFragment[1]/body/p[1]',
        selectedText: null,
        chapterTitle: null,
      },
    ]),
  };

  await flushProgress(client as never, 'server');
  expect(client.createAnnotation).toHaveBeenCalledOnce();
  expect(client.createPersonalToc).toHaveBeenCalledOnce();
  await expect(getSyncStatus('server')).resolves.toMatchObject({ pendingCount: 0, failedCount: 0 });

  // Edit note + rename bookmark offline, then flush
  await updateBookAnnotationNote(book.id, createdAnnotation!.id, 'Updated note');
  await renameBookBookmark(book.id, createdBookmark!.id, 'Renamed bookmark');
  await flushProgress(client as never, 'server');

  expect(client.updateAnnotation).toHaveBeenCalledWith(
    expect.objectContaining({ id: 99, note: 'Updated note' }),
  );
  expect(client.deletePersonalToc).toHaveBeenCalledWith(1, 0, 'Offline bookmark');
  expect(client.createPersonalToc).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: 'Renamed bookmark', pageNumber: 0 }),
  );

  // Delete both offline, then flush
  await deleteBookAnnotation(book.id, createdAnnotation!.id);
  await deleteBookBookmark(book.id, createdBookmark!.id);
  await flushProgress(client as never, 'server');

  expect(client.deleteAnnotation).toHaveBeenCalledWith(99);
  expect(client.deletePersonalToc).toHaveBeenLastCalledWith(1, 0, 'Renamed bookmark');
  await expect(getBookAnnotations(book.id)).resolves.toEqual([]);
  await expect(getBookBookmarks(book.id)).resolves.toEqual([]);
});

it('syncs open-book and library-wide study data while preserving unsynced local edits', async () => {
  await reconcileBooks('server', [book]);
  await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    pageNumber: 0,
    excerpt: 'Pending local quote',
    note: 'Pending note',
  });

  const remoteFromKavita = {
    id: 201,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[2]/body/p[3]',
    endingXPath: '//body/DocFragment[2]/body/p[3]',
    selectedText: 'Remote Kavita highlight',
    comment: '',
    commentHtml: '<p>From Kavita web</p>',
    commentPlainText: 'From Kavita web',
    chapterTitle: 'Chapter 2',
    context: 'Remote Kavita highlight',
    highlightCount: 23,
    containsSpoiler: false,
    pageNumber: 1,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-08T00:00:00Z',
    lastModifiedUtc: '2026-09-08T00:00:00Z',
  };

  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    // Simulate temporary create failure so local item stays pending_create during reconciliation
    createAnnotation: vi.fn().mockRejectedValueOnce(new Error('offline during create')),
    getAnnotations: vi.fn().mockResolvedValue([remoteFromKavita]),
    getPersonalToc: vi.fn().mockResolvedValue([
      {
        id: 301,
        chapterId: 1,
        pageNumber: 1,
        title: 'Remote PToC',
        bookScrollId: '//body/DocFragment[2]/body/p[3]',
        selectedText: null,
        chapterTitle: 'Chapter 2',
      },
    ]),
    getSeriesAnnotations: vi.fn().mockResolvedValue([remoteFromKavita]),
  };

  const synced = await syncBookStudyData(client as never, book);
  expect(synced.annotations.map((item) => item.excerpt).sort()).toEqual([
    'Pending local quote',
    'Remote Kavita highlight',
  ]);
  expect(synced.bookmarks.map((item) => item.label)).toEqual(['Remote PToC']);

  const groups = await syncLibraryAnnotations(client as never, 'server', [book]);
  expect(groups).toHaveLength(1);
  expect(groups[0]?.annotations).toHaveLength(2);
});

it('stops study sync and progress flushing without sending requests or marking failures when connectivity drops', async () => {
  await reconcileBooks('server', [book]);
  await saveLocalProgress(book, 'cfi-offline', '//body/DocFragment[2]/body/p[1]', 0.5);

  let checks = 0;
  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn().mockResolvedValue([]),
    getPersonalToc: vi.fn().mockResolvedValue([]),
    getSeriesAnnotations: vi.fn().mockResolvedValue([]),
  };

  // Initial check passes before flushProgress reads pending queue, then connectivity drops
  // before flushProgress uploads or syncBookStudyData fetches /api/Annotation/all & /api/Reader/ptoc.
  await expect(
    syncBookStudyData(client as never, book, undefined, async () => {
      checks += 1;
      return checks === 1;
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });

  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(client.getAnnotations).not.toHaveBeenCalled();
  expect(client.getPersonalToc).not.toHaveBeenCalled();
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
    failedCount: 0,
  });

  let libraryChecks = 0;
  await expect(
    syncLibraryAnnotations(client as never, 'server', [book], undefined, async () => {
      libraryChecks += 1;
      return libraryChecks === 1;
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(client.getSeriesAnnotations).not.toHaveBeenCalled();

  await expect(flushProgress(client as never, 'server', () => false)).rejects.toMatchObject({
    kind: 'network',
  });
  expect(client.saveProgress).not.toHaveBeenCalled();

  // Study syncs leave pending reading progress untouched while conflict resolution is active.
  await syncLibraryAnnotations(client as never, 'server', [book], undefined, () => true);
  await syncBookStudyData(client as never, book, undefined, () => true);
  expect(client.saveProgress).not.toHaveBeenCalled();
});

it('scopes chapter-level study pulls, reconciliations, and uploads to sync-eligible EPUBs', async () => {
  const primaryBook = {
    ...book,
    id: 'server:1:1:file-10',
    syncProgress: true,
  };
  const secondarySibling = {
    ...book,
    id: 'server:1:1:file-11',
    title: 'Book Bonus Volume',
    syncProgress: false,
  };
  const secondaryOnlySeriesBook = {
    ...book,
    id: 'server:2:20:file-21',
    seriesId: 2,
    volumeId: 2,
    chapterId: 20,
    title: 'Secondary Only Series',
    syncProgress: false,
  };

  await reconcileBooks('server', [primaryBook, secondarySibling, secondaryOnlySeriesBook]);

  // Save study data and reading progress on the secondary sibling EPUB (syncProgress: false).
  await saveLocalProgress(secondarySibling, 'cfi-sibling', '//body/DocFragment[1]/body/p[9]', 0.4);
  const createdSiblingAnnotation = await saveBookAnnotation(secondarySibling.id, {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    pageNumber: 0,
    excerpt: 'Sibling local-only highlight',
    note: 'Sibling initial note',
  });
  expect(createdSiblingAnnotation).toMatchObject({
    excerpt: 'Sibling local-only highlight',
    note: 'Sibling initial note',
    syncState: 'synced',
  });
  await expect(getBookAnnotations(secondarySibling.id)).resolves.toEqual([
    createdSiblingAnnotation,
  ]);
  const duplicateSiblingAnnotation = await saveBookAnnotation(secondarySibling.id, {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    pageNumber: 1,
    excerpt: 'Sibling local-only highlight',
    note: 'Sibling duplicate note',
  });
  expect(duplicateSiblingAnnotation).toMatchObject({
    id: createdSiblingAnnotation!.id,
    pageNumber: 1,
    note: 'Sibling duplicate note',
    syncState: 'synced',
  });
  await expect(getBookAnnotations(secondarySibling.id)).resolves.toEqual([
    duplicateSiblingAnnotation,
  ]);
  const editedSiblingAnnotation = await updateBookAnnotationNote(
    secondarySibling.id,
    createdSiblingAnnotation!.id,
    'Sibling local-only note',
  );
  expect(editedSiblingAnnotation).toMatchObject({
    id: createdSiblingAnnotation!.id,
    note: 'Sibling local-only note',
    syncState: 'synced',
  });
  await expect(getBookAnnotations(secondarySibling.id)).resolves.toEqual([editedSiblingAnnotation]);

  const createdSiblingBookmark = await saveBookBookmark(secondarySibling.id, {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '//body/DocFragment[1]/body/p[1]',
    href: 'chapter-1.xhtml',
    percentage: 0.4,
    pageNumber: 0,
    label: 'Sibling initial bookmark',
  });
  expect(createdSiblingBookmark).toMatchObject({
    label: 'Sibling initial bookmark',
    syncState: 'synced',
  });
  await expect(getBookBookmarks(secondarySibling.id)).resolves.toEqual([createdSiblingBookmark]);
  const renamedSiblingBookmark = await renameBookBookmark(
    secondarySibling.id,
    createdSiblingBookmark!.id,
    'Sibling local-only bookmark',
  );
  expect(renamedSiblingBookmark).toMatchObject({
    id: createdSiblingBookmark!.id,
    label: 'Sibling local-only bookmark',
    syncState: 'synced',
  });
  await expect(getBookBookmarks(secondarySibling.id)).resolves.toEqual([renamedSiblingBookmark]);

  // Secondary sibling items do not count as pending remote sync or upload during flushProgress.
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
  });

  const remoteChapterAnnotation = {
    id: 501,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[2]/body/p[4]',
    endingXPath: '//body/DocFragment[2]/body/p[4]',
    selectedText: 'Primary chapter highlight from Kavita',
    comment: '',
    commentHtml: '<p>Primary remote note</p>',
    commentPlainText: 'Primary remote note',
    chapterTitle: 'Chapter 2',
    context: 'Primary chapter highlight from Kavita',
    highlightCount: 37,
    containsSpoiler: false,
    pageNumber: 1,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-09T00:00:00Z',
    lastModifiedUtc: '2026-09-09T00:00:00Z',
  };

  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    createAnnotation: vi.fn().mockResolvedValue(remoteChapterAnnotation),
    updateAnnotation: vi.fn().mockResolvedValue(remoteChapterAnnotation),
    deleteAnnotation: vi.fn().mockResolvedValue(undefined),
    createPersonalToc: vi.fn().mockResolvedValue(undefined),
    deletePersonalToc: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn().mockResolvedValue([remoteChapterAnnotation]),
    getPersonalToc: vi.fn().mockResolvedValue([
      {
        id: 601,
        chapterId: 1,
        pageNumber: 1,
        title: 'Primary remote PToC',
        bookScrollId: '//body/DocFragment[2]/body/p[4]',
        selectedText: null,
        chapterTitle: 'Chapter 2',
      },
    ]),
    getSeriesAnnotations: vi.fn().mockResolvedValue([remoteChapterAnnotation]),
  };

  await flushProgress(client as never, 'server');
  expect(client.saveProgress).not.toHaveBeenCalled();
  expect(client.createAnnotation).not.toHaveBeenCalled();
  expect(client.createPersonalToc).not.toHaveBeenCalled();

  // syncBookStudyData skips remote chapter pulls both when syncProgress === false directly
  // and when a caller passes a BookRecord copy omitting syncProgress.
  const directSiblingSync = await syncBookStudyData(client as never, secondarySibling);
  expect(directSiblingSync.annotations.map((item) => item.excerpt)).toEqual([
    'Sibling local-only highlight',
  ]);
  expect(directSiblingSync.bookmarks.map((item) => item.label)).toEqual([
    'Sibling local-only bookmark',
  ]);
  const staleCopyWithoutFlag = { ...secondarySibling };
  delete (staleCopyWithoutFlag as { syncProgress?: boolean }).syncProgress;
  const lookedUpSiblingSync = await syncBookStudyData(client as never, staleCopyWithoutFlag);
  expect(lookedUpSiblingSync.annotations.map((item) => item.excerpt)).toEqual([
    'Sibling local-only highlight',
  ]);
  const staleCopyWithTrueFlag = { ...secondarySibling, syncProgress: true };
  const staleTrueSiblingSync = await syncBookStudyData(client as never, staleCopyWithTrueFlag);
  expect(staleTrueSiblingSync.annotations.map((item) => item.excerpt)).toEqual([
    'Sibling local-only highlight',
  ]);
  expect(client.getAnnotations).not.toHaveBeenCalled();
  expect(client.getPersonalToc).not.toHaveBeenCalled();

  // Series with only syncProgress: false books does not fetch remote series annotations,
  // even when a caller passes a stale BookRecord snapshot claiming syncProgress: true.
  await syncLibraryAnnotations(client as never, 'server', [secondaryOnlySeriesBook]);
  await syncLibraryAnnotations(client as never, 'server', [
    { ...secondaryOnlySeriesBook, syncProgress: true },
  ]);
  expect(client.getSeriesAnnotations).not.toHaveBeenCalled();

  // Series sync reconciles chapter annotations onto primaryBook only, leaving secondarySibling untouched,
  // while still returning both books' annotations for library-wide note browsing.
  const groups = await syncLibraryAnnotations(client as never, 'server', [
    primaryBook,
    secondarySibling,
    secondaryOnlySeriesBook,
  ]);
  expect(client.getSeriesAnnotations).toHaveBeenCalledTimes(1);
  expect(client.getSeriesAnnotations).toHaveBeenCalledWith(1, undefined);
  await expect(getBookAnnotations(primaryBook.id)).resolves.toEqual([
    expect.objectContaining({ remoteId: 501, excerpt: 'Primary chapter highlight from Kavita' }),
  ]);
  await expect(getBookAnnotations(secondarySibling.id)).resolves.toEqual([
    expect.objectContaining({ remoteId: null, excerpt: 'Sibling local-only highlight' }),
  ]);
  expect(
    groups.map((group) => ({
      bookId: group.book.id,
      excerpts: group.annotations.map((item) => item.excerpt),
    })),
  ).toEqual(
    expect.arrayContaining([
      {
        bookId: primaryBook.id,
        excerpts: ['Primary chapter highlight from Kavita'],
      },
      {
        bookId: secondarySibling.id,
        excerpts: ['Sibling local-only highlight'],
      },
    ]),
  );

  // Syncing the primary EPUB pulls chapter annotations and PToC bookmarks normally.
  const primarySynced = await syncBookStudyData(client as never, primaryBook);
  expect(client.getAnnotations).toHaveBeenCalledWith(1, undefined);
  expect(client.getPersonalToc).toHaveBeenCalledWith(1, undefined);
  expect(primarySynced.annotations.map((item) => item.excerpt)).toEqual([
    'Primary chapter highlight from Kavita',
  ]);
  expect(primarySynced.bookmarks.map((item) => item.label)).toEqual(['Primary remote PToC']);
  await expect(getBookBookmarks(secondarySibling.id)).resolves.toEqual([
    expect.objectContaining({ label: 'Sibling local-only bookmark' }),
  ]);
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

it('reconciles a server-committed annotation POST whose response was lost without creating duplicates on retry', async () => {
  await reconcileBooks('server', [book]);

  const preExistingRemote: KavitaAnnotation = {
    id: 400,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[1]/body/p[2]',
    endingXPath: '//body/DocFragment[1]/body/p[2]',
    selectedText: 'Shared passage quote',
    comment: '',
    commentHtml: '<p>Existing note</p>',
    commentPlainText: 'Existing note',
    chapterTitle: 'Chapter 1',
    context: 'Shared passage quote',
    highlightCount: 20,
    containsSpoiler: false,
    pageNumber: 0,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-07T00:00:00Z',
    lastModifiedUtc: '2026-09-07T00:00:00Z',
  };
  await reconcileBookAnnotations(book.id, [preExistingRemote]);

  const lostResponseAnnotation = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/6/1:0)',
    xpath: '//body/DocFragment[1]/body/p[3]',
    endingXPath: '//body/DocFragment[1]/body/p[3]',
    pageNumber: 2,
    excerpt: 'Committed before socket drop',
    note: 'Keep single remote copy',
  });
  expect(lostResponseAnnotation).not.toBeNull();

  const remoteStore: KavitaAnnotation[] = [preExistingRemote];
  let nextRemoteId = 500;
  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn(async () => [...remoteStore]),
    createAnnotation: vi.fn(
      async (input: {
        chapterId: number;
        volumeId: number;
        seriesId: number;
        libraryId: number;
        xPath: string;
        endingXPath: string;
        selectedText: string;
        note: string;
        chapterTitle: string | null;
        context: string | null;
        pageNumber: number;
        selectedSlotIndex: number;
        containsSpoiler: boolean;
      }) => {
        const committed = {
          id: ++nextRemoteId,
          chapterId: input.chapterId,
          volumeId: input.volumeId,
          seriesId: input.seriesId,
          libraryId: input.libraryId,
          ownerUserId: 1,
          xPath: input.xPath,
          endingXPath: input.endingXPath,
          selectedText: input.selectedText,
          comment: '',
          commentHtml: `<p>${input.note}</p>`,
          commentPlainText: input.note,
          chapterTitle: input.chapterTitle,
          context: input.context,
          highlightCount: input.selectedText.length,
          containsSpoiler: input.containsSpoiler,
          pageNumber: input.pageNumber,
          selectedSlotIndex: input.selectedSlotIndex,
          createdUtc: '2026-09-07T01:00:00Z',
          lastModifiedUtc: '2026-09-07T01:00:00Z',
        };
        remoteStore.push(committed);
        if (committed.id === 501) {
          throw new KavitaError('Socket closed after server commit', 'network');
        }
        return committed;
      },
    ),
    updateAnnotation: vi.fn(async (input: { id: number; note: string }) => {
      const existing = remoteStore.find((entry) => entry.id === input.id)!;
      const updated = {
        ...existing,
        commentHtml: `<p>${input.note}</p>`,
        commentPlainText: input.note,
        lastModifiedUtc: '2026-09-07T02:00:00Z',
      };
      const index = remoteStore.findIndex((entry) => entry.id === input.id);
      remoteStore[index] = updated;
      return updated;
    }),
    deleteAnnotation: vi.fn().mockResolvedValue(undefined),
    getPersonalToc: vi.fn().mockResolvedValue([]),
  };

  // Attempt 1 commits id=501 on server, then loses the HTTP response.
  await expect(flushProgress(client as never, 'server')).rejects.toThrow(
    '1 study item failed to sync.',
  );
  expect(client.createAnnotation).toHaveBeenCalledTimes(1);
  expect(remoteStore.map((entry) => entry.id)).toEqual([400, 501]);
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
    failedCount: 1,
  });

  // Attempt 2 reconciles id=501 via getAnnotations and confirms sync without a second POST.
  await expect(flushProgress(client as never, 'server')).resolves.toBeUndefined();
  expect(client.createAnnotation).toHaveBeenCalledTimes(1);
  expect(client.updateAnnotation).not.toHaveBeenCalled();
  expect(remoteStore.map((entry) => entry.id)).toEqual([400, 501]);
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 0,
    failedCount: 0,
  });
  await expect(getBookAnnotations(book.id)).resolves.toEqual([
    expect.objectContaining({ remoteId: 400, syncState: 'synced' }),
    expect.objectContaining({
      id: lostResponseAnnotation!.id,
      remoteId: 501,
      note: 'Keep single remote copy',
      syncState: 'synced',
    }),
  ]);

  // Also test local note edit after a committed lost-response POST followed by syncBookStudyData:
  // retry adopts id=502 and updates its note in place instead of creating a duplicate id=503.
  const editedAfterLostCreate = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/8/1:0)',
    xpath: '//body/DocFragment[1]/body/p[4]',
    endingXPath: '//body/DocFragment[1]/body/p[4]',
    pageNumber: 3,
    excerpt: 'Edited before retry',
    note: 'Draft note',
  });
  client.createAnnotation.mockImplementationOnce(async (input) => {
    const committed = {
      id: ++nextRemoteId,
      chapterId: input.chapterId,
      volumeId: input.volumeId,
      seriesId: input.seriesId,
      libraryId: input.libraryId,
      ownerUserId: 1,
      xPath: input.xPath,
      endingXPath: input.endingXPath,
      selectedText: input.selectedText,
      comment: '',
      commentHtml: `<p>${input.note}</p>`,
      commentPlainText: input.note,
      chapterTitle: input.chapterTitle,
      context: input.context,
      highlightCount: input.selectedText.length,
      containsSpoiler: input.containsSpoiler,
      pageNumber: input.pageNumber,
      selectedSlotIndex: input.selectedSlotIndex,
      createdUtc: '2026-09-07T03:00:00Z',
      lastModifiedUtc: '2026-09-07T03:00:00Z',
    };
    remoteStore.push(committed);
    throw new KavitaError('Response timed out after server commit', 'network');
  });

  await expect(flushProgress(client as never, 'server')).rejects.toThrow(
    '1 study item failed to sync.',
  );
  expect(client.createAnnotation).toHaveBeenCalledTimes(2);
  expect(remoteStore.map((entry) => entry.id)).toEqual([400, 501, 502]);

  await updateBookAnnotationNote(book.id, editedAfterLostCreate!.id, 'Revised note');
  const syncedStudy = await syncBookStudyData(client as never, book);
  expect(client.createAnnotation).toHaveBeenCalledTimes(2);
  expect(client.updateAnnotation).toHaveBeenCalledTimes(1);
  expect(client.updateAnnotation).toHaveBeenCalledWith(
    expect.objectContaining({ id: 502, note: 'Revised note' }),
  );
  expect(remoteStore.map((entry) => entry.id)).toEqual([400, 501, 502]);
  expect(
    [...syncedStudy.annotations].sort((a, b) => (a.remoteId ?? 0) - (b.remoteId ?? 0)),
  ).toEqual([
    expect.objectContaining({ remoteId: 400, syncState: 'synced' }),
    expect.objectContaining({
      remoteId: 501,
      note: 'Keep single remote copy',
      syncState: 'synced',
    }),
    expect.objectContaining({ remoteId: 502, note: 'Revised note', syncState: 'synced' }),
  ]);
});

it('never adopts or overwrites unrelated pre-existing same-selection remote annotations on first create or uncommitting failure', async () => {
  await reconcileBooks('server', [book]);

  // Three unclaimed remote marks already exist on Kavita before Turnleaf attempts any POST:
  // 1) id=410: exact same selection + pageNumber=2 with a different note
  // 2) id=411: exact same selection + pageNumber=2 + identical note/slot/spoiler
  // 3) id=412: exact same selection on a different pageNumber=5 (cross-page mark)
  const existingDifferentNote: KavitaAnnotation = {
    id: 410,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[1]/body/p[2]',
    endingXPath: '//body/DocFragment[1]/body/p[2]',
    selectedText: 'Shared passage quote',
    comment: '',
    commentHtml: '<p>Pre-existing note from Kavita web</p>',
    commentPlainText: 'Pre-existing note from Kavita web',
    chapterTitle: 'Chapter 1',
    context: 'Shared passage quote',
    highlightCount: 20,
    containsSpoiler: false,
    pageNumber: 2,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-07T00:00:00Z',
    lastModifiedUtc: '2026-09-07T00:00:00Z',
  };
  const existingIdenticalPayload: KavitaAnnotation = {
    ...existingDifferentNote,
    id: 411,
    commentHtml: '<p>Identical note text</p>',
    commentPlainText: 'Identical note text',
  };
  const existingCrossPage: KavitaAnnotation = {
    ...existingDifferentNote,
    id: 412,
    pageNumber: 5,
    commentHtml: '<p>Cross-page note</p>',
    commentPlainText: 'Cross-page note',
  };

  const remoteStore: KavitaAnnotation[] = [
    existingDifferentNote,
    existingIdenticalPayload,
    existingCrossPage,
  ];
  let nextRemoteId = 600;
  let failNextWithoutCommit = false;

  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn(async () => [...remoteStore]),
    createAnnotation: vi.fn(
      async (input: {
        chapterId: number;
        volumeId: number;
        seriesId: number;
        libraryId: number;
        xPath: string;
        endingXPath: string;
        selectedText: string;
        note: string;
        chapterTitle: string | null;
        context: string | null;
        pageNumber: number;
        selectedSlotIndex: number;
        containsSpoiler: boolean;
      }) => {
        if (failNextWithoutCommit) {
          failNextWithoutCommit = false;
          throw new KavitaError('Connection reset before request reached Kavita', 'network');
        }
        const created: KavitaAnnotation = {
          id: ++nextRemoteId,
          chapterId: input.chapterId,
          volumeId: input.volumeId,
          seriesId: input.seriesId,
          libraryId: input.libraryId,
          ownerUserId: 1,
          xPath: input.xPath,
          endingXPath: input.endingXPath,
          selectedText: input.selectedText,
          comment: '',
          commentHtml: `<p>${input.note}</p>`,
          commentPlainText: input.note,
          chapterTitle: input.chapterTitle,
          context: input.context,
          highlightCount: input.selectedText.length,
          containsSpoiler: input.containsSpoiler,
          pageNumber: input.pageNumber,
          selectedSlotIndex: input.selectedSlotIndex,
          createdUtc: '2026-09-07T04:00:00Z',
          lastModifiedUtc: '2026-09-07T04:00:00Z',
        };
        remoteStore.push(created);
        return created;
      },
    ),
    updateAnnotation: vi.fn(),
    deleteAnnotation: vi.fn(),
    getPersonalToc: vi.fn().mockResolvedValue([]),
  };

  // Case 1: First create on the same selection with a distinct note must POST a new mark (id=601)
  // rather than adopting or overwriting unclaimed remote mark id=410 or cross-page id=412.
  const firstLocal = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/4/1:0)',
    xpath: '//body/DocFragment[1]/body/p[2]',
    endingXPath: '//body/DocFragment[1]/body/p[2]',
    pageNumber: 2,
    excerpt: 'Shared passage quote',
    note: 'Brand-new local note',
  });
  await expect(flushProgress(client as never, 'server')).resolves.toBeUndefined();

  expect(client.createAnnotation).toHaveBeenCalledTimes(1);
  expect(client.updateAnnotation).not.toHaveBeenCalled();
  expect(remoteStore.find((entry) => entry.id === 410)?.commentPlainText).toBe(
    'Pre-existing note from Kavita web',
  );
  expect(remoteStore.find((entry) => entry.id === 412)?.commentPlainText).toBe('Cross-page note');
  expect(remoteStore.map((entry) => entry.id)).toEqual([410, 411, 412, 601]);

  // Case 2: Ambiguous network failure where Kavita did NOT commit a new row — even though
  // unclaimed pre-existing id=411 has the exact same selection, pageNumber, and note text,
  // preExistingRemoteIds prevents adopting id=411, so retry creates a new remote id=602.
  await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/4/1:2)',
    xpath: '//body/DocFragment[1]/body/p[2]',
    endingXPath: '//body/DocFragment[1]/body/p[2]',
    pageNumber: 2,
    excerpt: 'Shared passage quote',
    note: 'Identical note text',
  });
  failNextWithoutCommit = true;
  await expect(flushProgress(client as never, 'server')).rejects.toThrow(
    '1 study item failed to sync.',
  );
  expect(client.createAnnotation).toHaveBeenCalledTimes(2);
  expect(client.updateAnnotation).not.toHaveBeenCalled();

  // Retry succeeds by creating id=602 rather than adopting pre-existing id=411 or cross-page id=412.
  await expect(flushProgress(client as never, 'server')).resolves.toBeUndefined();
  expect(client.createAnnotation).toHaveBeenCalledTimes(3);
  expect(client.updateAnnotation).not.toHaveBeenCalled();
  expect(remoteStore.map((entry) => entry.id)).toEqual([410, 411, 412, 601, 602]);

  const synced = await syncBookStudyData(client as never, book);
  expect(
    synced.annotations
      .map((item) => ({ remoteId: item.remoteId, note: item.note }))
      .sort((a, b) => (a.remoteId ?? 0) - (b.remoteId ?? 0)),
  ).toEqual([
    { remoteId: 410, note: 'Pre-existing note from Kavita web' },
    { remoteId: 411, note: 'Identical note text' },
    { remoteId: 412, note: 'Cross-page note' },
    { remoteId: 601, note: 'Brand-new local note' },
    { remoteId: 602, note: 'Identical note text' },
  ]);
  expect(synced.annotations.find((item) => item.id === firstLocal!.id)?.remoteId).toBe(601);
});

it('adopts a real lost-response create alongside an existing same-selection mark and cleans up server copy if deleted before retry', async () => {
  await reconcileBooks('server', [book]);

  const preExistingSameSelection: KavitaAnnotation = {
    id: 450,
    chapterId: 1,
    volumeId: 1,
    seriesId: 1,
    libraryId: 1,
    ownerUserId: 1,
    xPath: '//body/DocFragment[1]/body/p[5]',
    endingXPath: '//body/DocFragment[1]/body/p[5]',
    selectedText: 'Repeated selection passage',
    comment: '',
    commentHtml: '<p>Unrelated pre-existing note</p>',
    commentPlainText: 'Unrelated pre-existing note',
    chapterTitle: 'Chapter 1',
    context: 'Repeated selection passage',
    highlightCount: 26,
    containsSpoiler: false,
    pageNumber: 3,
    selectedSlotIndex: 0,
    createdUtc: '2026-09-07T00:00:00Z',
    lastModifiedUtc: '2026-09-07T00:00:00Z',
  };
  const remoteStore: KavitaAnnotation[] = [preExistingSameSelection];
  let nextRemoteId = 650;

  const client = {
    saveProgress: vi.fn().mockResolvedValue(undefined),
    getAnnotations: vi.fn(async () => [...remoteStore]),
    createAnnotation: vi.fn(
      async (input: {
        chapterId: number;
        volumeId: number;
        seriesId: number;
        libraryId: number;
        xPath: string;
        endingXPath: string;
        selectedText: string;
        note: string;
        chapterTitle: string | null;
        context: string | null;
        pageNumber: number;
        selectedSlotIndex: number;
        containsSpoiler: boolean;
      }) => {
        const committed: KavitaAnnotation = {
          id: ++nextRemoteId,
          chapterId: input.chapterId,
          volumeId: input.volumeId,
          seriesId: input.seriesId,
          libraryId: input.libraryId,
          ownerUserId: 1,
          xPath: input.xPath,
          endingXPath: input.endingXPath,
          selectedText: input.selectedText,
          comment: '',
          commentHtml: `<p>${input.note}</p>`,
          commentPlainText: input.note,
          chapterTitle: input.chapterTitle,
          context: input.context,
          highlightCount: input.selectedText.length,
          containsSpoiler: input.containsSpoiler,
          pageNumber: input.pageNumber,
          selectedSlotIndex: input.selectedSlotIndex,
          createdUtc: '2026-09-07T05:00:00Z',
          lastModifiedUtc: '2026-09-07T05:00:00Z',
        };
        remoteStore.push(committed);
        throw new KavitaError('Socket dropped after server commit', 'network');
      },
    ),
    updateAnnotation: vi.fn(),
    deleteAnnotation: vi.fn(async (id: number) => {
      const idx = remoteStore.findIndex((entry) => entry.id === id);
      if (idx >= 0) remoteStore.splice(idx, 1);
    }),
    getPersonalToc: vi.fn().mockResolvedValue([]),
  };

  // 1. Real lost-response create on the exact same selection as pre-existing unclaimed id=450:
  // adopts newly committed id=651 without touching id=450 or sending a second POST.
  const sameSelectionLocal = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/10/1:0)',
    xpath: '//body/DocFragment[1]/body/p[5]',
    endingXPath: '//body/DocFragment[1]/body/p[5]',
    pageNumber: 3,
    excerpt: 'Repeated selection passage',
    note: 'Committed on first attempt',
  });
  await expect(flushProgress(client as never, 'server')).rejects.toThrow(
    '1 study item failed to sync.',
  );
  expect(remoteStore.map((entry) => entry.id)).toEqual([450, 651]);

  await expect(flushProgress(client as never, 'server')).resolves.toBeUndefined();
  expect(client.createAnnotation).toHaveBeenCalledTimes(1);
  expect(client.updateAnnotation).not.toHaveBeenCalled();
  expect(remoteStore.find((entry) => entry.id === 450)?.commentPlainText).toBe(
    'Unrelated pre-existing note',
  );
  await expect(getBookAnnotations(book.id)).resolves.toEqual([
    expect.objectContaining({
      id: sameSelectionLocal!.id,
      remoteId: 651,
      note: 'Committed on first attempt',
      syncState: 'synced',
    }),
  ]);

  // 2. Lost-response create followed by local delete before retry retains pending_delete tombstone
  // and deletes the orphaned server mark id=652 on retry.
  const deletedBeforeRetry = await saveBookAnnotation(book.id, {
    cfi: 'epubcfi(/6/2!/4/12/1:0)',
    xpath: '//body/DocFragment[1]/body/p[6]',
    endingXPath: '//body/DocFragment[1]/body/p[6]',
    pageNumber: 4,
    excerpt: 'Delete after lost response',
    note: 'Temporary note',
  });
  await expect(flushProgress(client as never, 'server')).rejects.toThrow(
    '1 study item failed to sync.',
  );
  expect(remoteStore.map((entry) => entry.id)).toEqual([450, 651, 652]);

  await deleteBookAnnotation(book.id, deletedBeforeRetry!.id);
  await expect(getBookAnnotations(book.id)).resolves.toHaveLength(1);
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
  });

  await expect(flushProgress(client as never, 'server')).resolves.toBeUndefined();
  expect(client.deleteAnnotation).toHaveBeenCalledExactlyOnceWith(652);
  expect(remoteStore.map((entry) => entry.id)).toEqual([450, 651]);
});
