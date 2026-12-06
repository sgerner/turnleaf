import { describe, expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookIdsWithSavedNotes,
  bookmarksPreferenceKey,
  buildRestorePreferencesUpdate,
  collectLibraryReadingNotes,
  createReadingNotesServerFingerprint,
  filterReadingNotesBackupForServer,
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

function backup(books: Array<Record<string, unknown>>) {
  return serializeReadingNotesBackup(books as never, 'a'.repeat(64), '2026-10-02T00:00:00.000Z');
}

describe('reading notes backup', () => {
  it('uses a private stable fingerprint for the saved account and libraries', async () => {
    const identity = { accountKey: '7:reader', libraryFingerprint: '1:books:book' };
    const first = await createReadingNotesServerFingerprint(
      'https://user:pass@example.com/kavita/',
      identity,
    );
    const sameAccount = await createReadingNotesServerFingerprint(
      'http://lan.example/kavita',
      identity,
    );
    const otherAccount = await createReadingNotesServerFingerprint('https://example.com/kavita', {
      accountKey: '8:reader',
      libraryFingerprint: '1:books:book',
    });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toBe(sameAccount);
    expect(first).not.toBe(otherAccount);
  });

  it('exports only non-empty saved notes and includes available book metadata', () => {
    const preferences = new Map([
      [bookmarksPreferenceKey('server:1:2'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server:1:2'), JSON.stringify([annotation])],
      [bookmarksPreferenceKey('server:1:3'), '[]'],
    ]);
    const books = collectLibraryReadingNotes(preferences, [
      { id: 'server:1:2', title: 'A Book', author: 'A Writer', series: 'A Series' },
    ]);
    expect(books).toEqual([
      {
        bookId: 'server:1:2',
        title: 'A Book',
        author: 'A Writer',
        series: 'A Series',
        bookmarks: [bookmark],
        annotations: [annotation],
      },
    ]);
  });

  it('rejects malformed or unsupported backup input before producing restore updates', () => {
    expect(() => parseReadingNotesBackup('{')).toThrow('not valid JSON');
    expect(() => parseReadingNotesBackup('{"format":"other","version":1,"books":[]}')).toThrow(
      'Unsupported backup format',
    );
    expect(() =>
      parseReadingNotesBackup(
        `{"format":"turnleaf-reading-notes","version":2,"serverFingerprint":"${'a'.repeat(64)}","books":[{"bookId":"bad\\nID"}]}`,
      ),
    ).toThrow('invalid book identifier');
  });

  it('keeps only entries in the connected server namespace', () => {
    const parsed = parseReadingNotesBackup(
      backup([
        {
          bookId: 'server-a:1:2',
          title: 'A Book',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'server-b:1:2',
          title: 'Another server book',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ]),
    );
    expect(
      filterReadingNotesBackupForServer(parsed, 'server-a').books.map((book) => book.bookId),
    ).toEqual(['server-a:1:2']);
  });

  it('merges backup notes without replacing existing notes or unrelated preferences', () => {
    const incomingBookmark = { ...bookmark, label: 'Older backup label' };
    const incomingAnnotation = { ...annotation, note: '', createdAt: '2026-09-01T00:00:00.000Z' };
    const input = parseReadingNotesBackup(
      backup([
        {
          bookId: 'server:1:2',
          title: 'Stale title',
          author: 'Backup author',
          series: null,
          bookmarks: [incomingBookmark],
          annotations: [incomingAnnotation, { ...annotation, id: 'annotation-b', cfi: 'cfi-b' }],
        },
      ]),
    );
    const existing = new Map([
      [bookmarksPreferenceKey('server:1:2'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server:1:2'), JSON.stringify([annotation])],
      ['librarySort', 'title'],
      ['readerNoteMeta:server:1:2', JSON.stringify({ title: 'Current title' })],
    ]);
    const result = buildRestorePreferencesUpdate(input, existing);
    expect(result.restoredBookCount).toBe(1);
    expect(JSON.parse(result.updates.get(bookmarksPreferenceKey('server:1:2'))!)).toEqual([
      bookmark,
    ]);
    const mergedAnnotations = JSON.parse(
      result.updates.get(annotationsPreferenceKey('server:1:2'))!,
    );
    expect(mergedAnnotations).toHaveLength(2);
    expect(mergedAnnotations.find((item: { cfi: string }) => item.cfi === 'cfi-a')).toMatchObject({
      note: 'My note',
      excerpt: 'Saved passage',
    });
    expect(JSON.parse(result.updates.get('readerNoteMeta:server:1:2')!).title).toBe(
      'Current title',
    );
    expect(result.updates.has('librarySort')).toBe(false);
  });

  it('scopes reading note preference prefixes to the active server namespace', () => {
    expect(readingNotePreferencePrefixesForServer('srv-1')).toEqual([
      'readerBookmarks:srv-1:',
      'readerAnnotations:srv-1:',
      'readerNoteMeta:srv-1:',
    ]);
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
});
