// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLibraryFingerprint,
  createRotatedServerId,
  parseServerIdentityBinding,
  serializeServerIdentityBinding,
} from '../kavita/connection';
import {
  MAX_ANNOTATIONS,
  MAX_BOOKMARKS,
  NOTE_META_PREFERENCE_PREFIX,
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  collectLibraryReadingNotes,
  createReadingNotesServerFingerprint,
  matchesReadingNotesServerFingerprint,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import type { BookRecord, ServerConfig } from './database';
import {
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';

const platformHarness = vi.hoisted(() => ({
  native: false,
  sqliteAdapter: null as ReturnType<typeof createSqliteTestAdapter> | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => platformHarness.native,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: vi.fn(async () => {
      await platformHarness.sqliteAdapter?.close();
    }),
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency() {
      return { result: false };
    }
    async isConnection() {
      return { result: false };
    }
    async createConnection() {
      if (!platformHarness.sqliteAdapter) throw new Error('missing sqlite test adapter');
      return platformHarness.sqliteAdapter;
    }
    async retrieveConnection() {
      if (!platformHarness.sqliteAdapter) throw new Error('missing sqlite test adapter');
      return platformHarness.sqliteAdapter;
    }
    async closeConnection() {
      await platformHarness.sqliteAdapter?.close();
    }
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
  platformHarness.native = false;
  platformHarness.sqliteAdapter = null;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage },
  });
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

function makeBookRecord(
  serverId: string,
  seriesId: number,
  chapterId: number,
  overrides: Partial<BookRecord> = {},
): BookRecord {
  return {
    id: `${serverId}:${seriesId}:${chapterId}`,
    serverId,
    libraryId: 1,
    seriesId,
    volumeId: seriesId,
    chapterId,
    chapterKey: `isbn:9780000${seriesId}${chapterId}`,
    fileId: chapterId * 10,
    title: `Book ${seriesId}`,
    author: 'Ursula K. Le Guin',
    series: `Series ${seriesId}`,
    descriptionHtml: null,
    format: 'epub',
    pages: 200,
    pagesRead: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 4096,
    ...overrides,
  };
}

function makeServerConfig(id: string): ServerConfig {
  return {
    id,
    displayName: 'Home Kavita',
    baseUrl: 'https://kavita.example.com',
    credentialRef: `cred-${id}`,
    kavitaVersion: '0.8.8',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  };
}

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

describe.each(['browser', 'sqlite'] as const)(
  'reading notes backup scenarios (%s backend)',
  (backend) => {
    let tempDir: string | null = null;
    let sqliteState: SqliteTestConnectionState | null = null;

    afterEach(() => {
      if (sqliteState?.database) {
        try {
          sqliteState.database.close();
        } catch {
          // Ignore already-closed test connection.
        }
      }
      sqliteState = null;
      platformHarness.sqliteAdapter = null;
      platformHarness.native = false;
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
      }
    });

    async function bootBackend() {
      vi.resetModules();
      const storage = new MemoryStorage();
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { localStorage: storage },
      });
      if (backend === 'sqlite') {
        tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-notes-backup-'));
        const databasePath = join(tempDir, 'turnleaf.db');
        sqliteState = {
          databasePath,
          database: new DatabaseSync(databasePath),
          isOpen: true,
        };
        platformHarness.native = true;
        platformHarness.sqliteAdapter = createSqliteTestAdapter(sqliteState);
      } else {
        platformHarness.native = false;
        platformHarness.sqliteAdapter = null;
      }
      const database = await import('./database');
      return { database, storage, getSqliteDb: () => sqliteState?.database ?? null };
    }

    function assertSqliteInvariants(db: DatabaseSync | null) {
      if (!db) return;
      const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
      const journalMode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      const foreignKeys = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      expect(version.user_version).toBe(16);
      expect(journalMode.journal_mode.toLowerCase()).toBe('wal');
      expect(foreignKeys.foreign_keys).toBe(1);
      expect(fkViolations).toEqual([]);
    }

    it('Scenario 1: stages unmatched books in preferences before catalog sync finishes and promotes/remaps them during progressive and full reconcileBooks', async () => {
      const { database, getSqliteDb } = await bootBackend();
      await database.saveServer(makeServerConfig('primary'));

      const syncedBook = makeBookRecord('primary', 10, 100, {
        title: 'The Left Hand of Darkness',
        chapterKey: 'isbn-100',
      });
      const progressiveBook = makeBookRecord('primary', 20, 200, {
        title: 'The Dispossessed',
        chapterKey: 'isbn-200',
      });
      const remappedBook = makeBookRecord('primary', 31, 301, {
        title: 'A Wizard of Earthsea',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn-300',
        fileId: 3010,
      });

      // Only the first book has synced so far.
      await database.reconcileBooks('primary', [syncedBook], { preserveMissing: true });
      assertSqliteInvariants(getSqliteDb());

      const backup = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: 'primary:10:100',
              title: syncedBook.title,
              author: syncedBook.author,
              series: syncedBook.series,
              libraryId: 1,
              seriesId: 10,
              chapterId: 100,
              chapterKey: 'isbn-100',
              bookmarks: [{ ...importedBookmark, id: 'bm-100' }],
              annotations: [{ ...importedAnnotation, id: 'ann-100' }],
            },
            {
              bookId: 'primary:20:200',
              title: progressiveBook.title,
              author: progressiveBook.author,
              series: progressiveBook.series,
              libraryId: 1,
              seriesId: 20,
              chapterId: 200,
              chapterKey: 'isbn-200',
              bookmarks: [{ ...importedBookmark, id: 'bm-200' }],
              annotations: [{ ...importedAnnotation, id: 'ann-200' }],
            },
            {
              bookId: 'primary:30:300',
              title: 'A Wizard of Earthsea',
              author: remappedBook.author,
              series: 'Earthsea Cycle',
              libraryId: 1,
              seriesId: 30,
              chapterId: 300,
              chapterKey: 'isbn-300',
              bookmarks: [{ ...importedBookmark, id: 'bm-300' }],
              annotations: [{ ...importedAnnotation, id: 'ann-300' }],
            },
          ],
          'a'.repeat(64),
        ),
      );

      // Restore succeeds without rolling back on unmatched books.
      expect(await database.restoreReadingNotesBackup(backup, 'primary')).toBe(3);

      // Direct setPreferences on an unsynced book also stages cleanly without FK errors.
      await database.setPreferences(
        new Map([
          [
            bookmarksPreferenceKey('primary:99:990'),
            JSON.stringify([{ ...importedBookmark, id: 'bm-direct-staged' }]),
          ],
        ]),
      );

      const sqliteDb = getSqliteDb();
      assertSqliteInvariants(sqliteDb);
      if (sqliteDb) {
        // Only primary:10:100 has relational rows before progressive sync arrives.
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM bookmarks ORDER BY book_id').all(),
        ).toEqual([{ book_id: 'primary:10:100', id: 'primary:10:100:bm-100' }]);
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM annotations ORDER BY book_id').all(),
        ).toEqual([{ book_id: 'primary:10:100', id: 'primary:10:100:ann-100' }]);
      }

      // Progressive sync batch brings primary:20:200 -> promotes its staged notes!
      await database.reconcileBooks('primary', [syncedBook, progressiveBook], {
        preserveMissing: true,
      });
      assertSqliteInvariants(sqliteDb);
      if (sqliteDb) {
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM bookmarks ORDER BY book_id').all(),
        ).toEqual([
          { book_id: 'primary:10:100', id: 'primary:10:100:bm-100' },
          { book_id: 'primary:20:200', id: 'primary:20:200:bm-200' },
        ]);
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM annotations ORDER BY book_id').all(),
        ).toEqual([
          { book_id: 'primary:10:100', id: 'primary:10:100:ann-100' },
          { book_id: 'primary:20:200', id: 'primary:20:200:ann-200' },
        ]);
      }

      // Final full catalog sync brings remappedBook (primary:31:301 for staged primary:30:300).
      await database.reconcileBooks('primary', [syncedBook, progressiveBook, remappedBook]);
      assertSqliteInvariants(sqliteDb);

      const afterFullSyncPrefs = await database.getPreferences([
        bookmarksPreferenceKey('primary:30:300'),
        annotationsPreferenceKey('primary:30:300'),
        noteMetaPreferenceKey('primary:30:300'),
        bookmarksPreferenceKey('primary:31:301'),
        annotationsPreferenceKey('primary:31:301'),
        noteMetaPreferenceKey('primary:31:301'),
      ]);
      expect(afterFullSyncPrefs.has(bookmarksPreferenceKey('primary:30:300'))).toBe(false);
      expect(afterFullSyncPrefs.has(annotationsPreferenceKey('primary:30:300'))).toBe(false);
      expect(afterFullSyncPrefs.has(noteMetaPreferenceKey('primary:30:300'))).toBe(false);
      expect(
        JSON.parse(afterFullSyncPrefs.get(bookmarksPreferenceKey('primary:31:301')) ?? '[]'),
      ).toMatchObject([{ id: 'bm-300' }]);
      expect(
        JSON.parse(afterFullSyncPrefs.get(annotationsPreferenceKey('primary:31:301')) ?? '[]'),
      ).toMatchObject([{ id: 'ann-300' }]);

      if (sqliteDb) {
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM bookmarks ORDER BY book_id').all(),
        ).toEqual([
          { book_id: 'primary:10:100', id: 'primary:10:100:bm-100' },
          { book_id: 'primary:20:200', id: 'primary:20:200:bm-200' },
          { book_id: 'primary:31:301', id: 'primary:31:301:bm-300' },
        ]);
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM annotations ORDER BY book_id').all(),
        ).toEqual([
          { book_id: 'primary:10:100', id: 'primary:10:100:ann-100' },
          { book_id: 'primary:20:200', id: 'primary:20:200:ann-200' },
          { book_id: 'primary:31:301', id: 'primary:31:301:ann-300' },
        ]);
      }
    });

    it('Scenario 2: restores across rotated primary <-> server_<timestamp> namespaces, skips ambiguous title matches, and purges readerNoteMeta on server rotation and removal', async () => {
      const { database, getSqliteDb } = await bootBackend();
      await database.saveServer(makeServerConfig('primary'));

      const primaryBook1 = makeBookRecord('primary', 10, 100, {
        title: 'Tehanu',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780689315954',
        fileId: 1000,
      });
      const primaryBook2 = makeBookRecord('primary', 20, 200, {
        title: 'The Tombs of Atuan',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780141321455',
        fileId: 2000,
      });
      const primaryBookAmbiguous = makeBookRecord('primary', 30, 300, {
        title: 'Collected Stories',
        series: 'Anthology',
        chapterKey: 'isbn:9780000000300',
        fileId: 3000,
      });
      const primaryBookUnsynced = makeBookRecord('primary', 40, 400, {
        title: 'The Farthest Shore',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780689300547',
        fileId: 4000,
      });

      await database.reconcileBooks('primary', [
        primaryBook1,
        primaryBook2,
        primaryBookAmbiguous,
        primaryBookUnsynced,
      ]);

      const initialBackup = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: primaryBook1.id,
              title: primaryBook1.title,
              author: primaryBook1.author,
              series: primaryBook1.series,
              libraryId: 1,
              seriesId: 10,
              chapterId: 100,
              chapterKey: 'isbn:9780689315954',
              fileId: 1000,
              bookmarks: [{ ...importedBookmark, id: 'bm-tehanu' }],
              annotations: [],
            },
            {
              bookId: primaryBook2.id,
              title: primaryBook2.title,
              author: primaryBook2.author,
              series: primaryBook2.series,
              libraryId: 1,
              seriesId: 20,
              chapterId: 200,
              chapterKey: 'isbn:9780141321455',
              fileId: 2000,
              bookmarks: [],
              annotations: [{ ...importedAnnotation, id: 'ann-atuan' }],
            },
            {
              bookId: primaryBookAmbiguous.id,
              title: primaryBookAmbiguous.title,
              author: primaryBookAmbiguous.author,
              series: primaryBookAmbiguous.series,
              libraryId: 1,
              seriesId: 30,
              chapterId: 300,
              chapterKey: 'isbn:9780000000300',
              fileId: 3000,
              bookmarks: [{ ...importedBookmark, id: 'bm-ambiguous' }],
              annotations: [],
            },
            {
              bookId: primaryBookUnsynced.id,
              title: primaryBookUnsynced.title,
              author: primaryBookUnsynced.author,
              series: primaryBookUnsynced.series,
              libraryId: 1,
              seriesId: 40,
              chapterId: 400,
              chapterKey: 'isbn:9780689300547',
              fileId: 4000,
              bookmarks: [{ ...importedBookmark, id: 'bm-shore' }],
              annotations: [{ ...importedAnnotation, id: 'ann-shore' }],
            },
          ],
          'a'.repeat(64),
        ),
      );

      expect(await database.restoreReadingNotesBackup(initialBackup, 'primary')).toBe(4);
      const prefsOnPrimary = await database.getPreferencesByPrefix([NOTE_META_PREFERENCE_PREFIX]);
      expect(prefsOnPrimary.size).toBe(4);

      // Export backup before resetting/rotating local server namespace.
      const allPrimaryNotePrefs = await database.getPreferencesByPrefix([
        'readerBookmarks:',
        'readerAnnotations:',
        NOTE_META_PREFERENCE_PREFIX,
      ]);
      const exportedFromPrimary = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          collectLibraryReadingNotes(allPrimaryNotePrefs, await database.getBooks('primary')),
          'a'.repeat(64),
        ),
      );

      // Rotate local namespace from 'primary' to 'server_<timestamp>'.
      const rotatedServerId = createRotatedServerId('primary');
      await database.saveServer(makeServerConfig(rotatedServerId), {
        replaceServerId: 'primary',
      });

      // Verify old 'primary:' readerNoteMeta:, readerBookmarks:, and readerAnnotations: were purged.
      const leftoverPrimaryPrefs = await database.getPreferencesByPrefix([
        'readerBookmarks:primary:',
        'readerAnnotations:primary:',
        `${NOTE_META_PREFERENCE_PREFIX}primary:`,
      ]);
      expect([...leftoverPrimaryPrefs.keys()]).toEqual([]);

      // Sync rotated catalog: book 1 keeps same coords, book 2 reindexed to 21:201 (same chapterKey),
      // book 99:999 shares title 'Collected Stories' with completely different seriesId/chapterId/chapterKey,
      // and book 40:400 has not synced yet.
      const rotatedBook1 = makeBookRecord(rotatedServerId, 10, 100, {
        title: 'Tehanu',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780689315954',
        fileId: 1000,
      });
      const rotatedBook2Reindexed = makeBookRecord(rotatedServerId, 21, 201, {
        title: 'The Tombs of Atuan',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780141321455',
        fileId: 2001,
      });
      const rotatedDifferentWorkSameTitle = makeBookRecord(rotatedServerId, 99, 999, {
        title: 'Collected Stories',
        series: 'Anthology',
        chapterKey: 'isbn:9780000000999',
        fileId: 9999,
      });
      await database.reconcileBooks(
        rotatedServerId,
        [rotatedBook1, rotatedBook2Reindexed, rotatedDifferentWorkSameTitle],
        { preserveMissing: true },
      );

      // Restore primary backup into rotated server_<timestamp> namespace!
      expect(await database.restoreReadingNotesBackup(exportedFromPrimary, rotatedServerId)).toBe(
        3,
      );

      // Ambiguous title match (primary:30:300 vs rotated:99:999) was skipped.
      const afterRotatedRestorePrefs = await database.getPreferences([
        bookmarksPreferenceKey(rotatedDifferentWorkSameTitle.id),
        bookmarksPreferenceKey(`${rotatedServerId}:30:300`),
        bookmarksPreferenceKey(rotatedBook1.id),
        annotationsPreferenceKey(rotatedBook2Reindexed.id),
        bookmarksPreferenceKey(`${rotatedServerId}:40:400`),
      ]);
      expect(
        afterRotatedRestorePrefs.has(bookmarksPreferenceKey(rotatedDifferentWorkSameTitle.id)),
      ).toBe(false);
      expect(
        afterRotatedRestorePrefs.has(bookmarksPreferenceKey(`${rotatedServerId}:30:300`)),
      ).toBe(false);
      expect(afterRotatedRestorePrefs.has(bookmarksPreferenceKey(rotatedBook1.id))).toBe(true);
      expect(afterRotatedRestorePrefs.has(annotationsPreferenceKey(rotatedBook2Reindexed.id))).toBe(
        true,
      );
      expect(
        afterRotatedRestorePrefs.has(bookmarksPreferenceKey(`${rotatedServerId}:40:400`)),
      ).toBe(true);

      // Sync the remaining unsynced book 40:400 -> promotes staged notes into relational tables.
      const rotatedBook4 = makeBookRecord(rotatedServerId, 40, 400, {
        title: 'The Farthest Shore',
        series: 'Earthsea Cycle',
        chapterKey: 'isbn:9780689300547',
        fileId: 4000,
      });
      await database.reconcileBooks(rotatedServerId, [
        rotatedBook1,
        rotatedBook2Reindexed,
        rotatedDifferentWorkSameTitle,
        rotatedBook4,
      ]);

      const sqliteDb = getSqliteDb();
      assertSqliteInvariants(sqliteDb);
      if (sqliteDb) {
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM bookmarks ORDER BY book_id').all(),
        ).toEqual([
          { book_id: rotatedBook1.id, id: `${rotatedBook1.id}:bm-tehanu` },
          { book_id: rotatedBook4.id, id: `${rotatedBook4.id}:bm-shore` },
        ]);
        expect(
          sqliteDb.prepare('SELECT book_id, id FROM annotations ORDER BY book_id').all(),
        ).toEqual([
          { book_id: rotatedBook2Reindexed.id, id: `${rotatedBook2Reindexed.id}:ann-atuan` },
          { book_id: rotatedBook4.id, id: `${rotatedBook4.id}:ann-shore` },
        ]);
      }

      // Removing the server purges readerNoteMeta: alongside readerBookmarks: and readerAnnotations:.
      await database.removeServer(rotatedServerId);
      const afterRemovePrefs = await database.getPreferencesByPrefix([
        'readerBookmarks:',
        'readerAnnotations:',
        NOTE_META_PREFERENCE_PREFIX,
      ]);
      expect([...afterRemovePrefs.keys()]).toEqual([]);
      assertSqliteInvariants(sqliteDb);
    });

    it('Scenario 3: restores backups after Kavita library edits and serverIdentityBinding upgrades while rejecting other accounts', async () => {
      const { database, getSqliteDb } = await bootBackend();
      const serverConfig = makeServerConfig('primary');
      const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
      // Initially saved with an unbound legacy serverIdentityBinding (accountKey: null).
      await database.saveServer(serverConfig, {
        serverIdentityBinding: serializeServerIdentityBinding({
          serverId: 'primary',
          accountKey: null,
          libraryFingerprint: createLibraryFingerprint(initialLibraries),
          libraries: initialLibraries,
          verifiedAt: '2026-10-01T00:00:00.000Z',
        }),
        pendingIdentityGate: null,
      });

      const initialPrefs = await database.getPreferences(['serverIdentityBinding']);
      const initialBinding = parseServerIdentityBinding(
        initialPrefs.get('serverIdentityBinding'),
        'primary',
      )!;
      const legacyUnboundFingerprint = await createReadingNotesServerFingerprint(
        serverConfig.baseUrl,
        {
          accountKey: initialBinding.accountKey,
          libraryFingerprint: initialBinding.libraryFingerprint,
        },
      );
      const accountAnchoredBeforeRename = await createReadingNotesServerFingerprint(
        serverConfig.baseUrl,
        {
          accountKey: '7:alice',
          libraryFingerprint: createLibraryFingerprint(initialLibraries),
        },
      );

      // Upgrade serverIdentityBinding to accountKey '7:alice' and rename/add Kavita libraries.
      const editedLibraries = [
        { id: 1, name: 'Sci-Fi & Fantasy', type: 2 },
        { id: 2, name: 'Essays', type: 2 },
      ];
      await database.saveServer(serverConfig, {
        serverIdentityBinding: serializeServerIdentityBinding({
          serverId: 'primary',
          accountKey: '7:alice',
          libraryFingerprint: createLibraryFingerprint([initialLibraries[0]!, editedLibraries[1]!]),
          libraries: [initialLibraries[0]!, editedLibraries[1]!],
          verifiedAt: '2026-10-02T00:00:00.000Z',
        }),
        pendingIdentityGate: null,
      });

      // Then rename library 1 as well.
      await database.saveServer(serverConfig, {
        serverIdentityBinding: serializeServerIdentityBinding({
          serverId: 'primary',
          accountKey: '7:alice',
          libraryFingerprint: createLibraryFingerprint(editedLibraries),
          libraries: editedLibraries,
          verifiedAt: '2026-10-03T00:00:00.000Z',
        }),
        pendingIdentityGate: null,
      });

      const upgradedPrefs = await database.getPreferences(['serverIdentityBinding']);
      const upgradedBinding = parseServerIdentityBinding(
        upgradedPrefs.get('serverIdentityBinding'),
        'primary',
      )!;
      const activeIdentity = {
        accountKey: upgradedBinding.accountKey,
        libraryFingerprint: upgradedBinding.libraryFingerprint,
        libraries: upgradedBinding.libraries,
      };

      // Account-anchored backup from before library rename + addition still matches!
      expect(
        await matchesReadingNotesServerFingerprint(
          accountAnchoredBeforeRename,
          serverConfig.baseUrl,
          activeIdentity,
        ),
      ).toBe(true);

      // Legacy unbound backup matches when library 1 was part of the upgraded binding before rename.
      expect(
        await matchesReadingNotesServerFingerprint(legacyUnboundFingerprint, serverConfig.baseUrl, {
          accountKey: '7:alice',
          libraryFingerprint: createLibraryFingerprint([initialLibraries[0]!, editedLibraries[1]!]),
          libraries: [initialLibraries[0]!, editedLibraries[1]!],
        }),
      ).toBe(true);

      // Different Kavita account ('8:bob') is rejected!
      const differentAccountFingerprint = await createReadingNotesServerFingerprint(
        serverConfig.baseUrl,
        {
          accountKey: '8:bob',
          libraryFingerprint: upgradedBinding.libraryFingerprint,
        },
      );
      expect(
        await matchesReadingNotesServerFingerprint(
          differentAccountFingerprint,
          serverConfig.baseUrl,
          activeIdentity,
        ),
      ).toBe(false);

      const bookInNewLibrary = makeBookRecord('primary', 55, 550, {
        libraryId: 2,
        title: 'The Wave in the Mind',
      });
      const verifiedBackup = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: bookInNewLibrary.id,
              title: bookInNewLibrary.title,
              author: bookInNewLibrary.author,
              series: bookInNewLibrary.series,
              libraryId: 2,
              seriesId: 55,
              chapterId: 550,
              bookmarks: [{ ...importedBookmark, id: 'bm-wave' }],
              annotations: [],
            },
          ],
          accountAnchoredBeforeRename,
        ),
      );

      expect(await database.restoreReadingNotesBackup(verifiedBackup, 'primary')).toBe(1);
      await database.reconcileBooks('primary', [bookInNewLibrary]);
      assertSqliteInvariants(getSqliteDb());
    });

    it('Scenario 4: merges cross-device backups within 100 bookmarks and 200 annotations, keeping custom labels and user notes first, and round-trips re-export/re-import', async () => {
      const { database, getSqliteDb } = await bootBackend();
      await database.saveServer(makeServerConfig('primary'));
      const studyBook = makeBookRecord('primary', 10, 100, { title: 'Deep Study Edition' });
      await database.reconcileBooks('primary', [studyBook]);

      const deviceABackup = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: studyBook.id,
              title: studyBook.title,
              author: studyBook.author,
              series: studyBook.series,
              bookmarks: Array.from({ length: 70 }, (_, index) => {
                const percentage = (index + 1) / 200;
                const href = 'ch1.xhtml';
                return {
                  id: `dev-a-bm-${index}`,
                  cfi: `epubcfi(/6/2!/4/${index + 1})`,
                  href,
                  percentage,
                  label:
                    index < 25
                      ? `Device A Custom ${index}`
                      : `${Math.round(percentage * 100)}% · ${href}`,
                  savedAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
                };
              }),
              annotations: Array.from({ length: 130 }, (_, index) => ({
                id: `dev-a-ann-${index}`,
                cfi: `epubcfi(/6/2!/6/${index + 1})`,
                excerpt: `Device A highlight ${index}`,
                note: index < 40 ? `Device A commentary ${index}` : '',
                createdAt: new Date(Date.UTC(2026, 9, 1, 2, index)).toISOString(),
              })),
            },
          ],
          'a'.repeat(64),
        ),
      );

      const deviceBBackup = parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: studyBook.id,
              title: studyBook.title,
              author: studyBook.author,
              series: studyBook.series,
              bookmarks: Array.from({ length: 60 }, (_, index) => {
                const percentage = 0.5 + (index + 1) / 200;
                const href = 'ch2.xhtml';
                return {
                  id: `dev-b-bm-${index}`,
                  cfi: `epubcfi(/6/4!/4/${index + 1})`,
                  href,
                  percentage,
                  label:
                    index < 20
                      ? `Device B Custom ${index}`
                      : `${Math.round(percentage * 100)}% · ${href}`,
                  savedAt: new Date(Date.UTC(2026, 9, 2, 0, index)).toISOString(),
                };
              }),
              annotations: Array.from({ length: 120 }, (_, index) => ({
                id: `dev-b-ann-${index}`,
                cfi: `epubcfi(/6/4!/6/${index + 1})`,
                excerpt: `Device B highlight ${index}`,
                note: index < 35 ? `Device B commentary ${index}` : '',
                createdAt: new Date(Date.UTC(2026, 9, 2, 2, index)).toISOString(),
              })),
            },
          ],
          'a'.repeat(64),
        ),
      );

      expect(await database.restoreReadingNotesBackup(deviceABackup, 'primary')).toBe(1);
      expect(await database.restoreReadingNotesBackup(deviceBBackup, 'primary')).toBe(1);

      const sqliteDb = getSqliteDb();
      assertSqliteInvariants(sqliteDb);
      if (sqliteDb) {
        const bmCount = sqliteDb
          .prepare('SELECT COUNT(*) AS count FROM bookmarks WHERE book_id=?')
          .get(studyBook.id) as { count: number };
        const annCount = sqliteDb
          .prepare('SELECT COUNT(*) AS count FROM annotations WHERE book_id=?')
          .get(studyBook.id) as { count: number };
        expect(bmCount.count).toBe(MAX_BOOKMARKS);
        expect(annCount.count).toBe(MAX_ANNOTATIONS);
      }

      // Export merged notes and re-import cleanly.
      const mergedPrefs = await database.getPreferencesByPrefix([
        'readerBookmarks:',
        'readerAnnotations:',
        NOTE_META_PREFERENCE_PREFIX,
      ]);
      const exported = collectLibraryReadingNotes(mergedPrefs, [studyBook]);
      const exportedJson = serializeReadingNotesBackup(exported, 'a'.repeat(64));
      const reparsed = parseReadingNotesBackup(exportedJson);
      expect(reparsed.books).toHaveLength(1);
      expect(reparsed.books[0]?.bookmarks).toHaveLength(MAX_BOOKMARKS);
      expect(reparsed.books[0]?.annotations).toHaveLength(MAX_ANNOTATIONS);
      expect(
        reparsed.books[0]?.bookmarks.filter((entry) => entry.label.includes('Custom')).length,
      ).toBe(45);
      expect(
        reparsed.books[0]?.annotations.filter((entry) => entry.note.includes('commentary')).length,
      ).toBe(75);

      await database.removeServer('primary');
      await database.saveServer(makeServerConfig('primary'));
      expect(await database.restoreReadingNotesBackup(reparsed, 'primary')).toBe(1);
      assertSqliteInvariants(sqliteDb);
    });
  },
);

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
});
