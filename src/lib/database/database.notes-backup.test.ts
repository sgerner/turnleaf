// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import type { BookRecord } from './database';
import { chooseOpenProgress } from '../sync/conflict';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
  },
}));

const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  failWrites = false;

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
    if (this.failWrites) throw new Error('browser storage write failed');
    this.values.set(key, value);
  }
}

function installState(storage: MemoryStorage): void {
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: 'server',
        displayName: 'Home Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_server',
        kavitaVersion: '0.8.0',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [
        {
          id: 'server:1:2',
          serverId: 'server',
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 2,
          fileId: 10,
          title: 'A Book',
          author: null,
          series: null,
          seriesIndex: null,
          pages: 200,
          pagesRead: 0,
          format: 'epub',
          coverUrl: null,
          coverCacheKey: null,
          downloadPath: null,
          downloadedAt: null,
          fileSize: null,
          lastModifiedUtc: null,
          metadataRefreshedAt: '2026-10-01T00:00:00.000Z',
          remoteAvailable: true,
        },
      ],
      readingState: {},
      syncQueue: {},
      preferences: {
        [bookmarksPreferenceKey('server:1:2')]:
          '[{"id":"existing","cfi":"cfi-existing","href":"chapter.xhtml","percentage":0.2,"label":"Existing","savedAt":"2026-10-01T00:00:00.000Z"}]',
        [noteMetaPreferenceKey('server:1:2')]: '{"title":"A Book","author":null,"series":null}',
        'readerReturnStack:server:1:2': '[{"href":"chapter.xhtml","cfi":"cfi-return"}]',
        librarySort: 'title',
      },
    }),
  );
}

const importedBookmark = {
  id: 'imported',
  cfi: 'cfi-imported',
  href: 'chapter.xhtml',
  percentage: 0.4,
  label: 'Imported bookmark',
  savedAt: '2026-10-02T00:00:00.000Z',
};
const importedAnnotation = {
  id: 'annotation-imported',
  cfi: 'cfi-annotation',
  excerpt: 'A saved passage',
  note: 'A note',
  createdAt: '2026-10-02T00:00:00.000Z',
};

it('reads all note preference prefixes, stages unsynced server books, skips foreign books, and merges imported notes without clearing local or unrelated data', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'server:1:2',
          title: 'A Book',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [importedAnnotation],
        },
        {
          bookId: 'server:9:99',
          title: 'Missing Unsynced Book',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [],
        },
        {
          bookId: 'other-server:7:77',
          title: 'other-server:7:77',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );

  const before = await database.getPreferencesByPrefix(['readerBookmarks:', 'readerAnnotations:']);
  expect(before.has(bookmarksPreferenceKey('server:1:2'))).toBe(true);
  expect(await database.restoreReadingNotesBackupForCatalog(backup, 'server')).toEqual({
    matchedBookCount: 1,
    stagedBookCount: 1,
    skippedBookCount: 1,
  });
  const restored = await database.getPreferences([
    bookmarksPreferenceKey('server:1:2'),
    annotationsPreferenceKey('server:1:2'),
    bookmarksPreferenceKey('server:9:99'),
    noteMetaPreferenceKey('server:9:99'),
    bookmarksPreferenceKey('other-server:7:77'),
    'readerReturnStack:server:1:2',
    'librarySort',
  ]);
  expect(JSON.parse(restored.get(bookmarksPreferenceKey('server:1:2')) ?? '[]')).toHaveLength(2);
  expect(JSON.parse(restored.get(annotationsPreferenceKey('server:1:2')) ?? '[]')).toEqual([
    importedAnnotation,
  ]);
  expect(restored.has(bookmarksPreferenceKey('server:9:99'))).toBe(false);
  expect(restored.has(noteMetaPreferenceKey('server:9:99'))).toBe(false);
  const stagedNotes = await database.getStagedReadingNotes('server');
  expect(stagedNotes).toHaveLength(1);
  expect(stagedNotes[0]).toMatchObject({
    serverId: 'server',
    sourceBookId: 'server:9:99',
    title: 'Missing Unsynced Book',
  });
  expect(JSON.parse(stagedNotes[0]!.bookmarksJson)).toEqual([importedBookmark]);
  expect(restored.has(bookmarksPreferenceKey('other-server:7:77'))).toBe(false);
  expect(restored.get('librarySort')).toBe('title');
  expect(restored.get('readerReturnStack:server:1:2')).toBe(
    '[{"href":"chapter.xhtml","cfi":"cfi-return"}]',
  );
});

it('leaves the existing browser database snapshot intact when the restore write fails', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  const before = storage.getItem(BROWSER_STORAGE_KEY);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'server:1:2',
          title: 'A Book',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );
  storage.failWrites = true;
  await expect(database.restoreReadingNotesBackupForCatalog(backup, 'server')).rejects.toThrow(
    'browser storage write failed',
  );
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('does not restore when the settings session has expired', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  const before = storage.getItem(BROWSER_STORAGE_KEY);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'server:1:2',
          title: 'A Book',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );
  expect(await database.restoreReadingNotesBackupForCatalog(backup, 'server', () => false)).toEqual(
    {
      matchedBookCount: 0,
      stagedBookCount: 0,
      skippedBookCount: 0,
    },
  );
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('does not restore entries outside the selected server namespace when work identity does not match', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  const before = storage.getItem(BROWSER_STORAGE_KEY);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'other-server:99:200',
          title: 'other-server:99:200',
          author: null,
          series: null,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );
  expect(await database.restoreReadingNotesBackupForCatalog(backup, 'server')).toEqual({
    matchedBookCount: 0,
    stagedBookCount: 0,
    skippedBookCount: 1,
  });
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('deletes readerNoteMeta preferences alongside bookmarks and annotations on removeServer', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  vi.resetModules();
  const database = await import('./database');

  await database.removeServer('server');
  const remaining = await database.getPreferences([
    bookmarksPreferenceKey('server:1:2'),
    noteMetaPreferenceKey('server:1:2'),
    'librarySort',
  ]);
  expect(remaining.has(bookmarksPreferenceKey('server:1:2'))).toBe(false);
  expect(remaining.has(noteMetaPreferenceKey('server:1:2'))).toBe(false);
  expect(remaining.get('librarySort')).toBe('title');
});

it('skips localStorage writes and returns restoredBookCount when restoring an identical backup', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'server:1:2',
          title: 'A Book',
          author: 'An Author',
          series: null,
          bookmarks: [importedBookmark],
          annotations: [importedAnnotation],
        },
      ],
      'a'.repeat(64),
    ),
  );

  expect(await database.restoreReadingNotesBackup(backup, 'server')).toBe(1);
  const snapshotAfterFirstRestore = storage.getItem(BROWSER_STORAGE_KEY);
  const setItemSpy = vi.spyOn(storage, 'setItem');
  storage.failWrites = true;

  await expect(database.restoreReadingNotesBackup(backup, 'server')).resolves.toBe(1);
  expect(setItemSpy).not.toHaveBeenCalled();
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(snapshotAfterFirstRestore);

  storage.failWrites = false;
  await expect(database.restoreReadingNotesBackupForCatalog(backup, 'server')).resolves.toEqual({
    matchedBookCount: 1,
    stagedBookCount: 0,
    skippedBookCount: 0,
  });
  const snapshotAfterCatalogRestore = storage.getItem(BROWSER_STORAGE_KEY);
  setItemSpy.mockClear();
  storage.failWrites = true;

  await expect(database.restoreReadingNotesBackupForCatalog(backup, 'server')).resolves.toEqual({
    matchedBookCount: 1,
    stagedBookCount: 0,
    skippedBookCount: 0,
  });
  expect(setItemSpy).not.toHaveBeenCalled();
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(snapshotAfterCatalogRestore);
});

