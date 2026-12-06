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

it('scopes browser prefix reads, v2 restore merges, and getBookNoteMetadata to the active server', async () => {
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
  const restoredServer = await database.getPreferences([
    bookmarksPreferenceKey('server:1:2'),
    annotationsPreferenceKey('server:1:2'),
  ]);
  expect(JSON.parse(restoredServer.get(bookmarksPreferenceKey('server:1:2')) ?? '[]')).toEqual([
    importedBookmark,
  ]);
  expect(JSON.parse(restoredServer.get(annotationsPreferenceKey('server:1:2')) ?? '[]')).toEqual([
    importedAnnotation,
  ]);
  const afterOther = await database.getPreferencesByPrefix(
    readingNotePreferencePrefixesForServer('other'),
  );
  expect([...afterOther.keys()]).toEqual([bookmarksPreferenceKey('other:1:2')]);
});
