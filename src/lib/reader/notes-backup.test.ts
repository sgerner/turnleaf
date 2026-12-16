import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createRotatedServerId } from '../kavita/connection';
import { defaultAppearance, serializeAppearance, type Appearance } from './appearance';
import { toggleBookmark } from './bookmarks';
import { defineTerm, parseDictionarySettings } from '../dictionary/dictionary-service';
import {
  annotationsPreferenceKey,
  APPEARANCE_PREFERENCE_KEY,
  bookmarksPreferenceKey,
  buildPortablePreferencesUpdates,
  buildRestorePreferencesUpdate,
  collectBackupPreferences,
  collectLibraryReadingNotes,
  createReadingNotesServerBinding,
  createReadingNotesServerFingerprint,
  filterReadingNotesBackupForServer,
  hasBackupPreferences,
  isCompatibleReadingNotesBackupServer,
  libraryReadingNotesMarkdown,
  MAX_ANNOTATIONS,
  MAX_BOOKMARKS,
  mergeAnnotations,
  mergeBookmarks,
  NOTES_BACKUP_VERSION,
  noteMetaPreferenceKey,
  parseBackupPreferences,
  parseReadingNotesBackup,
  PORTABLE_APP_PREFERENCE_KEYS,
  READING_NOTES_BACKUP_PLACEHOLDER,
  remapReadingNotesBackupForCatalog,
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
    const sameAccountEditedLibraries = await createReadingNotesServerFingerprint(
      'https://example.com/kavita',
      {
        accountKey: '7:reader',
        libraryFingerprint: '1:fiction:book|2:essays:book',
      },
    );
    const otherAccount = await createReadingNotesServerFingerprint('https://example.com/kavita', {
      accountKey: '8:reader',
      libraryFingerprint: '1:books:book',
    });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toBe(sameAccount);
    expect(first).toBe(sameAccountEditedLibraries);
    expect(first).not.toBe(otherAccount);
  });

  it('accepts v2 and v3 backups across Kavita library edits and online identity backfill while rejecting other accounts', async () => {
    const preBackfillBinding = await createReadingNotesServerBinding('https://books.example.com');
    const preBackfillBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'primary:10:20:30',
            title: 'Dune',
            author: 'Frank Herbert',
            series: 'Dune Chronicles',
            chapterKey: 'isbn:9780441172719',
            seriesId: 10,
            chapterId: 20,
            fileId: 30,
            bookmarks: [bookmark],
            annotations: [annotation],
          },
        ],
        preBackfillBinding,
        '2026-10-02T00:00:00.000Z',
      ),
    );
    expect(preBackfillBackup.version).toBe(NOTES_BACKUP_VERSION);

    // Online identity backfill adds accountKey + libraryFingerprint on the same server.
    await expect(
      isCompatibleReadingNotesBackupServer(preBackfillBackup, 'https://books.example.com/', {
        accountKey: '7:reader',
        libraryFingerprint: '1:books:book|2:scifi:book',
      }),
    ).resolves.toBe(true);

    // Account-bound v3 backup stays valid across Kavita library renames and LAN/WAN URL switches.
    const accountBinding = await createReadingNotesServerBinding('https://books.example.com', {
      accountKey: '7:reader',
      libraryFingerprint: '1:books:book',
    });
    const accountBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(preBackfillBackup.books, accountBinding),
    );
    await expect(
      isCompatibleReadingNotesBackupServer(accountBackup, 'http://192.168.1.25:5000', {
        accountKey: '7:reader',
        libraryFingerprint: '1:renamed-library:book|9:new-library:book',
      }),
    ).resolves.toBe(true);

    // Different verified Kavita account on the same server origin is rejected.
    await expect(
      isCompatibleReadingNotesBackupServer(accountBackup, 'https://books.example.com', {
        accountKey: '8:other-user',
        libraryFingerprint: '1:books:book',
      }),
    ).resolves.toBe(false);

    // Legacy v2 payload continues to parse cleanly.
    const v2Raw = JSON.stringify({
      format: 'turnleaf-reading-notes',
      version: 2,
      serverFingerprint: preBackfillBinding.serverFingerprint,
      exportedAt: '2026-10-01T00:00:00.000Z',
      books: preBackfillBackup.books,
    });
    const parsedV2 = parseReadingNotesBackup(v2Raw);
    expect(parsedV2.version).toBe(2);
    await expect(
      isCompatibleReadingNotesBackupServer(parsedV2, 'https://books.example.com', {
        accountKey: '7:reader',
        libraryFingerprint: '1:books:book',
      }),
    ).resolves.toBe(true);
  });

  it('exports only non-empty saved notes and includes available book metadata and portable work fields', () => {
    const preferences = new Map([
      [bookmarksPreferenceKey('server:1:2'), JSON.stringify([bookmark])],
      [annotationsPreferenceKey('server:1:2'), JSON.stringify([annotation])],
      [bookmarksPreferenceKey('server:1:3'), '[]'],
    ]);
    const books = collectLibraryReadingNotes(preferences, [
      {
        id: 'server:1:2',
        title: 'A Book',
        author: 'A Writer',
        series: 'A Series',
        chapterKey: 'isbn:9780140449136',
        libraryId: 3,
        seriesId: 1,
        chapterId: 2,
        fileId: 44,
      },
    ]);
    expect(books).toEqual([
      {
        bookId: 'server:1:2',
        title: 'A Book',
        author: 'A Writer',
        series: 'A Series',
        chapterKey: 'isbn:9780140449136',
        libraryId: 3,
        seriesId: 1,
        chapterId: 2,
        fileId: 44,
        bookmarks: [bookmark],
        annotations: [annotation],
      },
    ]);
  });

  it('parses READING_NOTES_BACKUP_PLACEHOLDER as a valid current-version backup with empty books', () => {
    const parsed = parseReadingNotesBackup(READING_NOTES_BACKUP_PLACEHOLDER);
    expect(parsed.format).toBe('turnleaf-reading-notes');
    expect(parsed.version).toBe(NOTES_BACKUP_VERSION);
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

  it('keeps only entries in the connected server namespace when no catalog is supplied', () => {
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

  it('remaps backup books across primary and rotated server_<timestamp> namespaces, stages unsynced books, and skips foreign books', () => {
    const rotatedId = createRotatedServerId('primary');
    const parsed = parseReadingNotesBackup(
      backup([
        {
          bookId: 'primary:10:100:500',
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:9780441478125',
          seriesId: 10,
          chapterId: 100,
          fileId: 500,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:20:200:600',
          title: 'The Dispossessed',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:9780061054884',
          seriesId: 20,
          chapterId: 200,
          fileId: 600,
          bookmarks: [],
          annotations: [annotation],
        },
        {
          bookId: 'primary:99:999:999',
          title: 'Unsynced Book',
          author: 'Unknown',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'other-server:77:777',
          title: 'other-server:77:777',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ]),
    );

    const remapped = remapReadingNotesBackupForCatalog(parsed, rotatedId, [
      {
        // Re-indexed chapter/file IDs matched via portable ISBN/work identity
        id: `${rotatedId}:88:880:990`,
        libraryId: 4,
        seriesId: 88,
        chapterId: 880,
        fileId: 990,
        title: 'The Left Hand of Darkness',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        chapterKey: 'isbn:978-0-441-47812-5',
      },
      {
        // Matched via seriesId/chapterId/fileId across rotated server namespace
        id: `${rotatedId}:20:200:600`,
        libraryId: 4,
        seriesId: 20,
        chapterId: 200,
        fileId: 600,
        title: 'The Dispossessed',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        chapterKey: null,
      },
    ]);

    expect(remapped.matchedBookCount).toBe(2);
    expect(remapped.stagedBookCount).toBe(1);
    expect(remapped.skippedBookCount).toBe(1);
    expect(remapped.backup.books.map((item) => item.bookId)).toEqual([
      `${rotatedId}:88:880:990`,
      `${rotatedId}:20:200:600`,
      `${rotatedId}:99:999:999`,
    ]);
  });

  it('stages unmatched books before any book enters the catalog and avoids ambiguous duplicate-title collapse across chapters', () => {
    const rotatedId = createRotatedServerId('primary');
    const preCatalogBackup = parseReadingNotesBackup(
      backup([
        {
          bookId: 'primary:10:100:500',
          title: 'Collected Essays',
          author: 'Ursula K. Le Guin',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:10:101:501',
          title: 'Collected Essays',
          author: 'Ursula K. Le Guin',
          series: null,
          bookmarks: [],
          annotations: [annotation],
        },
      ]),
    );

    // 1. Completely empty catalog (`[]`) stages both books with inferred coordinates preserved.
    const stagedBeforeSync = remapReadingNotesBackupForCatalog(preCatalogBackup, rotatedId, []);
    expect(stagedBeforeSync.matchedBookCount).toBe(0);
    expect(stagedBeforeSync.stagedBookCount).toBe(2);
    expect(stagedBeforeSync.skippedBookCount).toBe(0);
    expect(stagedBeforeSync.backup.books).toEqual([
      expect.objectContaining({
        bookId: `${rotatedId}:10:100:500`,
        seriesId: 10,
        chapterId: 100,
        fileId: 500,
      }),
      expect.objectContaining({
        bookId: `${rotatedId}:10:101:501`,
        seriesId: 10,
        chapterId: 101,
        fileId: 501,
      }),
    ]);

    // 2. Partial catalog with a single chapter of the same title/author does NOT collapse both
    // duplicate-title backup chapters onto that single chapter when ISBNs are absent.
    const partialCatalogRemap = remapReadingNotesBackupForCatalog(preCatalogBackup, rotatedId, [
      {
        id: `${rotatedId}:55:550:650`,
        libraryId: 1,
        seriesId: 55,
        chapterId: 550,
        fileId: 650,
        title: 'Collected Essays',
        author: 'Ursula K. Le Guin',
        series: null,
        chapterKey: null,
      },
    ]);
    expect(partialCatalogRemap.matchedBookCount).toBe(0);
    expect(partialCatalogRemap.stagedBookCount).toBe(2);
    expect(partialCatalogRemap.backup.books.map((item) => item.bookId)).toEqual([
      `${rotatedId}:10:100:500`,
      `${rotatedId}:10:101:501`,
    ]);
  });

  it('caps merged bookmarks at 100 and annotations at 200 while keeping custom labels and user notes', () => {
    const defaultBookmarks = Array.from(
      { length: MAX_BOOKMARKS + 10 },
      (_, index) =>
        toggleBookmark(
          [],
          {
            cfi: `cfi-bm-${index}`,
            href: 'chapter.xhtml',
            percentage: 0.1,
          },
          new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
        )[0]!,
    );
    const customOlderBookmark = {
      id: 'bm-custom',
      cfi: 'cfi-bm-custom',
      href: 'chapter.xhtml',
      percentage: 0.05,
      label: 'Key turning point',
      savedAt: '2026-01-01T00:00:00.000Z',
    };
    const mergedBm = mergeBookmarks([customOlderBookmark], defaultBookmarks);
    expect(mergedBm).toHaveLength(MAX_BOOKMARKS);
    expect(mergedBm.some((item) => item.cfi === 'cfi-bm-custom')).toBe(true);

    const highlightOnly = Array.from({ length: MAX_ANNOTATIONS + 10 }, (_, index) => ({
      id: `ann-${index}`,
      cfi: `cfi-ann-${index}`,
      excerpt: `Passage ${index}`,
      note: '',
      createdAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    }));
    const olderWithUserNote = {
      id: 'ann-with-note',
      cfi: 'cfi-ann-with-note',
      excerpt: 'Crucial passage',
      note: 'Detailed reflection',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const mergedAnn = mergeAnnotations([olderWithUserNote], highlightOnly);
    expect(mergedAnn).toHaveLength(MAX_ANNOTATIONS);
    expect(mergedAnn.some((item) => item.cfi === 'cfi-ann-with-note')).toBe(true);
  });

  it('merges backup notes without replacing newer existing notes or unrelated preferences, and keeps newest updatedAt edits', () => {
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
    expect(JSON.parse(result.updates.get(noteMetaPreferenceKey('server:1:2'))!).title).toBe(
      'Current title',
    );
    expect(result.updates.has('librarySort')).toBe(false);

    // Recency merge: newer updatedAt wins for both bookmark renames and annotation note edits.
    const renamedBookmark = {
      ...bookmark,
      label: 'Renamed bookmark',
      updatedAt: '2026-10-05T10:00:00.000Z',
    };
    expect(mergeBookmarks([bookmark], [renamedBookmark])[0]).toMatchObject({
      label: 'Renamed bookmark',
      savedAt: bookmark.savedAt,
      updatedAt: '2026-10-05T10:00:00.000Z',
    });
    expect(mergeBookmarks([renamedBookmark], [bookmark])[0]).toMatchObject({
      label: 'Renamed bookmark',
      updatedAt: '2026-10-05T10:00:00.000Z',
    });

    const editedAnnotation = {
      ...annotation,
      note: 'Updated reflection',
      updatedAt: '2026-10-06T08:30:00.000Z',
    };
    expect(mergeAnnotations([annotation], [editedAnnotation])[0]).toMatchObject({
      note: 'Updated reflection',
      createdAt: annotation.createdAt,
      updatedAt: '2026-10-06T08:30:00.000Z',
    });
    expect(mergeAnnotations([editedAnnotation], [annotation])[0]).toMatchObject({
      note: 'Updated reflection',
      updatedAt: '2026-10-06T08:30:00.000Z',
    });
  });

  it('formats chapter-grouped library reading notes as human-readable Markdown', () => {
    const markdown = libraryReadingNotesMarkdown(
      [
        {
          bookId: 'primary:1:2',
          title: 'Piranesi',
          author: 'Susanna Clarke',
          series: null,
          bookmarks: [bookmark],
          annotations: [
            {
              ...annotation,
              chapter: 'Part One: The House',
              percentage: 0.14,
            },
          ],
        },
      ],
      {
        locale: 'en-US',
        heading: 'Turnleaf reading notes',
        bookmarksHeading: 'Bookmarks',
        defaultChapter: 'Saved highlights',
      },
    );
    expect(markdown).toContain('# Turnleaf reading notes');
    expect(markdown).toContain('## Piranesi');
    expect(markdown).toContain('*Susanna Clarke*');
    expect(markdown).toContain('### Bookmarks');
    expect(markdown).toContain('**Current bookmark**');
    expect(markdown).toContain('### Part One: The House');
    expect(markdown).toContain('> Saved passage');
    expect(markdown).toContain('My note');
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
      isCompatibleReadingNotesBackupServer(
        { serverFingerprint: legacyV050Digest },
        'https://kavita.example.com',
        {
          accountKey: '7:reader',
          libraryFingerprint: '1:books:book',
        },
      ),
    ).resolves.toBe(true);

    const currentAccountBinding = await createReadingNotesServerBinding(
      'https://kavita.example.com',
      {
        accountKey: '7:reader',
        libraryFingerprint: '1:books:book',
      },
    );
    await expect(
      isCompatibleReadingNotesBackupServer(currentAccountBinding, 'https://kavita.example.com', {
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

  it('remaps matching books across primary and rotated server_<timestamp> namespaces without staging unmatched foreign entries when stageUnmatchedBooks is false', () => {
    const exportedFromForeign = parseReadingNotesBackup(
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
          bookId: 'primary:10:21:502',
          title: 'primary:10:21:502',
          author: null,
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:99:100',
          title: 'Removed Foreign Book',
          author: 'Author B',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ]),
    );

    const rotatedServerId = createRotatedServerId('primary');
    const rotatedCatalog = [
      {
        id: `${rotatedServerId}:10:20`,
        seriesId: 10,
        chapterId: 20,
        fileId: 300,
        title: 'Single Book',
        author: 'Author A',
        series: 'Series A',
      },
      {
        id: `${rotatedServerId}:10:21:501`,
        seriesId: 10,
        chapterId: 21,
        fileId: 501,
        title: 'Omnibus Part 1',
        author: 'Author A',
        series: 'Series A',
      },
      {
        id: `${rotatedServerId}:10:21:502`,
        seriesId: 10,
        chapterId: 21,
        fileId: 502,
        title: 'Unrelated Omnibus Part 2',
        author: 'Different Author',
        series: 'Different Series',
      },
    ];

    const matchedToRotated = remapReadingNotesBackupForCatalog(
      exportedFromForeign,
      rotatedServerId,
      rotatedCatalog,
      { stageUnmatchedBooks: false },
    );
    expect(matchedToRotated.matchedBookCount).toBe(2);
    expect(matchedToRotated.stagedBookCount).toBe(0);
    expect(matchedToRotated.skippedBookCount).toBe(2);
    expect(matchedToRotated.backup.books.map((item) => item.bookId)).toEqual([
      `${rotatedServerId}:10:20`,
      `${rotatedServerId}:10:21:501`,
    ]);

    const reinstallCatalog = [
      {
        id: 'primary:77:88',
        seriesId: 77,
        chapterId: 88,
        fileId: 900,
        title: 'Single Book',
        author: 'Author A',
        series: 'Series A',
      },
      {
        id: 'primary:10:21:501',
        seriesId: 10,
        chapterId: 21,
        fileId: 501,
        title: 'Omnibus Part 1',
        author: 'Author A',
        series: 'Series A',
      },
    ];
    const matchedBackToPrimary = remapReadingNotesBackupForCatalog(
      matchedToRotated.backup,
      'primary',
      reinstallCatalog,
      { stageUnmatchedBooks: false },
    );
    expect(matchedBackToPrimary.matchedBookCount).toBe(2);
    expect(matchedBackToPrimary.stagedBookCount).toBe(0);
    expect(matchedBackToPrimary.skippedBookCount).toBe(0);
    expect(matchedBackToPrimary.backup.books.map((item) => item.bookId)).toEqual([
      'primary:77:88',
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

  it('normalizes catalog and backup identities linearly while preserving chapterKey conflict, ISBN precedence, dual-bucket deduplication, and duplicateBackupTitle rules', () => {
    const serverId = 'primary';
    const catalog = [
      {
        id: `${serverId}:1:10:100`,
        libraryId: 1,
        seriesId: 1,
        chapterId: 10,
        fileId: 100,
        title: 'Conflicting Key Book',
        author: 'Author A',
        series: null,
        chapterKey: 'isbn:9780000000001',
      },
      {
        id: `${serverId}:2:20:200`,
        libraryId: 1,
        seriesId: 2,
        chapterId: 20,
        fileId: 200,
        title: 'Localized Edition Title',
        author: 'Different Translator',
        series: null,
        chapterKey: 'isbn:978-0-111-11111-2',
      },
      {
        id: `${serverId}:3:30:300`,
        libraryId: 1,
        seriesId: 3,
        chapterId: 30,
        fileId: 300,
        title: 'Dual Bucket Book',
        author: 'Author C',
        series: 'Series C',
        chapterKey: 'isbn:9780222222223',
      },
      {
        id: `${serverId}:4:40:400`,
        libraryId: 1,
        seriesId: 4,
        chapterId: 40,
        fileId: 400,
        title: '',
        author: 'Author D',
        series: 'Untitled Omnibus',
        chapterKey: null,
      },
      {
        id: `${serverId}:5:50:500`,
        libraryId: 1,
        seriesId: 5,
        chapterId: 50,
        fileId: 500,
        title: 'Duplicate Title Story',
        author: 'Author E',
        series: null,
        chapterKey: null,
      },
    ];

    const parsed = parseReadingNotesBackup(
      backup([
        // 1. Conflicting chapterKey must disqualify match even with identical bookId/title/author
        {
          bookId: `${serverId}:1:10:100`,
          title: 'Conflicting Key Book',
          author: 'Author A',
          series: null,
          chapterKey: 'isbn:9789999999999',
          bookmarks: [bookmark],
          annotations: [],
        },
        // 2. ISBN precedence matches even when title and author differ
        {
          bookId: 'other:99:990:9900',
          title: 'Original Edition Title',
          author: 'Original Author',
          series: null,
          chapterKey: 'isbn:9780111111112',
          bookmarks: [bookmark],
          annotations: [],
        },
        // 3. Entry with both matching ISBN and matching title deduplicates candidate to a single match
        {
          bookId: 'other:88:880:8800',
          title: 'Dual Bucket Book',
          author: 'Author C',
          series: 'Series C',
          chapterKey: 'isbn:9780222222223',
          bookmarks: [bookmark],
          annotations: [],
        },
        // 4. Entry with ISBN, empty real title (title === bookId), and matching series matches empty-title catalog book
        {
          bookId: 'other:77:770:7700',
          title: 'other:77:770:7700',
          author: 'Author D',
          series: 'Untitled Omnibus',
          chapterKey: 'isbn:9780333333334',
          bookmarks: [bookmark],
          annotations: [],
        },
        // 5 & 6. Duplicate unmatched titles without ISBN must not collapse onto a single catalog book
        {
          bookId: 'primary:901:9010:90100',
          title: 'Duplicate Title Story',
          author: 'Author E',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
        {
          bookId: 'primary:902:9020:90200',
          title: 'Duplicate Title Story',
          author: 'Author E',
          series: null,
          bookmarks: [],
          annotations: [annotation],
        },
      ]),
    );

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      const remapped = remapReadingNotesBackupForCatalog(parsed, serverId, catalog);
      expect(remapped.matchedBookCount).toBe(3);
      expect(remapped.stagedBookCount).toBe(3);
      expect(remapped.skippedBookCount).toBe(0);
      expect(remapped.backup.books.map((item) => item.bookId)).toEqual([
        `${serverId}:1:10:100:staged`,
        `${serverId}:2:20:200`,
        `${serverId}:3:30:300`,
        `${serverId}:4:40:400`,
        `${serverId}:901:9010:90100`,
        `${serverId}:902:9020:90200`,
      ]);
      // Linear bound: at most 3 non-empty text fields (title, author, series) per catalog + backup book
      expect(normalizeSpy.mock.calls.length).toBeLessThanOrEqual(
        3 * (catalog.length + parsed.books.length),
      );
    } finally {
      normalizeSpy.mockRestore();
    }
  });

  it('uses NOTES_BACKUP_VERSION = 5 while parsing v2, v3, v4, and v5 backups including readingState-only entries', () => {
    expect(NOTES_BACKUP_VERSION).toBe(5);

    const v3Json = JSON.stringify({
      format: 'turnleaf-reading-notes',
      version: 3,
      serverFingerprint: 'a'.repeat(64),
      exportedAt: '2026-10-01T00:00:00.000Z',
      books: [
        {
          bookId: 'primary:1:2',
          title: 'Legacy v3 Book',
          author: 'Author A',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ],
    });
    const parsedV3 = parseReadingNotesBackup(v3Json);
    expect(parsedV3.version).toBe(3);
    expect(parsedV3.preferences).toBeUndefined();

    const v4Json = JSON.stringify({
      format: 'turnleaf-reading-notes',
      version: 4,
      serverFingerprint: 'a'.repeat(64),
      exportedAt: '2026-10-01T00:00:00.000Z',
      books: [
        {
          bookId: 'primary:1:2',
          title: 'Legacy v4 Book',
          author: 'Author A',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ],
    });
    const parsedV4 = parseReadingNotesBackup(v4Json);
    expect(parsedV4.version).toBe(4);
    expect(parsedV4.preferences).toBeUndefined();

    const collected = collectLibraryReadingNotes(
      {},
      [
        {
          id: 'primary:7:70:701',
          title: 'Omnibus Box - Part 1.epub',
          author: null,
          series: 'Omnibus Collection',
          fileName: 'Omnibus Box - Part 1.epub',
          chapterKey: 'number:7',
          libraryId: 1,
          seriesId: 7,
          chapterId: 70,
          fileId: 701,
        },
      ],
      'primary',
      new Map([
        [
          'primary:7:70:701',
          {
            cfi: 'epubcfi(/6/14!/4/2/1:0)',
            xpath: '/body/p[7]',
            percentage: 0.68,
            chapterLabel: 'Chapter 7',
            localUpdatedAt: '2026-11-10T12:00:00.000Z',
          },
        ],
      ]),
    );
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      bookId: 'primary:7:70:701',
      fileName: 'Omnibus Box - Part 1.epub',
      readingState: {
        cfi: 'epubcfi(/6/14!/4/2/1:0)',
        xpath: '/body/p[7]',
        percentage: 0.68,
        chapterLabel: 'Chapter 7',
        localUpdatedAt: '2026-11-10T12:00:00.000Z',
      },
      bookmarks: [],
      annotations: [],
    });

    const serialized = serializeReadingNotesBackup(collected, 'a'.repeat(64));
    const parsed = parseReadingNotesBackup(serialized);
    expect(parsed.version).toBe(5);
    expect(parsed.books).toHaveLength(1);
    expect(parsed.books[0]?.readingState?.percentage).toBe(0.68);
    expect(parsed.books[0]?.fileName).toBe('Omnibus Box - Part 1.epub');
  });

  it('matches Volume 1 across distinct series, same-titled standalone books by different authors, and multi-file entries by fileName', () => {
    const crossServerBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'old:10:101',
            title: 'Volume 1',
            author: 'Isuna Hasekura',
            series: 'Spice and Wolf',
            chapterKey: 'number:1',
            bookmarks: [bookmark],
            annotations: [],
          },
          {
            bookId: 'old:20:201',
            title: 'Volume 1',
            author: 'Miya Kazuki',
            series: 'Ascendance of a Bookworm',
            chapterKey: 'number:1',
            bookmarks: [bookmark],
            annotations: [],
          },
          {
            bookId: 'old:30:301',
            title: 'The Shadow',
            author: 'Author Alpha',
            series: null,
            bookmarks: [bookmark],
            annotations: [],
          },
          {
            bookId: 'old:40:401',
            title: 'The Shadow',
            author: 'Author Beta',
            series: null,
            bookmarks: [bookmark],
            annotations: [],
          },
          {
            bookId: 'old:50:501:1',
            title: 'Omnibus',
            author: 'Omnibus Author',
            series: 'Omnibus Collection',
            chapterKey: 'number:1',
            fileName: 'Omnibus - Part 1.epub',
            readingState: {
              cfi: 'epubcfi(/6/14!/4/2/1:0)',
              xpath: null,
              percentage: 0.68,
              chapterLabel: 'Chapter 7',
              localUpdatedAt: '2026-11-10T12:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
          {
            bookId: 'old:50:501:2',
            title: 'Omnibus',
            author: 'Omnibus Author',
            series: 'Omnibus Collection',
            chapterKey: 'number:1',
            fileName: 'Omnibus - Part 2.epub',
            readingState: {
              cfi: 'epubcfi(/6/4!/4/2/1:0)',
              xpath: null,
              percentage: 0.25,
              chapterLabel: 'Chapter 2',
              localUpdatedAt: '2026-11-11T12:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
        ],
        'b'.repeat(64),
      ),
    );

    const targetCatalog = [
      {
        id: 'primary:910:9101',
        libraryId: 1,
        seriesId: 910,
        chapterId: 9101,
        title: 'Volume 1',
        author: 'Isuna Hasekura',
        series: 'Spice and Wolf',
        chapterKey: 'number:1',
      },
      {
        id: 'primary:920:9201',
        libraryId: 1,
        seriesId: 920,
        chapterId: 9201,
        title: 'Volume 1',
        author: 'Miya Kazuki',
        series: 'Ascendance of a Bookworm',
        chapterKey: 'number:1',
      },
      {
        id: 'primary:930:9301',
        libraryId: 1,
        seriesId: 930,
        chapterId: 9301,
        title: 'The Shadow',
        author: 'Author Alpha',
        series: null,
        chapterKey: null,
      },
      {
        id: 'primary:940:9401',
        libraryId: 1,
        seriesId: 940,
        chapterId: 9401,
        title: 'The Shadow',
        author: 'Author Beta',
        series: null,
        chapterKey: null,
      },
      {
        id: 'primary:950:9501:91',
        libraryId: 1,
        seriesId: 950,
        chapterId: 9501,
        fileId: 91,
        fileName: 'Omnibus - Part 1.epub',
        title: 'Omnibus',
        author: 'Omnibus Author',
        series: 'Omnibus Collection',
        chapterKey: 'number:1',
      },
      {
        id: 'primary:950:9501:92',
        libraryId: 1,
        seriesId: 950,
        chapterId: 9501,
        fileId: 92,
        fileName: 'Omnibus - Part 2.epub',
        title: 'Omnibus',
        author: 'Omnibus Author',
        series: 'Omnibus Collection',
        chapterKey: 'number:1',
      },
    ];

    const remapped = remapReadingNotesBackupForCatalog(
      crossServerBackup,
      'primary',
      targetCatalog,
      {
        stageUnmatchedBooks: false,
      },
    );
    expect(remapped.matchedBookCount).toBe(6);
    expect(remapped.stagedBookCount).toBe(0);
    expect(remapped.skippedBookCount).toBe(0);
    expect(remapped.backup.books.map((book) => book.bookId).sort()).toEqual([
      'primary:910:9101',
      'primary:920:9201',
      'primary:930:9301',
      'primary:940:9401',
      'primary:950:9501:91',
      'primary:950:9501:92',
    ]);
    expect(
      remapped.backup.books.find((book) => book.bookId === 'primary:950:9501:91')?.readingState
        ?.percentage,
    ).toBe(0.68);
    expect(
      remapped.backup.books.find((book) => book.bookId === 'primary:950:9501:92')?.readingState
        ?.percentage,
    ).toBe(0.25);
  });

  it('preserves bookmark chapter and excerpt across JSON backup restore and renders chapter + snippet in Markdown without raw filenames', () => {
    const legacyBookmark = {
      id: 'epubcfi(/6/4!/4/2)|OEBPS/Text/ch02.xhtml',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'OEBPS/Text/ch02.xhtml',
      percentage: 0.36,
      label: '36% · ch02.xhtml',
      savedAt: '2026-09-01T10:00:00.000Z',
    };
    const enrichedBookmark = {
      ...legacyBookmark,
      chapter: 'Chapter 2: The Archive',
      excerpt: 'Dust motes hung above the ledger table.',
      label: 'Favorite ledger scene',
      savedAt: '2026-09-02T10:00:00.000Z',
    };
    const nonCustomEnriched = {
      id: 'epubcfi(/6/6!/4/2)|OEBPS/Text/ch03.xhtml',
      cfi: 'epubcfi(/6/6!/4/2)',
      href: 'OEBPS/Text/ch03.xhtml',
      percentage: 0.64,
      label: '64% · ch03.xhtml',
      chapter: 'Chapter 3: Lantern Watch',
      excerpt: 'The bell tolled across the canal.',
      savedAt: '2026-09-03T10:00:00.000Z',
    };

    const parsed = parseReadingNotesBackup(
      backup([
        {
          bookId: 'server:1:2',
          title: 'The Archive',
          author: 'A. Writer',
          series: null,
          bookmarks: [enrichedBookmark, nonCustomEnriched],
          annotations: [],
        },
      ]),
    );
    expect(parsed.books[0]?.bookmarks).toEqual([enrichedBookmark, nonCustomEnriched]);

    const restore = buildRestorePreferencesUpdate(parsed, {
      [bookmarksPreferenceKey('server:1:2')]: JSON.stringify([legacyBookmark]),
    });
    const restoredBookmarks = JSON.parse(
      restore.updates.get(bookmarksPreferenceKey('server:1:2')) ?? '[]',
    ) as Array<Record<string, unknown>>;
    expect(restoredBookmarks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: legacyBookmark.id,
          label: 'Favorite ledger scene',
          chapter: 'Chapter 2: The Archive',
          excerpt: 'Dust motes hung above the ledger table.',
        }),
        expect.objectContaining({
          id: nonCustomEnriched.id,
          chapter: 'Chapter 3: Lantern Watch',
          excerpt: 'The bell tolled across the canal.',
        }),
      ]),
    );

    const markdown = libraryReadingNotesMarkdown(parsed.books);
    expect(markdown).not.toContain('ch03.xhtml');
    expect(markdown).toContain('- **Favorite ledger scene** *(Chapter 2: The Archive · 36% ·');
    expect(markdown).toContain('  > Dust motes hung above the ledger table.');
    expect(markdown).toContain('- **64% · Chapter 3: Lantern Watch** *(');
    expect(markdown).toContain('  > The bell tolled across the canal.');
  });

  it('exports staged_reading_notes entries alongside live preferences and round-trips colliding sourceBookIds cleanly', () => {
    const stagedNotes = [
      {
        stagedId: 'staged-uuid-1',
        serverId: 'primary',
        sourceBookId: 'primary:10:20:500',
        title: 'Dune',
        author: 'Frank Herbert',
        series: 'Dune Chronicles',
        chapterKey: 'isbn:9780441172719',
        fileName: null,
        libraryId: 1,
        seriesId: 10,
        chapterId: 20,
        fileId: 500,
        bookmarksJson: JSON.stringify([
          {
            id: 'bm-dune',
            cfi: 'epubcfi(/6/2!/4/2)',
            href: 'dune.xhtml',
            percentage: 0.12,
            label: 'Dune bookmark',
            savedAt: '2026-10-01T00:00:00.000Z',
          },
        ]),
        annotationsJson: '[]',
      },
      {
        stagedId: 'staged-uuid-2',
        serverId: 'primary',
        sourceBookId: 'primary:10:20:500',
        title: 'Foundation',
        author: 'Isaac Asimov',
        series: 'Foundation',
        chapterKey: null,
        fileName: null,
        libraryId: 1,
        seriesId: 10,
        chapterId: 20,
        fileId: 500,
        bookmarksJson: '[]',
        annotationsJson: JSON.stringify([
          {
            id: 'ann-found',
            cfi: 'epubcfi(/6/4!/4/2)',
            excerpt: 'Violence is the last refuge of the incompetent.',
            note: 'Salvor Hardin',
            createdAt: '2026-10-02T00:00:00.000Z',
          },
        ]),
      },
      {
        stagedId: 'staged-uuid-other',
        serverId: 'secondary',
        sourceBookId: 'secondary:1:2',
        title: 'Other Server Book',
        author: null,
        series: null,
        bookmarksJson: JSON.stringify([
          {
            id: 'bm-other',
            cfi: 'epubcfi(/6/2!/4/2)',
            href: 'other.xhtml',
            percentage: 0.5,
            label: 'Other server',
            savedAt: '2026-10-01T00:00:00.000Z',
          },
        ]),
        annotationsJson: '[]',
      },
    ];

    const exported = collectLibraryReadingNotes({}, [], 'primary', undefined, stagedNotes);
    expect(exported).toHaveLength(2);
    expect(exported.map((book) => book.title)).toEqual(['Dune', 'Foundation']);
    expect(new Set(exported.map((book) => book.bookId)).size).toBe(2);

    const roundTripped = parseReadingNotesBackup(
      serializeReadingNotesBackup(exported, 'a'.repeat(64)),
    );
    expect(roundTripped.books).toHaveLength(2);
    expect(roundTripped.books.find((book) => book.title === 'Dune')?.bookmarks).toEqual([
      expect.objectContaining({ id: 'bm-dune', label: 'Dune bookmark' }),
    ]);
    expect(roundTripped.books.find((book) => book.title === 'Foundation')?.annotations).toEqual([
      expect.objectContaining({ id: 'ann-found', note: 'Salvor Hardin' }),
    ]);
  });

  it('preserves ambiguous-match handling for duplicate composite work keys and ambiguous multi-file candidates under linear normalization', () => {
    const targetCatalog = [
      {
        id: 'primary:700:7001:1',
        libraryId: 1,
        seriesId: 700,
        chapterId: 7001,
        fileId: 1,
        fileName: 'Shared - Part A.epub',
        title: 'Shared Anthology',
        author: 'Anthology Author',
        series: 'Anthology Series',
        chapterKey: 'number:1',
      },
      {
        id: 'primary:700:7001:2',
        libraryId: 1,
        seriesId: 700,
        chapterId: 7001,
        fileId: 2,
        fileName: 'Shared - Part B.epub',
        title: 'Shared Anthology',
        author: 'Anthology Author',
        series: 'Anthology Series',
        chapterKey: 'number:1',
      },
      {
        id: 'primary:701:7002',
        libraryId: 1,
        seriesId: 701,
        chapterId: 7002,
        title: 'Duplicate Composite',
        author: 'Same Author',
        series: 'Same Series',
        chapterKey: 'number:1',
        fileName: 'same-file.epub',
      },
    ];

    const parsed = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          // Ambiguous multi-file entry without fileName or matching chapterId -> must not guess Part A or Part B
          {
            bookId: 'old:800:8001:99',
            title: 'Shared Anthology',
            author: 'Anthology Author',
            series: 'Anthology Series',
            chapterKey: 'number:1',
            bookmarks: [bookmark],
            annotations: [],
          },
          // Two entries with identical composite key (title, series, author, chapterKey, fileName) and no ISBN -> ambiguous, must stay skipped
          {
            bookId: 'old:801:8002',
            title: 'Duplicate Composite',
            author: 'Same Author',
            series: 'Same Series',
            chapterKey: 'number:1',
            fileName: 'same-file.epub',
            bookmarks: [bookmark],
            annotations: [],
          },
          {
            bookId: 'old:802:8003',
            title: 'Duplicate Composite',
            author: 'Same Author',
            series: 'Same Series',
            chapterKey: 'number:1',
            fileName: 'same-file.epub',
            bookmarks: [],
            annotations: [annotation],
          },
        ],
        'd'.repeat(64),
      ),
    );

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      const remapped = remapReadingNotesBackupForCatalog(parsed, 'primary', targetCatalog, {
        stageUnmatchedBooks: false,
      });
      expect(remapped.matchedBookCount).toBe(0);
      expect(remapped.stagedBookCount).toBe(0);
      expect(remapped.skippedBookCount).toBe(3);
      // At most 4 text fields (title, author, series, fileName) per catalog + backup book
      expect(normalizeSpy.mock.calls.length).toBeLessThanOrEqual(
        4 * (targetCatalog.length + parsed.books.length),
      );
    } finally {
      normalizeSpy.mockRestore();
    }
  });

  it('serializes and parses v5 reader & allowlisted app preferences while excluding sensitive keys', async () => {
    const customAppearance: Appearance = {
      mode: 'dark',
      flow: 'scrolled',
      columns: 'two',
      fontFamily: 'dyslexic',
      fontSize: 22,
      lineHeight: 1.8,
      paragraphSpacing: 1.1,
      letterSpacing: 0.08,
      wordSpacing: 0.12,
      textIndent: 1.25,
      margin: 36,
      bottomMargin: 24,
      alignment: 'justify',
      publisherStyles: false,
      hyphenation: true,
      progressBar: false,
      readingShortcuts: false,
      keepAwake: true,
      volumeButtons: true,
      invertHardwareButtons: true,
      tapZones: 'disabled',
      dimming: 0.35,
      pageAnimation: false,
      showClock: false,
      footerLeft: 'clock',
      footerStyle: 'subtle',
      footerVisibility: 'always',
      orientation: 'landscape',
      progressDisplay: 'bookTime',
      searchCloseBehavior: 'stay',
    };

    const rawPrefs = new Map<string, string>([
      [APPEARANCE_PREFERENCE_KEY, serializeAppearance(customAppearance)],
      ['uiTheme', 'catppuccin'],
      ['uiMode', 'system'],
      ['locale', 'ja'],
      ['syncFurthest', 'false'],
      ['libraryShelf', 'reading-list:42'],
      ['librarySort', 'sequence'],
      ['libraryAuthor', 'Ursula K. Le Guin'],
      ['librarySeries', 'Earthsea'],
      ['libraryView', 'list'],
      ['libraryDownloadedOnly', 'true'],
      ['libraryReadingStatus', 'in-progress'],
      ['libraryHideCompleted', 'false'],
      ['readingSpeed', '{"v":1,"samples":[250,"fast",270,99999]}'],
      [
        'dictionarySettings',
        '{"onlineLookup":true,"manifestUrl":" https://dict.example/manifest.json "}',
      ],
      ['reopenLastBook', 'false'],
      ['libraryRatingBadges', 'false'],
      // The transient open-book record is never portable.
      ['lastOpenBook', '{"v":1,"serverId":"primary","bookId":"primary:1:2"}'],
      // Sensitive / non-portable keys that must never appear in backup output
      ['staleCredentialRefs', '["cred_old"]'],
      ['pendingCleanupJournal', '{"credentialRefs":["cred_1"],"rotatedNamespaces":["old"]}'],
      ['pendingServerIdentityGate', '{"serverId":"primary"}'],
      ['serverIdentityBinding', '{"serverId":"primary","accountKey":"1:alice"}'],
      ['dismissedReleaseVersion', '0.9.9'],
    ]);

    const collected = collectBackupPreferences(rawPrefs);
    expect(hasBackupPreferences(collected)).toBe(true);
    expect(collected.reader).toEqual(customAppearance);
    expect(Object.keys(collected.reader!).sort()).toEqual(Object.keys(defaultAppearance).sort());
    expect(Object.keys(collected.app!).sort()).toEqual([...PORTABLE_APP_PREFERENCE_KEYS].sort());
    expect(collected.app).toEqual({
      uiTheme: 'catppuccin',
      uiMode: 'system',
      locale: 'ja',
      syncFurthest: 'false',
      libraryShelf: 'reading-list:42',
      librarySort: 'sequence',
      libraryAuthor: 'Ursula K. Le Guin',
      librarySeries: 'Earthsea',
      libraryView: 'list',
      libraryDownloadedOnly: 'true',
      libraryReadingStatus: 'in-progress',
      libraryHideCompleted: 'false',
      readingSpeed: '{"v":1,"samples":[250,270]}',
      dictionarySettings:
        '{"onlineLookup":false,"manifestUrl":"https://dict.example/manifest.json"}',
      reopenLastBook: 'false',
      libraryRatingBadges: 'false',
    });

    const json = serializeReadingNotesBackup(
      [],
      'c'.repeat(64),
      '2026-12-10T00:00:00.000Z',
      collected,
    );
    expect(json).not.toContain('staleCredentialRefs');
    expect(json).not.toContain('pendingCleanupJournal');
    expect(json).not.toContain('pendingServerIdentityGate');
    expect(json).not.toContain('serverIdentityBinding');
    expect(json).not.toContain('dismissedReleaseVersion');
    expect(json).not.toContain('lastOpenBook');

    const parsed = parseReadingNotesBackup(json);
    expect(parsed.version).toBe(5);
    expect(parsed.books).toEqual([]);
    expect(parsed.preferences).toEqual(collected);

    const updates = buildPortablePreferencesUpdates(parsed.preferences);
    expect(JSON.parse(updates.get(APPEARANCE_PREFERENCE_KEY) ?? 'null')).toEqual(customAppearance);
    expect(updates.get('uiTheme')).toBe('catppuccin');
    expect(updates.get('uiMode')).toBe('system');
    expect(updates.get('uiLocale')).toBe('ja');
    expect(updates.get('libraryShelf')).toBe('reading-list:42');
    expect(updates.get('librarySort')).toBe('sequence');
    expect(updates.get('readingSpeed')).toBe('{"v":1,"samples":[250,270]}');
    expect(updates.get('dictionarySettings')).toBe(
      '{"onlineLookup":false,"manifestUrl":"https://dict.example/manifest.json"}',
    );
    expect(updates.get('reopenLastBook')).toBe('false');
    expect(updates.get('libraryRatingBadges')).toBe('false');
    expect(updates.size).toBe(1 + PORTABLE_APP_PREFERENCE_KEYS.length);
  });

  it('does not restore online dictionary consent from an imported backup', async () => {
    const importedPreferences = parseBackupPreferences({
      app: {
        dictionarySettings:
          '{"onlineLookup":true,"manifestUrl":"https://dict.example/manifest.json"}',
      },
    });
    const updates = buildPortablePreferencesUpdates(importedPreferences);
    const settings = parseDictionarySettings(updates.get('dictionarySettings'));
    const fetchMock = vi.fn();

    expect(settings).toEqual({
      onlineLookup: false,
      manifestUrl: 'https://dict.example/manifest.json',
    });
    expect(await defineTerm('fox', { settings, store: null, fetch: fetchMock })).toEqual({
      kind: 'needs-consent',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('round-trips the left-right tap-zone layout through a backup', () => {
    const leftRightAppearance: Appearance = { ...defaultAppearance, tapZones: 'left-right' };
    const collected = collectBackupPreferences(
      new Map([[APPEARANCE_PREFERENCE_KEY, serializeAppearance(leftRightAppearance)]]),
    );
    expect(collected.reader?.tapZones).toBe('left-right');

    const parsed = parseReadingNotesBackup(
      serializeReadingNotesBackup([], 'c'.repeat(64), '2026-12-10T00:00:00.000Z', collected),
    );
    expect(parsed.preferences?.reader?.tapZones).toBe('left-right');

    const updates = buildPortablePreferencesUpdates(parsed.preferences);
    expect(JSON.parse(updates.get(APPEARANCE_PREFERENCE_KEY) ?? 'null')).toEqual(
      leftRightAppearance,
    );
  });

  it('round-trips every search close behavior through a backup', () => {
    for (const searchCloseBehavior of ['ask', 'return', 'stay'] as const) {
      const appearance: Appearance = { ...defaultAppearance, searchCloseBehavior };
      const collected = collectBackupPreferences(
        new Map([[APPEARANCE_PREFERENCE_KEY, serializeAppearance(appearance)]]),
      );
      expect(collected.reader?.searchCloseBehavior).toBe(searchCloseBehavior);
      const parsed = parseReadingNotesBackup(
        serializeReadingNotesBackup([], 'c'.repeat(64), '2026-12-16T00:00:00.000Z', collected),
      );
      expect(parsed.preferences?.reader?.searchCloseBehavior).toBe(searchCloseBehavior);
      const updates = buildPortablePreferencesUpdates(parsed.preferences);
      expect(JSON.parse(updates.get(APPEARANCE_PREFERENCE_KEY) ?? 'null')).toEqual(appearance);
    }
  });

  it('falls back to safe defaults for invalid or out-of-range v5 preference values without aborting book restore', () => {
    const raw = JSON.stringify({
      format: 'turnleaf-reading-notes',
      version: 5,
      serverFingerprint: 'e'.repeat(64),
      exportedAt: '2026-12-10T00:00:00.000Z',
      books: [
        {
          bookId: 'primary:1:2',
          title: 'Safe Restore Book',
          author: 'Author',
          series: null,
          bookmarks: [bookmark],
          annotations: [],
        },
      ],
      preferences: {
        reader: {
          mode: 'ultraviolet',
          flow: 'invalid',
          columns: 'quad',
          fontFamily: 'comic-sans',
          fontSize: 999,
          lineHeight: -5,
          margin: 500,
          bottomMargin: -20,
          alignment: 'center',
          volumeButtons: 'yes',
        },
        app: {
          uiTheme: 'nonexistent-theme',
          uiMode: 'sepia',
          locale: 'xx-INVALID',
          syncFurthest: 'maybe',
          libraryShelf: 'javascript:alert(1)',
          librarySort: 'sequence',
          libraryView: 'carousel',
          libraryDownloadedOnly: 123,
          libraryReadingStatus: 'bogus-status',
          libraryHideCompleted: null,
          serverIdentityBinding: 'injected',
          staleCredentialRefs: 'injected',
        },
      },
    });

    const parsed = parseReadingNotesBackup(raw);
    expect(parsed.books).toHaveLength(1);
    expect(parsed.preferences?.reader).toMatchObject({
      mode: 'light',
      flow: 'paginated',
      columns: 'auto',
      fontFamily: 'book',
      fontSize: 34,
      lineHeight: 1.2,
      margin: 56,
      bottomMargin: 0,
      alignment: 'start',
      volumeButtons: false,
    });
    expect(parsed.preferences?.app).toEqual({
      uiTheme: 'fennec',
      uiMode: 'dark',
      locale: 'system',
      syncFurthest: 'true',
      libraryShelf: 'all',
      librarySort: 'title',
      libraryView: 'grid',
      libraryDownloadedOnly: 'false',
      libraryReadingStatus: 'not-completed',
      libraryHideCompleted: 'true',
    });
    expect(Object.hasOwn(parsed.preferences?.app ?? {}, 'serverIdentityBinding')).toBe(false);
    expect(parseBackupPreferences('not-an-object')).toBeUndefined();
    expect(parseBackupPreferences([])).toBeUndefined();
  });

  it('exports pending staged reading positions (position-only and note-plus-position) in serialized backup JSON', () => {
    const exported = collectLibraryReadingNotes(new Map(), [], 'srv_a', new Map(), [
      {
        stagedId: 'staged-pos-only',
        serverId: 'srv_a',
        sourceBookId: 'srv_a:10:100',
        title: 'Position Only Staged Book',
        author: 'Author One',
        series: 'Series One',
        bookmarksJson: '[]',
        annotationsJson: '[]',
        readingStateJson: JSON.stringify({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          xpath: '/body/p[12]',
          percentage: 0.42,
          chapterLabel: 'Chapter 4',
          localUpdatedAt: '2026-11-20T10:00:00.000Z',
        }),
      },
      {
        stagedId: 'staged-notes-and-pos',
        serverId: 'srv_a',
        sourceBookId: 'srv_a:11:110',
        title: 'Notes And Position Staged Book',
        author: 'Author Two',
        series: null,
        bookmarksJson: JSON.stringify([
          {
            id: 'bm-staged-1',
            cfi: 'epubcfi(/6/6!/4/2)',
            href: 'ch2.xhtml',
            percentage: 0.25,
            label: 'Staged Bookmark',
            savedAt: '2026-11-19T08:00:00.000Z',
          },
        ]),
        annotationsJson: '[]',
        readingStateJson: JSON.stringify({
          cfi: 'epubcfi(/6/8!/4/6/1:0)',
          xpath: null,
          percentage: 0.68,
          chapterLabel: 'Chapter 7',
          localUpdatedAt: '2026-11-21T11:30:00.000Z',
        }),
      },
    ]);

    const serialized = serializeReadingNotesBackup(exported, 'a'.repeat(64));
    const parsed = parseReadingNotesBackup(serialized);
    expect(parsed.books).toHaveLength(2);
    expect(parsed.books.find((book) => book.bookId === 'srv_a:10:100')).toMatchObject({
      title: 'Position Only Staged Book',
      bookmarks: [],
      annotations: [],
      readingState: {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '/body/p[12]',
        percentage: 0.42,
        chapterLabel: 'Chapter 4',
        localUpdatedAt: '2026-11-20T10:00:00.000Z',
      },
    });
    expect(parsed.books.find((book) => book.bookId === 'srv_a:11:110')).toMatchObject({
      title: 'Notes And Position Staged Book',
      bookmarks: [expect.objectContaining({ id: 'bm-staged-1', label: 'Staged Bookmark' })],
      readingState: {
        cfi: 'epubcfi(/6/8!/4/6/1:0)',
        xpath: null,
        percentage: 0.68,
        chapterLabel: 'Chapter 7',
        localUpdatedAt: '2026-11-21T11:30:00.000Z',
      },
    });
  });
});