it('stages unmatched v3 backup notes before any book enters the catalog and promotes them on reconcileBooks', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  const rotatedId = 'server_1760000000000';
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: rotatedId,
        displayName: 'Home Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: `cred_${rotatedId}`,
        kavitaVersion: '0.8.0',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );
  vi.resetModules();
  const database = await import('./database');

  const updatedBookmark = {
    ...importedBookmark,
    label: 'Pre-catalog bookmark',
    updatedAt: '2026-11-10T12:00:00.000Z',
  };
  const updatedAnnotation = {
    ...importedAnnotation,
    note: 'Pre-catalog reflection',
    updatedAt: '2026-11-10T12:00:00.000Z',
  };
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:100:500',
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:978-0-441-47812-5',
          seriesId: 10,
          chapterId: 100,
          fileId: 500,
          bookmarks: [updatedBookmark],
          annotations: [updatedAnnotation],
        },
        {
          bookId: 'primary:20:200:600',
          title: 'The Dispossessed',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          seriesId: 20,
          chapterId: 200,
          fileId: 600,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );

  expect(await database.restoreReadingNotesBackupForCatalog(backup, rotatedId)).toEqual({
    matchedBookCount: 0,
    stagedBookCount: 2,
    skippedBookCount: 0,
  });

  const stagedPrefs = await database.getPreferences([
    bookmarksPreferenceKey(`${rotatedId}:10:100:500`),
    annotationsPreferenceKey(`${rotatedId}:10:100:500`),
    bookmarksPreferenceKey(`${rotatedId}:20:200:600`),
  ]);
  expect(stagedPrefs.size).toBe(0);
  const stagedBeforeSync = await database.getStagedReadingNotes(rotatedId);
  expect(stagedBeforeSync).toHaveLength(2);
  const stagedBook1 = stagedBeforeSync.find(
    (row) => row.sourceBookId === `${rotatedId}:10:100:500`,
  );
  const stagedBook2 = stagedBeforeSync.find(
    (row) => row.sourceBookId === `${rotatedId}:20:200:600`,
  );
  expect(JSON.parse(stagedBook1!.bookmarksJson)).toEqual([updatedBookmark]);
  expect(JSON.parse(stagedBook1!.annotationsJson)).toEqual([updatedAnnotation]);
  expect(JSON.parse(stagedBook2!.bookmarksJson)).toEqual([importedBookmark]);

  // Now books enter the catalog (Book 1 re-indexed by Kavita, Book 2 keeping its coordinates)
  await database.reconcileBooks(rotatedId, [
    {
      id: `${rotatedId}:88:880:990`,
      serverId: rotatedId,
      libraryId: 1,
      seriesId: 88,
      volumeId: 8,
      chapterId: 880,
      fileId: 990,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      descriptionHtml: null,
      chapterKey: 'isbn:9780441478125',
      pages: 300,
      pagesRead: 0,
      format: 'epub',
      createdAt: '2026-11-12T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: true,
    },
    {
      id: `${rotatedId}:20:200:600`,
      serverId: rotatedId,
      libraryId: 1,
      seriesId: 20,
      volumeId: 2,
      chapterId: 200,
      fileId: 600,
      title: 'The Dispossessed',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      descriptionHtml: null,
      chapterKey: null,
      pages: 380,
      pagesRead: 0,
      format: 'epub',
      createdAt: '2026-11-12T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: true,
    },
  ]);

  const promotedPrefs = await database.getPreferences([
    bookmarksPreferenceKey(`${rotatedId}:88:880:990`),
    annotationsPreferenceKey(`${rotatedId}:88:880:990`),
    noteMetaPreferenceKey(`${rotatedId}:88:880:990`),
    bookmarksPreferenceKey(`${rotatedId}:10:100:500`),
    annotationsPreferenceKey(`${rotatedId}:10:100:500`),
    noteMetaPreferenceKey(`${rotatedId}:10:100:500`),
    bookmarksPreferenceKey(`${rotatedId}:20:200:600`),
  ]);
  expect(JSON.parse(promotedPrefs.get(bookmarksPreferenceKey(`${rotatedId}:88:880:990`))!)).toEqual(
    [updatedBookmark],
  );
  expect(
    JSON.parse(promotedPrefs.get(annotationsPreferenceKey(`${rotatedId}:88:880:990`))!),
  ).toEqual([updatedAnnotation]);
  expect(
    JSON.parse(promotedPrefs.get(noteMetaPreferenceKey(`${rotatedId}:88:880:990`))!),
  ).toMatchObject({
    title: 'The Left Hand of Darkness',
    chapterKey: 'isbn:9780441478125',
  });
  expect(promotedPrefs.has(bookmarksPreferenceKey(`${rotatedId}:10:100:500`))).toBe(false);
  expect(promotedPrefs.has(annotationsPreferenceKey(`${rotatedId}:10:100:500`))).toBe(false);
  expect(promotedPrefs.has(noteMetaPreferenceKey(`${rotatedId}:10:100:500`))).toBe(false);
  expect(JSON.parse(promotedPrefs.get(bookmarksPreferenceKey(`${rotatedId}:20:200:600`))!)).toEqual(
    [importedBookmark],
  );
});

