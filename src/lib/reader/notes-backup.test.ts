import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  buildRestorePreferencesUpdate,
  collectLibraryReadingNotes,
  createReadingNotesServerFingerprint,
  filterReadingNotesBackupForServer,
  matchReadingNotesBackupToCatalog,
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
    expect(JSON.parse(result.updates.get('readerNoteMeta:server:1:2')!).title).toBe(
      'Current title',
    );
    expect(result.updates.has('librarySort')).toBe(false);
  });

  it('keeps serverFingerprint stable across library renames and new libraries on the same account, while supporting legacy v0.5.0 fingerprints', async () => {
    const initial = await createReadingNotesServerFingerprint('https://kavita.example.com', {
      accountKey: '7:reader',
      libraryFingerprint: '1:books:book',
    });
    const renamedLibrary = await createReadingNotesServerFingerprint('https://kavita.example.com', {
      accountKey: '7:reader',
      libraryFingerprint: '1:novels:book',
    });
    const addedSecondLibrary = await createReadingNotesServerFingerprint(
      'https://kavita.example.com',
      {
        accountKey: '7:reader',
        libraryFingerprint: '1:novels:book|2:light-novels:book',
      },
    );
    expect(renamedLibrary).toBe(initial);
    expect(addedSecondLibrary).toBe(initial);

    const legacyV050Digest = createHash('sha256')
      .update('account-libraries\u00007:reader\u00001:books:book')
      .digest('hex');
    await expect(
      matchesReadingNotesServerFingerprint(legacyV050Digest, 'https://kavita.example.com', {
        accountKey: '7:reader',
        libraryFingerprint: '1:books:book',
      }),
    ).resolves.toBe(true);
    await expect(
      matchesReadingNotesServerFingerprint(initial, 'https://kavita.example.com', {
        accountKey: '99:other-reader',
        libraryFingerprint: '1:novels:book',
      }),
    ).resolves.toBe(false);

    const urlFallback = await createReadingNotesServerFingerprint('https://kavita.example.com/', {
      accountKey: null,
      libraryFingerprint: '1:books:book',
    });
    const urlFallbackAfterLibraryChange = await createReadingNotesServerFingerprint(
      'https://kavita.example.com',
      {
        accountKey: null,
        libraryFingerprint: '1:novels:book|2:extra:book',
      },
    );
    expect(urlFallbackAfterLibraryChange).toBe(urlFallback);
  });

  it('matches catalog books across primary and rotated server_<timestamp> namespaces for single-file and multi-file EPUBs while reporting skipped books', () => {
    const exportedFromPrimary = parseReadingNotesBackup(
      backup([
        {
          bookId: 'primary:10:20',
          title: 'Single Book',
          author: 'Author A',
          series: 'Series A',
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:10:21:501',
          title: 'Omnibus Part 1',
          author: 'Author A',
          series: 'Series A',
          bookmarks: [],
          annotations: [annotation],
        },
        {
          bookId: 'primary:99:100',
          title: 'Removed Book',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ]),
    );

    const rotatedServerId = 'server_1760000000000';
    const rotatedCatalog = [
      { id: `${rotatedServerId}:10:20`, seriesId: 10, chapterId: 20, fileId: 300 },
      { id: `${rotatedServerId}:10:21:501`, seriesId: 10, chapterId: 21, fileId: 501 },
      { id: `${rotatedServerId}:10:21:502`, seriesId: 10, chapterId: 21, fileId: 502 },
    ];

    const matchedToRotated = matchReadingNotesBackupToCatalog(
      exportedFromPrimary,
      rotatedServerId,
      rotatedCatalog,
    );
    expect(matchedToRotated.matchedBookCount).toBe(2);
    expect(matchedToRotated.skippedBookCount).toBe(1);
    expect(matchedToRotated.backup.books.map((item) => item.bookId)).toEqual([
      `${rotatedServerId}:10:20`,
      `${rotatedServerId}:10:21:501`,
    ]);

    const reinstallCatalog = [
      { id: 'primary:10:20', seriesId: 10, chapterId: 20, fileId: 300 },
      { id: 'primary:10:21:501', seriesId: 10, chapterId: 21, fileId: 501 },
    ];
    const matchedBackToPrimary = matchReadingNotesBackupToCatalog(
      matchedToRotated.backup,
      'primary',
      reinstallCatalog,
    );
    expect(matchedBackToPrimary.matchedBookCount).toBe(2);
    expect(matchedBackToPrimary.skippedBookCount).toBe(0);
    expect(matchedBackToPrimary.backup.books.map((item) => item.bookId)).toEqual([
      'primary:10:20',
      'primary:10:21:501',
    ]);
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
