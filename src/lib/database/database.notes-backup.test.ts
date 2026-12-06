// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';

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

it('reads all note preference prefixes, skips unsynced books, and merges imported notes without clearing local or unrelated data', async () => {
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
      ],
      'a'.repeat(64),
    ),
  );

  const before = await database.getPreferencesByPrefix(['readerBookmarks:', 'readerAnnotations:']);
  expect(before.has(bookmarksPreferenceKey('server:1:2'))).toBe(true);
  expect(await database.restoreReadingNotesBackupForCatalog(backup, 'server')).toEqual({
    matchedBookCount: 1,
    skippedBookCount: 1,
  });
  const restored = await database.getPreferences([
    bookmarksPreferenceKey('server:1:2'),
    annotationsPreferenceKey('server:1:2'),
    bookmarksPreferenceKey('server:9:99'),
    'readerReturnStack:server:1:2',
    'librarySort',
  ]);
  expect(JSON.parse(restored.get(bookmarksPreferenceKey('server:1:2')) ?? '[]')).toHaveLength(2);
  expect(JSON.parse(restored.get(annotationsPreferenceKey('server:1:2')) ?? '[]')).toEqual([
    importedAnnotation,
  ]);
  expect(restored.has(bookmarksPreferenceKey('server:9:99'))).toBe(false);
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
    skippedBookCount: 0,
  });
  const snapshotAfterCatalogRestore = storage.getItem(BROWSER_STORAGE_KEY);
  setItemSpy.mockClear();
  storage.failWrites = true;

  await expect(database.restoreReadingNotesBackupForCatalog(backup, 'server')).resolves.toEqual({
    matchedBookCount: 1,
    skippedBookCount: 0,
  });
  expect(setItemSpy).not.toHaveBeenCalled();
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(snapshotAfterCatalogRestore);
});