it('restores only catalog-matched books and skips unmatched primary/rotated entries when stageUnmatchedBooks is false', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  const rotatedId = 'server_1760000000000';
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: rotatedId,
        displayName: 'Home Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: `cred_${rotatedId}`,
        kavitaVersion: '0.8.0',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [
        {
          id: `${rotatedId}:88:880:990`,
          serverId: rotatedId,
          libraryId: 1,
          seriesId: 88,
          volumeId: 8,
          chapterId: 880,
          fileId: 990,
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          descriptionHtml: null,
          chapterKey: 'isbn:9780441478125',
          pages: 300,
          pagesRead: 0,
          format: 'epub',
          createdAt: '2026-11-12T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          remoteAvailable: false,
        },
      ],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );
  vi.resetModules();
  const database = await import('./database');

  const foreignBackup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:100:500',
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:978-0-441-47812-5',
          seriesId: 10,
          chapterId: 100,
          fileId: 500,
          bookmarks: [importedBookmark],
          annotations: [importedAnnotation],
        },
        {
          bookId: 'primary:20:200:600',
          title: 'Foreign Unmatched Book',
          author: 'Another Author',
          series: null,
          seriesId: 20,
          chapterId: 200,
          fileId: 600,
          bookmarks: [importedBookmark],
          annotations: [],
        },
      ],
      'f'.repeat(64),
    ),
  );

  expect(
    await database.restoreReadingNotesBackupForCatalog(foreignBackup, rotatedId, () => true, {
      stageUnmatchedBooks: false,
    }),
  ).toEqual({
    matchedBookCount: 1,
    stagedBookCount: 0,
    skippedBookCount: 1,
  });

  const restoredPrefs = await database.getPreferences([
    bookmarksPreferenceKey(`${rotatedId}:88:880:990`),
    annotationsPreferenceKey(`${rotatedId}:88:880:990`),
    bookmarksPreferenceKey(`${rotatedId}:20:200:600`),
    noteMetaPreferenceKey(`${rotatedId}:20:200:600`),
  ]);
  expect(
    JSON.parse(restoredPrefs.get(bookmarksPreferenceKey(`${rotatedId}:88:880:990`)) ?? '[]'),
  ).toEqual([importedBookmark]);
  expect(
    JSON.parse(restoredPrefs.get(annotationsPreferenceKey(`${rotatedId}:88:880:990`)) ?? '[]'),
  ).toEqual([importedAnnotation]);
  expect(restoredPrefs.has(bookmarksPreferenceKey(`${rotatedId}:20:200:600`))).toBe(false);
  expect(restoredPrefs.has(noteMetaPreferenceKey(`${rotatedId}:20:200:600`))).toBe(false);

  const booksAfterRestore = await database.getBooks(rotatedId);
  expect(booksAfterRestore.find((item) => item.id === `${rotatedId}:88:880:990`)).toMatchObject({
    remoteAvailable: false,
    hasLocalData: true,
  });
});

it('upserts newer v4 reading_state locators without overwriting newer local rows or queueing syncProgress:false books, and reconciles staged unsynced books', async () => {
  const database = await import('./database');
  await database.saveServer({
    id: 'primary',
    baseUrl: 'https://kavita.example',
    displayName: 'Primary Kavita',
    credentialRef: 'server:primary',
    kavitaVersion: '0.8.2',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  });

  const multiFileBook: BookRecord = {
    id: 'primary:50:500:101',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 50,
    volumeId: 1,
    chapterId: 500,
    fileId: 101,
    fileName: 'Omnibus - Part 1.epub',
    title: 'Omnibus - Part 1.epub',
    author: 'Author One',
    series: 'Omnibus Collection',
    descriptionHtml: null,
    coverKey: 'chapter-500',
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1024,
    multiFileChapter: true,
    syncProgress: false,
  };
  const newerLocalBook: BookRecord = {
    ...multiFileBook,
    id: 'primary:60:600',
    seriesId: 60,
    chapterId: 600,
    fileId: 102,
    fileName: 'Already Ahead.epub',
    title: 'Already Ahead',
    series: null,
    multiFileChapter: false,
    syncProgress: true,
  };
  await database.reconcileBooks('primary', [multiFileBook, newerLocalBook]);
  await database.saveLocalProgress(
    newerLocalBook,
    'epubcfi(/6/20!/4/2)',
    '/body/p[20]',
    0.85,
    10,
    'Chapter 10',
  );

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:50:500:101',
          title: 'Omnibus - Part 1.epub',
          author: 'Author One',
          series: 'Omnibus Collection',
          fileName: 'Omnibus - Part 1.epub',
          readingState: {
            cfi: 'epubcfi(/6/14!/4/2/1:0)',
            xpath: '/body/p[7]',
            percentage: 0.68,
            chapterLabel: 'Chapter 7',
            localUpdatedAt: '2026-11-10T12:00:00.000Z',
          },
          bookmarks: [],
          annotations: [],
        },
        {
          bookId: 'primary:60:600',
          title: 'Already Ahead',
          author: 'Author One',
          series: null,
          readingState: {
            cfi: 'epubcfi(/6/4!/4/2)',
            xpath: '/body/p[2]',
            percentage: 0.15,
            chapterLabel: 'Chapter 2',
            localUpdatedAt: '2020-01-01T00:00:00.000Z',
          },
          bookmarks: [],
          annotations: [],
        },
        {
          bookId: 'primary:70:700:201',
          title: 'Staged Multi-File Part 2',
          author: 'Author Two',
          series: 'Staged Omnibus',
          fileName: 'Staged - Part 2.epub',
          bookmarks: [
            {
              id: 'bm-staged-mf',
              cfi: 'epubcfi(/6/6!/4/2)',
              href: 'part2.xhtml',
              percentage: 0.3,
              label: 'Part 2 bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );

  const outcome = await database.restoreReadingNotesBackupForCatalog(
    backup,
    'primary',
    () => true,
    {
      includeSummary: true,
    },
  );
  expect(outcome.matchedBookCount).toBe(2);
  expect(outcome.stagedBookCount).toBe(1);
  expect(outcome.restoredPositionCount).toBe(1);
  expect(outcome.restoredBooks?.find((item) => item.bookId === 'primary:50:500:101')).toMatchObject(
    {
      restoredPosition: true,
      readingPercentage: 0.68,
      chapterLabel: 'Chapter 7',
    },
  );

  const states = await database.getReadingStatesForServer('primary');
  expect(states.get('primary:50:500:101')).toMatchObject({
    cfi: 'epubcfi(/6/14!/4/2/1:0)',
    xpath: '/body/p[7]',
    percentage: 0.68,
    chapterLabel: 'Chapter 7',
    localUpdatedAt: '2026-11-10T12:00:00.000Z',
    pendingSync: false,
  });
  // Newer local reading state must NOT be overwritten
  expect(states.get('primary:60:600')?.percentage).toBe(0.85);
  // Multi-file syncProgress: false book must NOT enqueue a Kavita sync_queue entry
  const pendingQueue = await database.getPendingSync('primary');
  expect(pendingQueue.some((item) => item.bookId === 'primary:50:500:101')).toBe(false);

  // Now reconcile a syncProgress: false multi-file book with new coordinates matching the staged note
  const incomingStagedMultiFile: BookRecord = {
    ...multiFileBook,
    id: 'primary:700:7000:9201',
    seriesId: 700,
    chapterId: 7000,
    fileId: 9201,
    fileName: 'Staged - Part 2.epub',
    title: 'Staged Multi-File Part 2',
    author: 'Author Two',
    series: 'Staged Omnibus',
    multiFileChapter: true,
    syncProgress: false,
  };
  await database.reconcileBooks('primary', [
    multiFileBook,
    newerLocalBook,
    incomingStagedMultiFile,
  ]);
  const promotedPrefs = await database.getPreferences([
    bookmarksPreferenceKey('primary:700:7000:9201'),
  ]);
  expect(
    JSON.parse(promotedPrefs.get(bookmarksPreferenceKey('primary:700:7000:9201')) ?? '[]'),
  ).toHaveLength(1);
});

it('stages colliding-coordinate distinct books and :offline entries in browser slice without cross-contamination and promotes cleanly', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  vi.resetModules();
  const database = await import('./database');

  await database.saveServer({
    id: 'primary',
    displayName: 'Primary Kavita',
    baseUrl: 'https://kavita.example',
    credentialRef: 'cred_primary',
    kavitaVersion: '0.8.2',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  });

  const backupA = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:20:500:offline',
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          seriesId: 10,
          chapterId: 20,
          fileId: 500,
          bookmarks: [{ ...importedBookmark, id: 'bm-dune', label: 'Dune bookmark' }],
          annotations: [{ ...importedAnnotation, id: 'ann-dune', note: 'Dune note' }],
        },
      ],
      'a'.repeat(64),
    ),
  );
  const backupB = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:20:500',
          title: 'Foundation',
          author: 'Isaac Asimov',
          series: 'Foundation',
          seriesId: 10,
          chapterId: 20,
          fileId: 500,
          bookmarks: [{ ...importedBookmark, id: 'bm-found', label: 'Foundation bookmark' }],
          annotations: [{ ...importedAnnotation, id: 'ann-found', note: 'Foundation note' }],
        },
      ],
      'a'.repeat(64),
    ),
  );

  expect(await database.restoreReadingNotesBackupForCatalog(backupA, 'primary')).toEqual({
    matchedBookCount: 0,
    stagedBookCount: 1,
    skippedBookCount: 0,
  });
  expect(await database.restoreReadingNotesBackupForCatalog(backupB, 'primary')).toEqual({
    matchedBookCount: 0,
    stagedBookCount: 1,
    skippedBookCount: 0,
  });

  // Zero synthetic :offline or :staged keys in preferences
  const allPrefs = await database.getPreferencesByPrefix([
    'readerBookmarks:',
    'readerAnnotations:',
    'readerNoteMeta:',
  ]);
  expect([...allPrefs.keys()]).toEqual([]);

  const staged = await database.getStagedReadingNotes('primary');
  expect(staged).toHaveLength(2);
  expect(storage.getItem(database.BROWSER_STAGED_NOTES_STORAGE_KEY)).not.toBeNull();

  // Reconcile both live books at different coordinates
  const duneBook: BookRecord = {
    id: 'primary:101:201:501',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 101,
    volumeId: 1,
    chapterId: 201,
    fileId: 501,
    title: 'Dune',
    author: 'Frank Herbert',
    series: 'Dune Chronicles',
    descriptionHtml: null,
    format: 'epub',
    pages: 500,
    pagesRead: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };
  const foundationBook: BookRecord = {
    ...duneBook,
    id: 'primary:10:20:500',
    seriesId: 10,
    chapterId: 20,
    fileId: 500,
    title: 'Foundation',
    author: 'Isaac Asimov',
    series: 'Foundation',
  };

  await database.reconcileBooks('primary', [duneBook, foundationBook]);

  expect(await database.getStagedReadingNotes('primary')).toEqual([]);
  expect(storage.getItem(database.BROWSER_STAGED_NOTES_STORAGE_KEY)).toBeNull();

  const promoted = await database.getPreferences([
    bookmarksPreferenceKey(duneBook.id),
    annotationsPreferenceKey(duneBook.id),
    bookmarksPreferenceKey(foundationBook.id),
    annotationsPreferenceKey(foundationBook.id),
  ]);
  expect(JSON.parse(promoted.get(bookmarksPreferenceKey(duneBook.id)) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-dune', label: 'Dune bookmark' }),
  ]);
  expect(JSON.parse(promoted.get(annotationsPreferenceKey(duneBook.id)) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'ann-dune', note: 'Dune note' }),
  ]);
  expect(JSON.parse(promoted.get(bookmarksPreferenceKey(foundationBook.id)) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-found', label: 'Foundation bookmark' }),
  ]);
  expect(JSON.parse(promoted.get(annotationsPreferenceKey(foundationBook.id)) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'ann-found', note: 'Foundation note' }),
  ]);
});

