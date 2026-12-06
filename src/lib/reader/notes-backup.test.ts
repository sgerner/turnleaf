import { describe, expect, it, vi } from 'vitest';
import {
  MAX_ANNOTATIONS,
  MAX_BOOKMARKS,
  NOTE_META_PREFERENCE_PREFIX,
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  buildRestorePreferencesUpdate,
  collectLibraryReadingNotes,
  createReadingNotesServerFingerprint,
  filterReadingNotesBackupForServer,
  matchesReadingNotesServerFingerprint,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  READING_NOTES_BACKUP_PLACEHOLDER,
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

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('reading notes backup', () => {
  it('uses an account-anchored stable fingerprint that survives Kavita library renames and additions', async () => {
    const first = await createReadingNotesServerFingerprint(
      'https://user:pass@example.com/kavita/',
      {
        accountKey: '7:reader',
        libraryFingerprint: '1:books:book',
      },
    );
    const afterLibraryRenameAndAdd = await createReadingNotesServerFingerprint(
      'http://lan.example/kavita',
      {
        accountKey: '7:reader',
        libraryFingerprint: '1:novels:book|9:essays:book',
      },
    );
    const otherAccount = await createReadingNotesServerFingerprint('https://example.com/kavita', {
      accountKey: '8:reader',
      libraryFingerprint: '1:books:book',
    });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toBe(afterLibraryRenameAndAdd);
    expect(first).not.toBe(otherAccount);
  });

  it('accepts legacy library-scoped and same-origin fingerprints from the active account while rejecting other accounts', async () => {
    const serverUrl = 'https://kavita.example.com/app/';
    const identity = {
      accountKey: '7:reader',
      libraryFingerprint: '1:Book:novels|9:Book:essays',
      libraries: [
        { id: 1, name: 'Novels', type: 'Book' },
        { id: 9, name: 'Essays', type: 'Book' },
      ],
    };

    const currentAccountFingerprint = await createReadingNotesServerFingerprint(
      serverUrl,
      identity,
    );
    const legacyExactLibraryFingerprint = await sha256Hex(
      'account-libraries\0' + '7:reader\0' + '1:Book:novels|9:Book:essays',
    );
    const legacySubsetLibraryFingerprint = await sha256Hex(
      'account-libraries\0' + '7:reader\0' + '1:Book:novels',
    );
    const legacyUnboundUpgradeFingerprint = await sha256Hex(
      'account-libraries\0\0' + '1:Book:novels',
    );
    const legacySameOriginUrlFingerprint = await sha256Hex('url\0https://kavita.example.com/app');
    const differentAccountFingerprint = await createReadingNotesServerFingerprint(serverUrl, {
      accountKey: '8:other-reader',
      libraryFingerprint: '1:Book:novels',
    });
    const legacyDifferentAccountFingerprint = await sha256Hex(
      'account-libraries\0' + '8:other-reader\0' + '1:Book:novels',
    );

    expect(
      await matchesReadingNotesServerFingerprint(currentAccountFingerprint, serverUrl, identity),
    ).toBe(true);
    expect(
      await matchesReadingNotesServerFingerprint(
        legacyExactLibraryFingerprint,
        serverUrl,
        identity,
      ),
    ).toBe(true);
    expect(
      await matchesReadingNotesServerFingerprint(
        legacySubsetLibraryFingerprint,
        serverUrl,
        identity,
      ),
    ).toBe(true);
    expect(
      await matchesReadingNotesServerFingerprint(
        legacyUnboundUpgradeFingerprint,
        serverUrl,
        identity,
      ),
    ).toBe(true);
    expect(
      await matchesReadingNotesServerFingerprint(
        legacySameOriginUrlFingerprint,
        serverUrl,
        identity,
      ),
    ).toBe(true);
    expect(
      await matchesReadingNotesServerFingerprint(differentAccountFingerprint, serverUrl, identity),
    ).toBe(false);
    expect(
      await matchesReadingNotesServerFingerprint(
        legacyDifferentAccountFingerprint,
        serverUrl,
        identity,
      ),
    ).toBe(false);
  });

  it('exports only non-empty saved notes and includes portable chapter metadata when available', () => {
    const preferences = new Map([
      [bookmarksPreferenceKey('server:10:20'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server:10:20'), JSON.stringify([annotation])],
      [bookmarksPreferenceKey('server:10:30'), '[]'],
    ]);
    const books = collectLibraryReadingNotes(preferences, [
      {
        id: 'server:10:20',
        title: 'A Book',
        author: 'A Writer',
        series: 'A Series',
        libraryId: 3,
        seriesId: 10,
        chapterId: 20,
        chapterKey: '9781234567890',
        fileId: 200,
      },
    ]);
    expect(books).toEqual([
      {
        bookId: 'server:10:20',
        title: 'A Book',
        author: 'A Writer',
        series: 'A Series',
        libraryId: 3,
        seriesId: 10,
        chapterId: 20,
        chapterKey: '9781234567890',
        fileId: 200,
        bookmarks: [bookmark],
        annotations: [annotation],
      },
    ]);

    const parsed = parseReadingNotesBackup(
      backup(books as unknown as Array<Record<string, unknown>>),
    );
    expect(parsed.format).toBe('turnleaf-reading-notes');
    expect(parsed.version).toBe(2);
    expect(parsed.books[0]).toMatchObject({
      bookId: 'server:10:20',
      libraryId: 3,
      seriesId: 10,
      chapterId: 20,
      chapterKey: '9781234567890',
      fileId: 200,
    });
  });

  it('parses READING_NOTES_BACKUP_PLACEHOLDER as a valid version 2 backup with empty books', () => {
    const parsed = parseReadingNotesBackup(READING_NOTES_BACKUP_PLACEHOLDER);
    expect(parsed.format).toBe('turnleaf-reading-notes');
    expect(parsed.version).toBe(2);
    expect(parsed.serverFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.books).toEqual([]);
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

  it('keeps only entries in the connected server namespace for non-rotatable server ids', () => {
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

  it('adaptively remaps across primary and rotated server_<timestamp> prefixes while skipping ambiguous title collisions', () => {
    const parsed = parseReadingNotesBackup(
      backup([
        {
          bookId: 'primary:10:100',
          title: 'Exact Coordinate Book',
          author: 'Author One',
          series: 'Series One',
          libraryId: 1,
          seriesId: 10,
          chapterId: 100,
          chapterKey: 'isbn-100',
          fileId: 500,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:20:200',
          title: 'Reindexed Edition',
          author: 'Author Two',
          series: 'Series Two',
          libraryId: 1,
          seriesId: 20,
          chapterId: 200,
          chapterKey: 'isbn-200',
          fileId: 600,
          bookmarks: [],
          annotations: [annotation],
        },
        {
          bookId: 'primary:30:300',
          title: 'Same Title Different Work',
          author: 'Author Three',
          series: 'Collected Works',
          libraryId: 1,
          seriesId: 30,
          chapterId: 300,
          chapterKey: 'isbn-300',
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:40:400',
          title: 'Unsynced Pending Book',
          author: 'Author Four',
          series: 'Future Series',
          libraryId: 2,
          seriesId: 40,
          chapterId: 400,
          chapterKey: 'isbn-400',
          bookmarks: [bookmark],
          annotations: [annotation],
        },
      ]),
    );

    const rotatedServerId = 'server_1760000000000';
    const knownBooks = [
      {
        id: `${rotatedServerId}:10:100`,
        title: 'Exact Coordinate Book',
        author: 'Author One',
        series: 'Series One',
        libraryId: 1,
        seriesId: 10,
        chapterId: 100,
        chapterKey: 'isbn-100',
        fileId: 500,
      },
      {
        id: `${rotatedServerId}:21:201`,
        title: 'Reindexed Edition',
        author: 'Author Two',
        series: 'Series Two',
        libraryId: 1,
        seriesId: 21,
        chapterId: 201,
        chapterKey: 'isbn-200',
        fileId: 601,
      },
      {
        id: `${rotatedServerId}:99:999`,
        title: 'Same Title Different Work',
        author: 'Author Three',
        series: 'Collected Works',
        libraryId: 1,
        seriesId: 99,
        chapterId: 999,
        chapterKey: 'isbn-999',
        fileId: 999,
      },
    ];

    const filtered = filterReadingNotesBackupForServer(parsed, rotatedServerId, knownBooks);
    expect(filtered.books.map((entry) => entry.bookId)).toEqual([
      `${rotatedServerId}:10:100`,
      `${rotatedServerId}:21:201`,
      `${rotatedServerId}:40:400`,
    ]);
  });

  it('merges backup notes without replacing existing notes or unrelated preferences and persists portable metadata', () => {
    const incomingBookmark = { ...bookmark, label: 'Older backup label' };
    const incomingAnnotation = { ...annotation, note: '', createdAt: '2026-09-01T00:00:00.000Z' };
    const input = parseReadingNotesBackup(
      backup([
        {
          bookId: 'server:1:2',
          title: 'Stale title',
          author: 'Backup author',
          series: null,
          libraryId: 4,
          seriesId: 1,
          chapterId: 2,
          chapterKey: 'isbn-1-2',
          fileId: 22,
          bookmarks: [incomingBookmark],
          annotations: [incomingAnnotation, { ...annotation, id: 'annotation-b', cfi: 'cfi-b' }],
        },
      ]),
    );
    const existing = new Map([
      [bookmarksPreferenceKey('server:1:2'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server:1:2'), JSON.stringify([annotation])],
      ['librarySort', 'title'],
      [noteMetaPreferenceKey('server:1:2'), JSON.stringify({ title: 'Current title' })],
    ]);
    const result = buildRestorePreferencesUpdate(input, existing);
    expect(result.restoredBookCount).toBe(1);
    expect(result.updates.has(bookmarksPreferenceKey('server:1:2'))).toBe(false);
    const mergedPreferences = new Map([...existing, ...result.updates]);
    expect(JSON.parse(mergedPreferences.get(bookmarksPreferenceKey('server:1:2'))!)).toEqual([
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
    expect(JSON.parse(result.updates.get(`${NOTE_META_PREFERENCE_PREFIX}server:1:2`)!)).toEqual({
      title: 'Current title',
      author: 'Backup author',
      series: null,
      libraryId: 4,
      seriesId: 1,
      chapterId: 2,
      chapterKey: 'isbn-1-2',
      fileId: 22,
    });
    expect(result.updates.has('librarySort')).toBe(false);
  });

  it('caps merged bookmarks at 100 and annotations at 200 while retaining custom labels and user notes first', () => {
    const existingBookmarks = Array.from({ length: 75 }, (_, index) => {
      const percentage = (index + 1) / 200;
      const href = 'chapter-1.xhtml';
      return {
        id: `existing-bm-${index}`,
        cfi: `epubcfi(/6/2!/4/${index + 1})`,
        href,
        percentage,
        label:
          index < 20 ? `Custom Bookmark ${index}` : `${Math.round(percentage * 100)}% · ${href}`,
        savedAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
      };
    });
    const incomingBookmarks = Array.from({ length: 75 }, (_, index) => {
      const percentage = 0.5 + (index + 1) / 200;
      const href = 'chapter-2.xhtml';
      return {
        id: `incoming-bm-${index}`,
        cfi: `epubcfi(/6/4!/4/${index + 1})`,
        href,
        percentage,
        label:
          index < 15 ? `Imported Custom ${index}` : `${Math.round(percentage * 100)}% · ${href}`,
        savedAt: new Date(Date.UTC(2026, 9, 2, 0, index)).toISOString(),
      };
    });

    const existingAnnotations = Array.from({ length: 130 }, (_, index) => ({
      id: `existing-ann-${index}`,
      cfi: `epubcfi(/6/2!/6/${index + 1})`,
      excerpt: `Existing passage ${index}`,
      note: index < 35 ? `User thought ${index}` : '',
      createdAt: new Date(Date.UTC(2026, 9, 1, 1, index)).toISOString(),
    }));
    const incomingAnnotations = Array.from({ length: 130 }, (_, index) => ({
      id: `incoming-ann-${index}`,
      cfi: `epubcfi(/6/4!/6/${index + 1})`,
      excerpt: `Incoming passage ${index}`,
      note: index < 30 ? `Imported thought ${index}` : '',
      createdAt: new Date(Date.UTC(2026, 9, 2, 1, index)).toISOString(),
    }));

    const existingPreferences = new Map([
      [bookmarksPreferenceKey('primary:1:2'), JSON.stringify(existingBookmarks)],
      [annotationsPreferenceKey('primary:1:2'), JSON.stringify(existingAnnotations)],
    ]);
    const incomingBackup = parseReadingNotesBackup(
      backup([
        {
          bookId: 'primary:1:2',
          title: 'Merged Study Book',
          author: 'Author',
          series: null,
          bookmarks: incomingBookmarks,
          annotations: incomingAnnotations,
        },
      ]),
    );

    const merged = buildRestorePreferencesUpdate(incomingBackup, existingPreferences);
    const mergedBookmarkList = JSON.parse(
      merged.updates.get(bookmarksPreferenceKey('primary:1:2'))!,
    ) as Array<{ label: string }>;
    const mergedAnnotationList = JSON.parse(
      merged.updates.get(annotationsPreferenceKey('primary:1:2'))!,
    ) as Array<{ note: string }>;

    expect(mergedBookmarkList).toHaveLength(MAX_BOOKMARKS);
    expect(
      mergedBookmarkList.filter((entry) => entry.label.startsWith('Custom Bookmark')).length,
    ).toBe(20);
    expect(
      mergedBookmarkList.filter((entry) => entry.label.startsWith('Imported Custom')).length,
    ).toBe(15);

    expect(mergedAnnotationList).toHaveLength(MAX_ANNOTATIONS);
    expect(
      mergedAnnotationList.filter((entry) => entry.note.startsWith('User thought')).length,
    ).toBe(35);
    expect(
      mergedAnnotationList.filter((entry) => entry.note.startsWith('Imported thought')).length,
    ).toBe(30);

    // Re-export and re-parse cleanly within v2 bounds.
    const nextPreferences = new Map([...existingPreferences, ...merged.updates]);
    const exportedBooks = collectLibraryReadingNotes(nextPreferences, [
      { id: 'primary:1:2', title: 'Merged Study Book', author: 'Author', series: null },
    ]);
    const roundTripped = parseReadingNotesBackup(
      serializeReadingNotesBackup(exportedBooks, 'a'.repeat(64)),
    );
    expect(roundTripped.books[0]?.bookmarks).toHaveLength(MAX_BOOKMARKS);
    expect(roundTripped.books[0]?.annotations).toHaveLength(MAX_ANNOTATIONS);
  });

  it('parses backup payloads with one JSON.parse call and zero JSON.stringify calls', () => {
    const raw = backup([
      {
        bookId: 'server:1:2',
        title: 'Book One',
        author: 'Author One',
        series: 'Series One',
        bookmarks: [bookmark, { id: 'invalid-bookmark' }],
        annotations: [
          {
            ...annotation,
            href: '  chapter.xhtml  ',
            chapter: '  Chapter   1 ',
            percentage: 1.4,
          },
          { id: 'invalid-annotation' },
        ],
      },
      {
        bookId: 'server:1:3',
        title: 'Book Two',
        author: null,
        series: null,
        bookmarks: [],
        annotations: [annotation],
      },
    ]);

    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const parsed = parseReadingNotesBackup(raw);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(parsed.books).toHaveLength(2);
      expect(parsed.books[0]?.bookmarks).toEqual([bookmark]);
      expect(parsed.books[0]?.annotations).toEqual([
        {
          ...annotation,
          href: 'chapter.xhtml',
          chapter: 'Chapter 1',
          percentage: 1,
        },
      ]);
    } finally {
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
  });

  it('emits zero updates for unchanged preference keys while keeping restoredBookCount', () => {
    const olderBookmark = {
      ...bookmark,
      id: 'cfi-old|chapter.xhtml',
      cfi: 'cfi-old',
      savedAt: '2026-09-01T00:00:00.000Z',
    };
    const input = parseReadingNotesBackup(
      backup([
        {
          bookId: 'server:1:2',
          title: 'Book One',
          author: 'Author One',
          series: null,
          bookmarks: [bookmark],
          annotations: [annotation],
        },
        {
          bookId: 'server:1:3',
          title: 'Book Two',
          author: null,
          series: null,
          bookmarks: [olderBookmark, bookmark],
          annotations: [],
        },
      ]),
    );
    const existing: Record<string, string> = {
      [bookmarksPreferenceKey('server:1:2')]: JSON.stringify([bookmark]),
      [annotationsPreferenceKey('server:1:2')]: JSON.stringify([annotation]),
      [noteMetaPreferenceKey('server:1:2')]: JSON.stringify({
        title: 'Book One',
        author: 'Author One',
        series: null,
      }),
      [bookmarksPreferenceKey('server:1:3')]: JSON.stringify([olderBookmark, bookmark]),
      [noteMetaPreferenceKey('server:1:3')]: JSON.stringify({ title: 'Book Two' }),
    };

    const result = buildRestorePreferencesUpdate(input, existing);
    expect(result.restoredBookCount).toBe(2);
    expect([...result.updates]).toEqual([]);
  });
});
