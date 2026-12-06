import { describe, expect, it, vi } from 'vitest';
import {
  ANNOTATIONS_PREFERENCE_PREFIX,
  annotationsPreferenceKey,
  bookIdsWithSavedNotes,
  BOOKMARKS_PREFERENCE_PREFIX,
  bookmarksPreferenceKey,
  buildRestorePreferencesUpdate,
  collectLibraryReadingNotes,
  filterReadingNotesBackupForServer,
  NOTES_BACKUP_VERSION,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  readingNotePreferencePrefixesForServer,
  serializeReadingNotesBackup,
} from './notes-backup';

const bookmark = {
  id: 'cfi-a|chapter.xhtml',
  cfi: 'cfi-a',
  href: 'chapter.xhtml',
  percentage: 0.25,
  label: 'Current bookmark',
  savedAt: '2026-10-01T00:00:00.000Z',
};
const annotation = {
  id: 'annotation-a',
  cfi: 'cfi-a',
  excerpt: 'Saved passage',
  note: 'My note',
  createdAt: '2026-10-01T00:00:00.000Z',
};

describe('reading notes backup prefix scoping and single-pass parsing', () => {
  it('scopes reading note preference prefixes to the active server namespace', () => {
    expect(readingNotePreferencePrefixesForServer('srv-1')).toEqual([
      'readerBookmarks:srv-1:',
      'readerAnnotations:srv-1:',
      'readerNoteMeta:srv-1:',
    ]);
    expect(
      readingNotePreferencePrefixesForServer('srv-1', [
        BOOKMARKS_PREFERENCE_PREFIX,
        ANNOTATIONS_PREFERENCE_PREFIX,
      ]),
    ).toEqual(['readerBookmarks:srv-1:', 'readerAnnotations:srv-1:']);
  });

  it('filters candidate book IDs by serverId before parsing and ignores inherited prototype keys', () => {
    const inherited = {
      [bookmarksPreferenceKey('server-a:9:9')]: JSON.stringify([bookmark]),
    };
    const record = Object.assign(Object.create(inherited) as Record<string, string>, {
      [bookmarksPreferenceKey('server-a:1:2')]: JSON.stringify([bookmark]),
      [annotationsPreferenceKey('server-a:1:3')]: '[]',
      [bookmarksPreferenceKey('server-b:1:4')]: JSON.stringify([bookmark]),
    });
    // Also ensure getPrefValue ignores prototype values even when candidate key exists from own annotations
    inherited[bookmarksPreferenceKey('server-a:1:5')] = JSON.stringify([bookmark]);
    record[annotationsPreferenceKey('server-a:1:5')] = '[null]';

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const ids = bookIdsWithSavedNotes(record, 'server-a');
      expect([...ids]).toEqual(['server-a:1:2']);
      // Parses server-a:1:2 bookmarks (1) and server-a:1:5 own annotations (1);
      // skips server-b:1:4, skips '[]' on server-a:1:3, and ignores prototype bookmarks on server-a:1:5.
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('parses bookmarks and annotations once per candidate book and skips noteMeta when knownBooks is complete', () => {
    const preferences = new Map([
      [bookmarksPreferenceKey('server-a:1:2'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server-a:1:2'), JSON.stringify([annotation])],
      [
        noteMetaPreferenceKey('server-a:1:2'),
        JSON.stringify({ title: 'Stale Meta', author: 'Stale Author', series: 'Stale Series' }),
      ],
      [bookmarksPreferenceKey('server-a:1:3'), '[]'],
      [bookmarksPreferenceKey('server-b:1:9'), JSON.stringify([bookmark])],
    ]);
    const knownBooks = [
      { id: 'server-a:1:1', title: 'Unrelated', author: 'Someone', series: 'Other' },
      { id: 'server-a:1:2', title: 'Dune', author: 'Frank Herbert', series: 'Dune Chronicles' },
    ];

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const exported = collectLibraryReadingNotes(preferences, knownBooks, 'server-a');
      expect(exported).toEqual([
        {
          bookId: 'server-a:1:2',
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          bookmarks: [bookmark],
          annotations: [annotation],
        },
      ]);
      // Exactly 1 parse for bookmarks + 1 parse for annotations (noteMeta, '[]', and server-b are never parsed)
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('falls back to readerNoteMeta when knownBooks is missing or has null author or series', () => {
    const preferences = new Map([
      [bookmarksPreferenceKey('server:1:1'), JSON.stringify([bookmark])],
      [
        noteMetaPreferenceKey('server:1:1'),
        JSON.stringify({
          title: 'Saved Title 1',
          author: 'Saved Author 1',
          series: 'Saved Series 1',
        }),
      ],
      [annotationsPreferenceKey('server:1:2'), JSON.stringify([annotation])],
      [
        noteMetaPreferenceKey('server:1:2'),
        JSON.stringify({
          title: 'Saved Title 2',
          author: 'Saved Author 2',
          series: 'Saved Series 2',
        }),
      ],
      [bookmarksPreferenceKey('server:1:3'), JSON.stringify([bookmark])],
      [
        noteMetaPreferenceKey('server:1:3'),
        JSON.stringify({
          title: 'Saved Title 3',
          author: 'Saved Author 3',
          series: 'Saved Series 3',
        }),
      ],
    ]);

    const exported = collectLibraryReadingNotes(
      preferences,
      [
        { id: 'server:1:1', title: 'Catalog Title 1', author: null, series: 'Catalog Series 1' },
        { id: 'server:1:2', title: 'Catalog Title 2', author: 'Catalog Author 2', series: null },
      ],
      'server',
    );
    expect(exported).toEqual([
      {
        bookId: 'server:1:1',
        title: 'Catalog Title 1',
        author: 'Saved Author 1',
        series: 'Catalog Series 1',
        bookmarks: [bookmark],
        annotations: [],
      },
      {
        bookId: 'server:1:2',
        title: 'Catalog Title 2',
        author: 'Catalog Author 2',
        series: 'Saved Series 2',
        bookmarks: [],
        annotations: [annotation],
      },
      {
        bookId: 'server:1:3',
        title: 'Saved Title 3',
        author: 'Saved Author 3',
        series: 'Saved Series 3',
        bookmarks: [bookmark],
        annotations: [],
      },
    ]);
  });

  it('preserves version 2 backup import, duplicate-book merging, and server-scoped restore updates', () => {
    const rawV2 = JSON.stringify({
      format: 'turnleaf-reading-notes',
      version: 2,
      serverFingerprint: 'd'.repeat(64),
      exportedAt: '2026-10-02T00:00:00.000Z',
      books: [
        {
          bookId: 'server-a:1:2',
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'server-a:1:2',
          title: 'server-a:1:2',
          author: null,
          series: null,
          bookmarks: [],
          annotations: [annotation],
        },
        {
          bookId: 'server-b:1:9',
          title: 'Foreign Book',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ],
    });

    const parsed = parseReadingNotesBackup(rawV2);
    expect(parsed.version).toBe(2);
    expect(parsed.books).toHaveLength(2);

    const scoped = filterReadingNotesBackupForServer(parsed, 'server-a');
    expect(scoped.books).toHaveLength(1);
    expect(scoped.books[0]).toEqual({
      bookId: 'server-a:1:2',
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
      bookmarks: [bookmark],
      annotations: [annotation],
    });

    const reserialized = parseReadingNotesBackup(
      serializeReadingNotesBackup(scoped.books, 'd'.repeat(64), '2026-10-02T00:00:00.000Z'),
    );
    expect(reserialized).toEqual({
      format: 'turnleaf-reading-notes',
      version: NOTES_BACKUP_VERSION,
      serverFingerprint: 'd'.repeat(64),
      exportedAt: '2026-10-02T00:00:00.000Z',
      books: scoped.books,
    });

    const restore = buildRestorePreferencesUpdate(scoped, new Map());
    expect(restore.restoredBookCount).toBe(1);
    expect(JSON.parse(restore.updates.get(bookmarksPreferenceKey('server-a:1:2'))!)).toEqual([
      bookmark,
    ]);
    expect(JSON.parse(restore.updates.get(annotationsPreferenceKey('server-a:1:2'))!)).toEqual([
      annotation,
    ]);
    expect(JSON.parse(restore.updates.get(noteMetaPreferenceKey('server-a:1:2'))!)).toEqual({
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
    });
  });
});