it('migrates legacy orphaned :offline and :staged browser preferences on load without disturbing active retained :offline books', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: 'primary',
        displayName: 'Primary Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_primary',
        kavitaVersion: '0.8.2',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [
        {
          id: 'primary:1:2:offline',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 2,
          title: 'Active Retained Offline Book',
          author: 'Author One',
          series: null,
          pages: 100,
          pagesRead: 10,
          format: 'epub',
          createdAt: '2026-10-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          remoteAvailable: false,
        },
      ],
      readingState: {},
      syncQueue: {},
      preferences: {
        // Active retained offline book preference — MUST NOT be migrated
        [bookmarksPreferenceKey('primary:1:2:offline')]: JSON.stringify([
          { ...importedBookmark, id: 'bm-active-offline', label: 'Active offline' },
        ]),
        // Orphaned :offline preference WITHOUT readerNoteMeta — MUST be migrated
        [bookmarksPreferenceKey('primary:55:66:offline')]: JSON.stringify([
          { ...importedBookmark, id: 'bm-orphaned-offline', label: 'Orphaned offline' },
        ]),
        // Orphaned :staged preference WITH readerNoteMeta — MUST be migrated
        [annotationsPreferenceKey('primary:77:88:staged')]: JSON.stringify([
          { ...importedAnnotation, id: 'ann-orphaned-staged', note: 'Orphaned staged' },
        ]),
        [noteMetaPreferenceKey('primary:77:88:staged')]: JSON.stringify({
          title: 'Orphaned Staged Book',
          author: 'Author Two',
          series: null,
        }),
      },
    }),
  );
  vi.resetModules();
  const database = await import('./database');

  const staged = await database.getStagedReadingNotes('primary');
  expect(staged).toHaveLength(2);
  expect(staged.map((item) => item.sourceBookId).sort()).toEqual([
    'primary:55:66:offline',
    'primary:77:88:staged',
  ]);

  // Reconcile incoming books matching the migrated orphaned entries
  const incoming55: BookRecord = {
    id: 'primary:55:66',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 55,
    volumeId: 1,
    chapterId: 66,
    title: 'Recovered Offline Book',
    author: null,
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-10-02T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };
  const incoming77: BookRecord = {
    ...incoming55,
    id: 'primary:900:901',
    seriesId: 900,
    chapterId: 901,
    title: 'Orphaned Staged Book',
    author: 'Author Two',
  };

  await database.reconcileBooks('primary', [incoming55, incoming77]);

  expect(await database.getStagedReadingNotes('primary')).toEqual([]);
  const prefs = await database.getPreferences([
    bookmarksPreferenceKey('primary:1:2:offline'),
    bookmarksPreferenceKey('primary:55:66'),
    annotationsPreferenceKey('primary:900:901'),
    bookmarksPreferenceKey('primary:55:66:offline'),
    annotationsPreferenceKey('primary:77:88:staged'),
  ]);
  // Active retained offline book preference is still intact
  expect(JSON.parse(prefs.get(bookmarksPreferenceKey('primary:1:2:offline')) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-active-offline' }),
  ]);
  // Both orphaned notes were promoted
  expect(JSON.parse(prefs.get(bookmarksPreferenceKey('primary:55:66')) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-orphaned-offline' }),
  ]);
  expect(JSON.parse(prefs.get(annotationsPreferenceKey('primary:900:901')) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'ann-orphaned-staged' }),
  ]);
  // Orphaned preference keys were deleted
  expect(prefs.has(bookmarksPreferenceKey('primary:55:66:offline'))).toBe(false);
  expect(prefs.has(annotationsPreferenceKey('primary:77:88:staged'))).toBe(false);
});

