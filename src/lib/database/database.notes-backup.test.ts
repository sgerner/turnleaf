// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  parseReadingNotesBackup,
  readingNotePreferencePrefixesForServer,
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
      serverConfig: null,
      books: [],
      readingState: {},
      syncQueue: {},
      preferences: {
        [bookmarksPreferenceKey('server:1:2')]:
          '[{"id":"existing","cfi":"cfi-existing","href":"chapter.xhtml","percentage":0.2,"label":"Existing","savedAt":"2026-10-01T00:00:00.000Z"}]',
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

it('reads all note preference prefixes and merges imported notes without clearing local or unrelated data', async () => {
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
      ],
      'a'.repeat(64),
    ),
  );

  const before = await database.getPreferencesByPrefix(['readerBookmarks:', 'readerAnnotations:']);
  expect(before.has(bookmarksPreferenceKey('server:1:2'))).toBe(true);
  expect(await database.restoreReadingNotesBackup(backup, 'server')).toBe(1);
  const restored = await database.getPreferences([
    bookmarksPreferenceKey('server:1:2'),
    annotationsPreferenceKey('server:1:2'),
    'readerReturnStack:server:1:2',
    'librarySort',
  ]);
  expect(JSON.parse(restored.get(bookmarksPreferenceKey('server:1:2')) ?? '[]')).toHaveLength(2);
  expect(JSON.parse(restored.get(annotationsPreferenceKey('server:1:2')) ?? '[]')).toEqual([
    importedAnnotation,
  ]);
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
  await expect(database.restoreReadingNotesBackup(backup, 'server')).rejects.toThrow(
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
  expect(await database.restoreReadingNotesBackup(backup, 'server', () => false)).toBe(0);
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('does not restore entries outside the selected server namespace', async () => {
  const storage = new MemoryStorage();
  installState(storage);
  const before = storage.getItem(BROWSER_STORAGE_KEY);
  vi.resetModules();
  const database = await import('./database');
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'other-server:1:2',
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
  expect(await database.restoreReadingNotesBackup(backup, 'server')).toBe(0);
  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('scopes browser prefix reads, restore merges, and getBookNoteMetadata to the active server', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [
        {
          id: 'server:1:2',
          serverId: 'server',
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 2,
          title: 'Scoped Book',
          author: 'Scoped Author',
          series: 'Scoped Series',
          descriptionHtml: '<p>Large description</p>',
          format: 'epub',
          pages: 100,
          pagesRead: 10,
          createdAt: '2026-10-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
        },
        {
          id: 'other:1:2',
          serverId: 'other',
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 2,
          title: 'Other Book',
          author: 'Other Author',
          series: null,
          descriptionHtml: null,
          format: 'epub',
          pages: 80,
          pagesRead: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
        },
      ],
      readingState: {},
      syncQueue: {},
      preferences: {
        [bookmarksPreferenceKey('server:1:2')]: JSON.stringify([importedBookmark]),
        [bookmarksPreferenceKey('other:1:2')]:
          '[{"id":"other-bm","cfi":"cfi-o","href":"c.xhtml","percentage":0.1,"label":"Other","savedAt":"2026-10-01T00:00:00.000Z"}]',
        librarySort: 'title',
      },
    }),
  );
  vi.resetModules();
  const database = await import('./database');

  const scopedPrefs = await database.getPreferencesByPrefix(
    readingNotePreferencePrefixesForServer('server'),
  );
  expect([...scopedPrefs.keys()]).toEqual([bookmarksPreferenceKey('server:1:2')]);

  await expect(database.getBookNoteMetadata('server', [])).resolves.toEqual([]);
  await expect(
    database.getBookNoteMetadata('server', ['server:1:2', 'server:1:2', 'other:1:2', 'server:9:9']),
  ).resolves.toEqual([
    {
      id: 'server:1:2',
      title: 'Scoped Book',
      author: 'Scoped Author',
      series: 'Scoped Series',
    },
  ]);

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'server:1:2',
          title: 'Scoped Book',
          author: 'Scoped Author',
          series: 'Scoped Series',
          bookmarks: [],
          annotations: [importedAnnotation],
        },
        {
          bookId: 'other:1:2',
          title: 'Other Book',
          author: null,
          series: null,
          bookmarks: [],
          annotations: [importedAnnotation],
        },
      ],
      'b'.repeat(64),
    ),
  );
  expect(await database.restoreReadingNotesBackup(backup, 'server')).toBe(1);
  const afterOther = await database.getPreferencesByPrefix(
    readingNotePreferencePrefixesForServer('other'),
  );
  expect([...afterOther.keys()]).toEqual([bookmarksPreferenceKey('other:1:2')]);
});