it('clears pre-existing browser sync_queue rows on newer v4 restore, skips stale reconnect uploads, and keeps restored position on reopen', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  vi.resetModules();
  const database = await import('./database');
  const { flushProgress } = await import('../sync/sync');

  const serverId = 'primary';
  await database.saveServer({
    id: serverId,
    baseUrl: 'https://kavita.example',
    displayName: 'Primary Kavita',
    credentialRef: 'server:primary',
    kavitaVersion: '0.8.2',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  });

  const restoredBook: BookRecord = {
    id: `${serverId}:71:710`,
    serverId,
    libraryId: 1,
    seriesId: 71,
    volumeId: 1,
    chapterId: 710,
    fileId: 7100,
    title: 'Browser Restored Offline Book',
    author: 'Offline Author',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1024,
    remoteAvailable: true,
    syncProgress: true,
  };
  const newerLocalBook: BookRecord = {
    ...restoredBook,
    id: `${serverId}:72:720`,
    seriesId: 72,
    chapterId: 720,
    fileId: 7200,
    title: 'Browser Newer Local Book',
  };
  await database.reconcileBooks(serverId, [restoredBook, newerLocalBook]);

  const baselineRemote = {
    libraryId: restoredBook.libraryId,
    seriesId: restoredBook.seriesId,
    volumeId: restoredBook.volumeId,
    chapterId: restoredBook.chapterId,
    pageNum: 40,
    bookScrollId: '/body/p[40]',
    lastModifiedUtc: '2026-10-01T00:00:00.000Z',
  };
  await database.saveRemoteProgress(restoredBook, baselineRemote, null, 'epubcfi(/6/8!/4/2)');

  await database.saveLocalProgress(
    restoredBook,
    'epubcfi(/6/10!/4/2)',
    '/body/p[50]',
    0.25,
    5,
    'Chapter 5',
  );
  await database.saveLocalProgress(
    newerLocalBook,
    'epubcfi(/6/20!/4/2)',
    '/body/p[90]',
    0.85,
    10,
    'Chapter 10',
  );
  expect(await database.getPendingSync(serverId)).toHaveLength(2);

  const offlineState = await database.getReadingState(restoredBook.id);
  const newerBackupTimestamp = new Date(
    Date.parse(offlineState!.localUpdatedAt) + 60_000,
  ).toISOString();

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: restoredBook.id,
          title: restoredBook.title,
          author: restoredBook.author,
          series: restoredBook.series,
          readingState: {
            cfi: 'epubcfi(/6/16!/4/2/1:0)',
            xpath: '/body/p[80]',
            percentage: 0.72,
            chapterLabel: 'Chapter 8',
            localUpdatedAt: newerBackupTimestamp,
          },
          bookmarks: [],
          annotations: [],
        },
        {
          bookId: newerLocalBook.id,
          title: newerLocalBook.title,
          author: newerLocalBook.author,
          series: newerLocalBook.series,
          readingState: {
            cfi: 'epubcfi(/6/4!/4/2)',
            xpath: '/body/p[2]',
            percentage: 0.1,
            chapterLabel: 'Chapter 1',
            localUpdatedAt: '2020-01-01T00:00:00.000Z',
          },
          bookmarks: [],
          annotations: [],
        },
      ],
      'b'.repeat(64),
    ),
  );

  const outcome = await database.restoreReadingNotesBackupForCatalog(backup, serverId, () => true, {
    includeSummary: true,
  });
  expect(outcome.restoredPositionCount).toBe(1);

  const readingSlice = JSON.parse(
    storage.getItem(database.BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  ) as { syncQueue?: Record<string, unknown> };
  expect(readingSlice.syncQueue?.[restoredBook.id]).toBeUndefined();
  expect((await database.getPendingSync(serverId)).map((item) => item.bookId)).toEqual([
    newerLocalBook.id,
  ]);

  const saveProgress = vi.fn().mockResolvedValue(undefined);
  await flushProgress({ saveProgress } as never, serverId);
  expect(saveProgress).toHaveBeenCalledTimes(1);
  expect(saveProgress).toHaveBeenCalledWith(
    expect.objectContaining({ chapterId: newerLocalBook.chapterId }),
    expect.any(AbortSignal),
  );

  const restoredState = await database.getReadingState(restoredBook.id);
  expect(restoredState).toMatchObject({
    cfi: 'epubcfi(/6/16!/4/2/1:0)',
    xpath: '/body/p[80]',
    percentage: 0.72,
    pendingSync: false,
    serverPageNum: 40,
    serverXpath: '/body/p[40]',
  });
  expect(chooseOpenProgress(restoredState, baselineRemote, restoredBook.pages, true)).toBe('local');
});

it('filters orphaned browser sync_queue rows and guards confirmSync against regressing syncRevision or overwriting readingState', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  const serverId = 'server';
  const orphanClearedId = `${serverId}:1:11`;
  const orphanMismatchId = `${serverId}:1:12`;
  const staleUpdatedAt = '2026-10-01T00:00:00.000Z';
  const restoredUpdatedAt = '2026-10-02T00:00:00.000Z';
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: serverId,
        displayName: 'Home Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_server',
        kavitaVersion: '0.8.0',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [
        {
          id: orphanClearedId,
          serverId,
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 11,
          fileId: 110,
          title: 'Orphan Cleared Book',
          author: null,
          series: null,
          seriesIndex: null,
          pages: 200,
          pagesRead: 0,
          format: 'epub',
          coverUrl: null,
          coverCacheKey: null,
          downloadPath: null,
          downloadedAt: null,
          fileSize: null,
          lastModifiedUtc: null,
          metadataRefreshedAt: '2026-10-01T00:00:00.000Z',
          remoteAvailable: true,
        },
        {
          id: orphanMismatchId,
          serverId,
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 12,
          fileId: 120,
          title: 'Orphan Mismatch Book',
          author: null,
          series: null,
          seriesIndex: null,
          pages: 200,
          pagesRead: 0,
          format: 'epub',
          coverUrl: null,
          coverCacheKey: null,
          downloadPath: null,
          downloadedAt: null,
          fileSize: null,
          lastModifiedUtc: null,
          metadataRefreshedAt: '2026-10-01T00:00:00.000Z',
          remoteAvailable: true,
        },
      ],
      readingState: {
        [orphanClearedId]: {
          cfi: 'epubcfi(/6/14!/4/2)',
          xpath: '/body/p[70]',
          percentage: 0.7,
          localUpdatedAt: restoredUpdatedAt,
          syncedLocalUpdatedAt: '2026-09-30T00:00:00.000Z',
          localSyncedAt: '2026-09-30T00:00:00.000Z',
          serverPageNum: 20,
          serverXpath: '/body/p[20]',
          serverUpdatedAt: '2026-09-30T00:00:00.000Z',
          pendingSync: false,
          syncRevision: 3,
        },
        [orphanMismatchId]: {
          cfi: 'epubcfi(/6/18!/4/2)',
          xpath: '/body/p[90]',
          percentage: 0.9,
          localUpdatedAt: restoredUpdatedAt,
          syncedLocalUpdatedAt: null,
          localSyncedAt: null,
          serverPageNum: 10,
          serverXpath: '/body/p[10]',
          serverUpdatedAt: '2026-09-30T00:00:00.000Z',
          pendingSync: true,
          syncRevision: 4,
        },
      },
      syncQueue: {
        [orphanClearedId]: {
          bookId: orphanClearedId,
          serverId,
          payloadJson: '{"libraryId":1,"seriesId":1,"volumeId":1,"chapterId":11,"pageNum":30}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: staleUpdatedAt,
          updatedAt: staleUpdatedAt,
          revision: 2,
        },
        [orphanMismatchId]: {
          bookId: orphanMismatchId,
          serverId,
          payloadJson: '{"libraryId":1,"seriesId":1,"volumeId":1,"chapterId":12,"pageNum":40}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: staleUpdatedAt,
          updatedAt: staleUpdatedAt,
          revision: 2,
        },
      },
      preferences: {},
    }),
  );

  vi.resetModules();
  const database = await import('./database');
  const { flushProgress } = await import('../sync/sync');

  expect(await database.getPendingSync(serverId)).toEqual([]);
  expect(
    await database.getActivePendingSyncItem(serverId, orphanClearedId, 2, staleUpdatedAt),
  ).toBeNull();
  expect(
    await database.getActivePendingSyncItem(serverId, orphanMismatchId, 2, staleUpdatedAt),
  ).toBeNull();
  expect(await database.getSyncStatus(serverId)).toMatchObject({
    pendingCount: 0,
    failedCount: 0,
    conflictCount: 0,
  });

  const saveProgress = vi.fn().mockResolvedValue(undefined);
  await flushProgress({ saveProgress } as never, serverId);
  expect(saveProgress).not.toHaveBeenCalled();

  const clearedBefore = await database.getReadingState(orphanClearedId);
  const mismatchBefore = await database.getReadingState(orphanMismatchId);
  await database.confirmSync(orphanClearedId, '2026-12-01T00:00:00.000Z', 2, staleUpdatedAt);
  await database.confirmSync(orphanMismatchId, '2026-12-01T00:00:00.000Z', 2, staleUpdatedAt);

  const savedSlice = JSON.parse(
    storage.getItem(database.BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  ) as { syncQueue?: Record<string, unknown> };
  expect(savedSlice.syncQueue).toEqual({});
  expect(await database.getReadingState(orphanClearedId)).toEqual(clearedBefore);
  expect(await database.getReadingState(orphanMismatchId)).toEqual(mismatchBefore);
});

it('prevents colliding staged sourceBookId rows from claiming the same incoming book in Stage 1', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: 'primary',
        displayName: 'Primary Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_primary',
        kavitaVersion: '0.8.2',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [],
      readingState: {},
      syncQueue: {},
      preferences: {},
      stagedReadingNotes: {
        'staged-1': {
          stagedId: 'staged-1',
          serverId: 'primary',
          sourceBookId: 'primary:10:20',
          title: 'Shared Coordinates Book',
          author: 'Author One',
          series: null,
          chapterKey: null,
          fileName: null,
          libraryId: 1,
          seriesId: 10,
          chapterId: 20,
          fileId: null,
          bookmarksJson: JSON.stringify([
            { ...importedBookmark, id: 'bm-staged-first', label: 'First staged claim' },
          ]),
          annotationsJson: '[]',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        'staged-2': {
          stagedId: 'staged-2',
          serverId: 'primary',
          sourceBookId: 'primary:10:20:staged',
          title: 'Shared Coordinates Book',
          author: 'Author One',
          series: null,
          chapterKey: null,
          fileName: null,
          libraryId: 1,
          seriesId: 10,
          chapterId: 20,
          fileId: null,
          bookmarksJson: JSON.stringify([
            { ...importedBookmark, id: 'bm-staged-second', label: 'Second colliding claim' },
          ]),
          annotationsJson: '[]',
          updatedAt: '2026-10-02T00:00:00.000Z',
        },
      },
    }),
  );

  vi.resetModules();
  const database = await import('./database');

  const incoming: BookRecord = {
    id: 'primary:10:20',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 10,
    volumeId: 1,
    chapterId: 20,
    title: 'Shared Coordinates Book',
    author: 'Author One',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-10-03T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };

  await database.reconcileBooks('primary', [incoming]);

  const prefs = await database.getPreferences([bookmarksPreferenceKey('primary:10:20')]);
  expect(JSON.parse(prefs.get(bookmarksPreferenceKey('primary:10:20')) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-staged-first', label: 'First staged claim' }),
  ]);

  const remainingStaged = await database.getStagedReadingNotes('primary');
  expect(remainingStaged).toHaveLength(1);
  expect(remainingStaged[0]).toMatchObject({
    stagedId: 'staged-2',
    sourceBookId: 'primary:10:20:staged',
  });
  expect(JSON.parse(remainingStaged[0]!.bookmarksJson)).toEqual([
    expect.objectContaining({ id: 'bm-staged-second', label: 'Second colliding claim' }),
  ]);
});

it('displaces unmatched legacy staged preferences via displacedStagedMoves when an incoming book reuses the same ID for a different work', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: 'primary',
        displayName: 'Primary Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_primary',
        kavitaVersion: '0.8.2',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [],
      readingState: {},
      syncQueue: {},
      preferences: {
        [bookmarksPreferenceKey('primary:10:20')]: JSON.stringify([
          { ...importedBookmark, id: 'bm-legacy-alpha', label: 'Legacy Alpha note' },
        ]),
        [noteMetaPreferenceKey('primary:10:20')]: JSON.stringify({
          title: 'Alpha Chronicle',
          author: 'Author Alpha',
          series: null,
        }),
      },
      stagedReadingNotes: {},
    }),
  );

  vi.resetModules();
  const database = await import('./database');

  const incomingDifferentWork: BookRecord = {
    id: 'primary:10:20',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 10,
    volumeId: 1,
    chapterId: 20,
    title: 'Beta Anthology',
    author: 'Author Beta',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 180,
    pagesRead: 0,
    createdAt: '2026-10-03T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };

  await database.reconcileBooks('primary', [incomingDifferentWork]);

  const prefs = await database.getPreferences([
    bookmarksPreferenceKey('primary:10:20'),
    noteMetaPreferenceKey('primary:10:20'),
    bookmarksPreferenceKey('primary:10:20:staged'),
    noteMetaPreferenceKey('primary:10:20:staged'),
  ]);

  expect(prefs.has(bookmarksPreferenceKey('primary:10:20'))).toBe(false);
  expect(prefs.has(noteMetaPreferenceKey('primary:10:20'))).toBe(false);
  expect(JSON.parse(prefs.get(bookmarksPreferenceKey('primary:10:20:staged')) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-legacy-alpha', label: 'Legacy Alpha note' }),
  ]);
  expect(
    JSON.parse(prefs.get(noteMetaPreferenceKey('primary:10:20:staged')) ?? '{}'),
  ).toMatchObject({
    title: 'Alpha Chronicle',
    author: 'Author Alpha',
  });
});

it('reads staged reading notes across servers when serverId is omitted and handles missing staged_reading_notes tables', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [],
      readingState: {},
      syncQueue: {},
      preferences: {},
      stagedReadingNotes: {
        'staged-b': {
          stagedId: 'staged-b',
          serverId: 'server-b',
          sourceBookId: 'server-b:2:20',
          title: 'Second Server Book',
          author: null,
          series: null,
          chapterKey: null,
          fileName: null,
          libraryId: 1,
          seriesId: 2,
          chapterId: 20,
          fileId: null,
          bookmarksJson: JSON.stringify([importedBookmark]),
          annotationsJson: '[]',
          updatedAt: '2026-10-02T00:00:00.000Z',
        },
        'staged-a': {
          stagedId: 'staged-a',
          serverId: 'server-a',
          sourceBookId: 'server-a:1:10',
          title: 'First Server Book',
          author: null,
          series: null,
          chapterKey: null,
          fileName: null,
          libraryId: 1,
          seriesId: 1,
          chapterId: 10,
          fileId: null,
          bookmarksJson: '[]',
          annotationsJson: JSON.stringify([importedAnnotation]),
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
      },
    }),
  );

  vi.resetModules();
  const database = await import('./database');
  const {
    queryStagedReadingNotesOnConnection,
    SELECT_ALL_STAGED_READING_NOTES_SQL,
    SELECT_STAGED_READING_NOTES_SQL,
  } = await import('./staged-reading-notes');

  const allStaged = await database.getStagedReadingNotes();
  expect(allStaged.map((row) => row.stagedId)).toEqual(['staged-a', 'staged-b']);
  expect(allStaged.map((row) => row.serverId)).toEqual(['server-a', 'server-b']);

  const scopedStaged = await database.getStagedReadingNotes('server-b');
  expect(scopedStaged.map((row) => row.stagedId)).toEqual(['staged-b']);

  const queryCalls: Array<{ statement: string; values: unknown[] | undefined }> = [];
  const rows = await queryStagedReadingNotesOnConnection(
    async (statement, values) => {
      queryCalls.push({ statement, values });
      return {
        values: [
          {
            staged_id: 'staged-a',
            server_id: 'server-a',
            source_book_id: 'server-a:1:10',
            title: 'First Server Book',
            author: null,
            series: null,
            chapter_key: null,
            file_name: null,
            library_id: 1,
            series_id: 1,
            chapter_id: 10,
            file_id: null,
            bookmarks_json: '[]',
            annotations_json: JSON.stringify([importedAnnotation]),
            updated_at: '2026-10-01T00:00:00.000Z',
          },
        ],
      };
    },
    undefined,
    {
      parseStagedReadingNoteRecord: (raw) => raw as never,
      isMissingTableError: () => false,
    },
  );
  expect(rows).toHaveLength(1);
  expect(queryCalls).toEqual([
    { statement: SELECT_ALL_STAGED_READING_NOTES_SQL, values: undefined },
  ]);

  const scopedCalls: Array<{ statement: string; values: unknown[] | undefined }> = [];
  await queryStagedReadingNotesOnConnection(
    async (statement, values) => {
      scopedCalls.push({ statement, values });
      return { values: [] };
    },
    'server-a',
    {
      parseStagedReadingNoteRecord: (raw) => raw as never,
      isMissingTableError: () => false,
    },
  );
  expect(scopedCalls).toEqual([
    { statement: SELECT_STAGED_READING_NOTES_SQL, values: ['server-a'] },
  ]);

  const missingTableResult = await queryStagedReadingNotesOnConnection(
    async () => {
      throw new Error('no such table: staged_reading_notes');
    },
    undefined,
    {
      parseStagedReadingNoteRecord: (raw) => raw as never,
      isMissingTableError: (error, tableName) =>
        error instanceof Error && error.message.includes(`no such table: ${tableName}`),
    },
  );
  expect(missingTableResult).toEqual([]);
});

it('removes matching browser unconfirmed upload entries when backup restore replaces reading state', async () => {
  const storage = new MemoryStorage();
  const serverId = 'server';
  const restoredBookId = `${serverId}:1:2`;
  const untouchedBookId = `${serverId}:1:3`;
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: {
        id: serverId,
        displayName: 'Home Kavita',
        baseUrl: 'https://kavita.example',
        credentialRef: 'cred_server',
        kavitaVersion: '0.8.0',
        lastConnectedAt: '2026-10-01T00:00:00.000Z',
      },
      books: [
        {
          id: restoredBookId,
          serverId,
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 2,
          fileId: 10,
          title: 'Restored Book',
          author: null,
          series: null,
          seriesIndex: null,
          pages: 200,
          pagesRead: 0,
          format: 'epub',
          coverUrl: null,
          coverCacheKey: null,
          downloadPath: null,
          downloadedAt: null,
          fileSize: null,
          lastModifiedUtc: null,
          metadataRefreshedAt: '2026-10-01T00:00:00.000Z',
          remoteAvailable: true,
        },
        {
          id: untouchedBookId,
          serverId,
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 3,
          fileId: 11,
          title: 'Untouched Book',
          author: null,
          series: null,
          seriesIndex: null,
          pages: 200,
          pagesRead: 0,
          format: 'epub',
          coverUrl: null,
          coverCacheKey: null,
          downloadPath: null,
          downloadedAt: null,
          fileSize: null,
          lastModifiedUtc: null,
          metadataRefreshedAt: '2026-10-01T00:00:00.000Z',
          remoteAvailable: true,
        },
      ],
      readingState: {
        [restoredBookId]: {
          cfi: 'epubcfi(/6/6!/4/2)',
          xpath: '/body/p[10]',
          percentage: 0.2,
          localUpdatedAt: '2026-10-02T00:00:00.000Z',
          syncedLocalUpdatedAt: null,
          localSyncedAt: null,
          serverPageNum: null,
          serverXpath: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 1,
        },
      },
      syncQueue: {
        [restoredBookId]: {
          bookId: restoredBookId,
          serverId,
          payloadJson: '{"libraryId":1,"seriesId":1,"volumeId":1,"chapterId":2,"pageNum":40}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: '2026-10-02T00:00:00.000Z',
          updatedAt: '2026-10-02T00:00:00.000Z',
          revision: 1,
        },
      },
      preferences: {},
    }),
  );

  vi.resetModules();
  const database = await import('./database');
  const { getUnconfirmedUpload, recordUnconfirmedUpload } =
    await import('../sync/unconfirmed-uploads');

  const recentServerUpdatedAt = new Date().toISOString();
  await recordUnconfirmedUpload(serverId, restoredBookId, {
    status: 'accepted',
    revision: 1,
    updatedAt: '2026-10-02T00:00:00.000Z',
    payload: '{"libraryId":1,"seriesId":1,"volumeId":1,"chapterId":2,"pageNum":40}',
    serverUpdatedAt: recentServerUpdatedAt,
  });
  await recordUnconfirmedUpload(serverId, untouchedBookId, {
    status: 'accepted',
    revision: 1,
    updatedAt: '2026-10-02T00:00:00.000Z',
    payload: '{"libraryId":1,"seriesId":1,"volumeId":1,"chapterId":3,"pageNum":50}',
    serverUpdatedAt: recentServerUpdatedAt,
  });
  expect(await getUnconfirmedUpload(serverId, restoredBookId)).toBeDefined();
  expect(await getUnconfirmedUpload(serverId, untouchedBookId)).toBeDefined();

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: restoredBookId,
          title: 'Restored Book',
          author: null,
          series: null,
          bookmarks: [],
          annotations: [],
          readingState: {
            cfi: 'epubcfi(/6/12!/4/2)',
            xpath: '/body/p[60]',
            percentage: 0.6,
            localUpdatedAt: '2026-10-03T00:00:00.000Z',
          },
        },
      ],
      'a'.repeat(64),
    ),
  );

  const outcome = await database.restoreReadingNotesBackupForCatalog(backup, serverId);
  expect(outcome.restoredPositionCount).toBe(1);
  expect(await getUnconfirmedUpload(serverId, restoredBookId)).toBeUndefined();
  expect(await getUnconfirmedUpload(serverId, untouchedBookId)).toBeDefined();
});

it('restores v5 reader and app preferences atomically with book notes, respects restorePreferences: false, and supports preferences-only backups', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  const serverId = 'server';
  const book: BookRecord = {
    id: `${serverId}:1:10`,
    serverId,
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 10,
    fileId: null,
    title: 'Dune',
    author: 'Frank Herbert',
    series: 'Dune',
    descriptionHtml: null,
    chapterKey: null,
    pages: 412,
    pagesRead: 0,
    format: 'epub',
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };
  const database = await import('./database');
  await database.saveServer({
    id: serverId,
    displayName: 'Home Kavita',
    baseUrl: 'https://kavita.example',
    credentialRef: 'cred_server',
    kavitaVersion: '0.8.0',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  });
  await database.reconcileBooks(serverId, [book]);
  await database.setPreference('uiTheme', 'fennec');
  await database.setPreference('libraryView', 'grid');

  const { APPEARANCE_PREFERENCE_KEY, parseReadingNotesBackup, serializeReadingNotesBackup } =
    await import('../reader/notes-backup');
  const { defaultAppearance } = await import('../reader/appearance');

  const customReader = {
    ...defaultAppearance,
    mode: 'dark' as const,
    fontFamily: 'sans' as const,
    fontSize: 24,
    volumeButtons: true,
    invertHardwareButtons: true,
  };
  const v5Backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.25,
              label: 'Ch 1',
              savedAt: '2026-10-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      'a'.repeat(64),
      '2026-12-10T00:00:00.000Z',
      {
        reader: customReader,
        app: {
          uiTheme: 'catppuccin',
          uiMode: 'light',
          locale: 'fr',
          syncFurthest: 'false',
          libraryView: 'list',
          libraryDownloadedOnly: 'true',
          libraryHideCompleted: 'false',
        },
      },
    ),
  );

  // Opting out of preferences restores book notes without modifying existing local preferences.
  const notesOnlyOutcome = await database.restoreReadingNotesBackupForCatalog(
    v5Backup,
    serverId,
    () => true,
    { restorePreferences: false },
  );
  expect(notesOnlyOutcome).toEqual({
    matchedBookCount: 1,
    stagedBookCount: 0,
    skippedBookCount: 0,
  });
  const prefsAfterNotesOnly = await database.getPreferences([
    'uiTheme',
    'libraryView',
    APPEARANCE_PREFERENCE_KEY,
  ]);
  expect(prefsAfterNotesOnly.get('uiTheme')).toBe('fennec');
  expect(prefsAfterNotesOnly.get('libraryView')).toBe('grid');
  expect(prefsAfterNotesOnly.get(APPEARANCE_PREFERENCE_KEY)).toBeUndefined();

  // Default restore writes validated appearance and app preferences atomically.
  const fullOutcome = await database.restoreReadingNotesBackupForCatalog(v5Backup, serverId);
  expect(fullOutcome).toEqual({
    matchedBookCount: 1,
    stagedBookCount: 0,
    skippedBookCount: 0,
    restoredPreferences: true,
    restoredReaderPreferences: true,
    restoredAppPreferences: true,
  });
  const prefsAfterFull = await database.getPreferences([
    APPEARANCE_PREFERENCE_KEY,
    'uiTheme',
    'uiMode',
    'uiLocale',
    'syncFurthest',
    'libraryView',
    'libraryDownloadedOnly',
    'libraryHideCompleted',
  ]);
  expect(JSON.parse(prefsAfterFull.get(APPEARANCE_PREFERENCE_KEY) ?? '{}')).toEqual(customReader);
  expect(prefsAfterFull.get('uiTheme')).toBe('catppuccin');
  expect(prefsAfterFull.get('uiMode')).toBe('light');
  expect(prefsAfterFull.get('uiLocale')).toBe('fr');
  expect(prefsAfterFull.get('syncFurthest')).toBe('false');
  expect(prefsAfterFull.get('libraryView')).toBe('list');
  expect(prefsAfterFull.get('libraryDownloadedOnly')).toBe('true');
  expect(prefsAfterFull.get('libraryHideCompleted')).toBe('false');

  // Preferences-only v5 backup (books: []) succeeds and updates preferences.
  const prefsOnlyBackup = parseReadingNotesBackup(
    serializeReadingNotesBackup([], 'b'.repeat(64), '2026-12-10T01:00:00.000Z', {
      reader: { ...customReader, fontSize: 20 },
      app: { uiTheme: 'eink', uiMode: 'dark' },
    }),
  );
  const prefsOnlyOutcome = await database.restoreReadingNotesBackupForCatalog(
    prefsOnlyBackup,
    serverId,
  );
  expect(prefsOnlyOutcome).toEqual({
    matchedBookCount: 0,
    stagedBookCount: 0,
    skippedBookCount: 0,
    restoredPreferences: true,
    restoredReaderPreferences: true,
    restoredAppPreferences: true,
  });
  const prefsAfterPrefsOnly = await database.getPreferences([
    APPEARANCE_PREFERENCE_KEY,
    'uiTheme',
    'uiMode',
  ]);
  expect(prefsAfterPrefsOnly.get('uiTheme')).toBe('eink');
  expect(prefsAfterPrefsOnly.get('uiMode')).toBe('dark');
  expect(JSON.parse(prefsAfterPrefsOnly.get(APPEARANCE_PREFERENCE_KEY) ?? '{}')).toMatchObject({
    fontSize: 20,
  });
});
