// @vitest-environment node

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRotatedServerId } from '../kavita/connection';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  READING_NOTE_PREFERENCE_PREFIXES,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import { createSqliteTestAdapter } from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  hasRegisteredConnection: false,
  databasePath: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  failPragmaContains: null as string | null,
  failTransactionAt: null as number | null,
  failStatementMatching: null as string | null,
  onTransactionTask: null as ((index: number) => void | Promise<void>) | null,
  beforeQuery: null as ((statement: string) => void | Promise<void>) | null,
  beforeOpenDatabase: null as (() => void | Promise<void>) | null,
  createAdapter: null as (() => unknown) | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => true,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    isDatabase: async () => ({ result: existsSync(native.databasePath) }),
    deleteDatabase: async () => {
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      rmSync(native.databasePath, { force: true });
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }
    async isConnection(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }
    async retrieveConnection(): Promise<unknown> {
      return native.createAdapter?.();
    }
    async createConnection(): Promise<unknown> {
      native.hasRegisteredConnection = true;
      return native.createAdapter?.();
    }
    async closeConnection(): Promise<void> {
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      native.hasRegisteredConnection = false;
    }
  },
}));

describe('SQLite portable v3 reading notes backup restore and server removal', () => {
  let directory = '';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'turnleaf-notes-sqlite-'));
    native.platform = 'android';
    native.hasRegisteredConnection = false;
    native.databasePath = join(directory, 'turnleafSQLite.db');
    native.database = null;
    native.isOpen = false;
    native.createAdapter = () => createSqliteTestAdapter(native);
  });

  afterEach(() => {
    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;
    native.hasRegisteredConnection = false;
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('commits synced books and skips missing books without SQLite FOREIGN KEY batch rollback while remapping rotated server IDs', async () => {
    vi.resetModules();
    const database = await import('./database');

    const rotatedId = createRotatedServerId('primary');
    const rotatedServer = {
      ...testServer,
      id: rotatedId,
      credentialRef: `cred_${rotatedId}`,
    };
    const syncedBook = createTestBook({
      id: `${rotatedId}:88:880:990`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 88,
      volumeId: 18,
      chapterId: 880,
      fileId: 990,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: 'isbn:9780441478125',
    });

    await database.saveServer(rotatedServer);
    await database.reconcileBooks(rotatedId, [syncedBook]);
    await database.setPreference('librarySort', 'title');

    // Seed an older local note and bookmark on the rotated book so recency merge is exercised too.
    await database.setPreferences(
      new Map([
        [
          annotationsPreferenceKey(syncedBook.id),
          JSON.stringify([
            {
              id: 'ann-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Light is the left hand of darkness',
              note: 'Initial note',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
        [
          bookmarksPreferenceKey(syncedBook.id),
          JSON.stringify([
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.12,
              label: 'Initial label',
              savedAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            // Exported from an earlier `primary` namespace before server rotation & library re-index
            bookId: 'primary:10:100:500',
            title: 'The Left Hand of Darkness',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            chapterKey: 'isbn:978-0-441-47812-5',
            seriesId: 10,
            chapterId: 100,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-1',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.12,
                label: 'Renamed in v3 backup',
                savedAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-15T10:30:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Light is the left hand of darkness',
                note: 'Updated reflection in v3 backup',
                createdAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-15T10:30:00.000Z',
                chapter: 'Chapter 1',
                percentage: 0.15,
              },
            ],
          },
          {
            // Book absent from SQLite `books` table — staged in `preferences` without FOREIGN KEY constraint failure
            bookId: 'primary:999:9999:9999',
            title: 'Book Not Yet Synced',
            author: 'Ursula K. Le Guin',
            series: null,
            seriesId: 999,
            chapterId: 9999,
            fileId: 9999,
            bookmarks: [
              {
                id: 'bm-missing',
                cfi: 'epubcfi(/6/8!/4/2)',
                href: 'chapter-9.xhtml',
                percentage: 0.8,
                label: 'Missing book bookmark',
                savedAt: '2026-10-05T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-missing',
                cfi: 'epubcfi(/6/8!/4/4)',
                excerpt: 'Passage from unsynced book',
                note: 'Unsynced note',
                createdAt: '2026-10-05T00:00:00.000Z',
              },
            ],
          },
          {
            // Foreign server entry without portable identity — skipped
            bookId: 'other-server:77:777',
            title: 'other-server:77:777',
            author: null,
            series: null,
            bookmarks: [
              {
                id: 'bm-foreign',
                cfi: 'epubcfi(/6/10!/4/2)',
                href: 'chapter-10.xhtml',
                percentage: 0.9,
                label: 'Foreign bookmark',
                savedAt: '2026-10-05T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'b'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, rotatedId);
    expect(outcome).toEqual({
      matchedBookCount: 1,
      stagedBookCount: 1,
      skippedBookCount: 1,
    });

    // Relational SQLite rows are committed for the matched book and absent for the staged book until synced.
    const annotationRows = native
      .database!.prepare('SELECT book_id, note, updated_at FROM annotations')
      .all();
    expect(annotationRows).toEqual([
      {
        book_id: syncedBook.id,
        note: 'Updated reflection in v3 backup',
        updated_at: '2026-11-15T10:30:00.000Z',
      },
    ]);

    const bookmarkRows = native
      .database!.prepare('SELECT book_id, label, updated_at FROM bookmarks')
      .all();
    expect(bookmarkRows).toEqual([
      {
        book_id: syncedBook.id,
        label: 'Renamed in v3 backup',
        updated_at: '2026-11-15T10:30:00.000Z',
      },
    ]);

    const stagedBookId = `${rotatedId}:999:9999:9999`;
    const notePrefs = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(JSON.parse(notePrefs.get(annotationsPreferenceKey(syncedBook.id))!)).toEqual([
      expect.objectContaining({
        note: 'Updated reflection in v3 backup',
        updatedAt: '2026-11-15T10:30:00.000Z',
      }),
    ]);
    expect(JSON.parse(notePrefs.get(bookmarksPreferenceKey(syncedBook.id))!)).toEqual([
      expect.objectContaining({
        label: 'Renamed in v3 backup',
        updatedAt: '2026-11-15T10:30:00.000Z',
      }),
    ]);
    expect(notePrefs.has(noteMetaPreferenceKey(syncedBook.id))).toBe(true);
    expect(notePrefs.has(annotationsPreferenceKey(stagedBookId))).toBe(false);
    expect(notePrefs.has(bookmarksPreferenceKey(stagedBookId))).toBe(false);
    expect(notePrefs.has(noteMetaPreferenceKey(stagedBookId))).toBe(false);

    const stagedRows = native
      .database!.prepare(
        'SELECT server_id, source_book_id, title, bookmarks_json, annotations_json FROM staged_reading_notes',
      )
      .all() as Array<{
      server_id: string;
      source_book_id: string;
      title: string;
      bookmarks_json: string;
      annotations_json: string;
    }>;
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]).toMatchObject({
      server_id: rotatedId,
      source_book_id: stagedBookId,
      title: 'Book Not Yet Synced',
    });
    expect(JSON.parse(stagedRows[0]!.annotations_json)).toEqual([
      expect.objectContaining({ note: 'Unsynced note' }),
    ]);
    expect(JSON.parse(stagedRows[0]!.bookmarks_json)).toEqual([
      expect.objectContaining({ label: 'Missing book bookmark' }),
    ]);

    // Removing the server deletes relational study rows, staged_reading_notes (via ON DELETE CASCADE), AND matched preferences.
    await database.removeServer(rotatedId);
    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    const afterRemove = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect([...afterRemove.keys()]).toEqual([]);
    const globalPrefs = await database.getPreferences(['librarySort']);
    expect(globalPrefs.get('librarySort')).toBe('title');
  });

  it('restores unmatched v3 notes before books enter SQLite catalog and promotes them into relational study tables on reconcileBooks', async () => {
    vi.resetModules();
    const database = await import('./database');

    const rotatedId = createRotatedServerId('primary');
    const rotatedServer = {
      ...testServer,
      id: rotatedId,
      credentialRef: `cred_${rotatedId}`,
    };
    await database.saveServer(rotatedServer);

    // Confirm catalog is completely empty before restore (`books` has 0 rows, `PRAGMA foreign_keys = ON`).
    expect(
      native.database!.prepare('SELECT COUNT(*) AS count FROM books').get() as { count: number },
    ).toEqual({ count: 0 });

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
            bookmarks: [
              {
                id: 'bm-pre-1',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.12,
                label: 'Restored before sync',
                savedAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-20T09:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-pre-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Light is the left hand of darkness',
                note: 'Restored note before catalog sync',
                createdAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-20T09:00:00.000Z',
                chapter: 'Chapter 1',
                percentage: 0.15,
              },
            ],
          },
          {
            bookId: 'primary:20:200:600',
            title: 'The Dispossessed',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            seriesId: 20,
            chapterId: 200,
            fileId: 600,
            bookmarks: [
              {
                id: 'bm-pre-2',
                cfi: 'epubcfi(/6/6!/4/2)',
                href: 'chapter-3.xhtml',
                percentage: 0.34,
                label: 'Coordinate-matched bookmark',
                savedAt: '2026-10-03T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'c'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, rotatedId);
    expect(outcome).toEqual({
      matchedBookCount: 0,
      stagedBookCount: 2,
      skippedBookCount: 0,
    });

    // Relational study tables stay empty until books enter `books`, avoiding FK violations.
    expect(native.database!.prepare('SELECT * FROM annotations').all()).toEqual([]);
    expect(native.database!.prepare('SELECT * FROM bookmarks').all()).toEqual([]);

    // Preference flushes on unmatched book IDs also succeed cleanly with `PRAGMA foreign_keys = ON`.
    const extraStagedBookmark = {
      id: 'bm-pre-2b',
      cfi: 'epubcfi(/6/6!/4/8)',
      href: 'chapter-3.xhtml',
      percentage: 0.36,
      label: 'Added while staged',
      savedAt: '2026-10-04T00:00:00.000Z',
    };
    await database.setPreference(
      bookmarksPreferenceKey(`${rotatedId}:20:200:600`),
      JSON.stringify([
        {
          id: 'bm-pre-2',
          cfi: 'epubcfi(/6/6!/4/2)',
          href: 'chapter-3.xhtml',
          percentage: 0.34,
          label: 'Coordinate-matched bookmark',
          savedAt: '2026-10-03T00:00:00.000Z',
        },
        extraStagedBookmark,
      ]),
    );

    // Now the catalog syncs: Book 1 arrives with re-indexed Kavita IDs (matched via ISBN),
    // and Book 2 arrives with matching coordinates.
    const reindexedBook1 = createTestBook({
      id: `${rotatedId}:88:880:990`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 88,
      volumeId: 18,
      chapterId: 880,
      fileId: 990,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: 'isbn:9780441478125',
    });
    const exactCoordBook2 = createTestBook({
      id: `${rotatedId}:20:200:600`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 20,
      volumeId: 2,
      chapterId: 200,
      fileId: 600,
      title: 'The Dispossessed',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: null,
    });

    await database.reconcileBooks(rotatedId, [reindexedBook1, exactCoordBook2]);

    // Relational SQLite `annotations` and `bookmarks` tables now hold the promoted study rows!
    const promotedAnnotations = native
      .database!.prepare('SELECT book_id, note, updated_at FROM annotations ORDER BY book_id')
      .all();
    expect(promotedAnnotations).toEqual([
      {
        book_id: reindexedBook1.id,
        note: 'Restored note before catalog sync',
        updated_at: '2026-11-20T09:00:00.000Z',
      },
    ]);

    const promotedBookmarks = native
      .database!.prepare(
        'SELECT book_id, label, updated_at FROM bookmarks ORDER BY book_id, saved_at DESC',
      )
      .all();
    expect(promotedBookmarks).toEqual([
      {
        book_id: exactCoordBook2.id,
        label: 'Added while staged',
        updated_at: '2026-10-04T00:00:00.000Z',
      },
      {
        book_id: exactCoordBook2.id,
        label: 'Coordinate-matched bookmark',
        updated_at: '2026-10-03T00:00:00.000Z',
      },
      {
        book_id: reindexedBook1.id,
        label: 'Restored before sync',
        updated_at: '2026-11-20T09:00:00.000Z',
      },
    ]);

    // Superseded staged preference keys under `${rotatedId}:10:100:500` were cleaned up.
    const oldStagedRowCount = native
      .database!.prepare('SELECT COUNT(*) AS count FROM preferences WHERE key LIKE ?')
      .get(`%:${rotatedId}:10:100:500`) as { count: number };
    expect(oldStagedRowCount).toEqual({ count: 0 });

    const notePrefsAfterSync = await database.getPreferencesByPrefix(
      READING_NOTE_PREFERENCE_PREFIXES,
    );
    expect(
      JSON.parse(notePrefsAfterSync.get(annotationsPreferenceKey(reindexedBook1.id))!),
    ).toEqual([
      expect.objectContaining({
        note: 'Restored note before catalog sync',
        updatedAt: '2026-11-20T09:00:00.000Z',
      }),
    ]);
    expect(
      JSON.parse(notePrefsAfterSync.get(bookmarksPreferenceKey(exactCoordBook2.id))!),
    ).toHaveLength(2);
  });

  it('restores matched retained books and skips unmatched foreign local-namespace entries without staging preferences when stageUnmatchedBooks is false', async () => {
    vi.resetModules();
    const database = await import('./database');

    await database.saveServer({
      ...testServer,
      id: 'primary',
      credentialRef: 'cred_primary',
    });
    const activeBook = createTestBook({
      id: 'primary:1:10:100',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 10,
      fileId: 100,
      title: 'Active Book',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
    });
    const retainedBook = createTestBook({
      id: 'primary:2:20:200',
      serverId: 'primary',
      seriesId: 2,
      chapterId: 20,
      fileId: 200,
      title: 'Retained Offline Book',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      downloadPath: 'books/retained.epub',
      downloadStatus: 'available',
    });
    await database.reconcileBooks('primary', [activeBook, retainedBook]);
    // Mark retainedBook remoteAvailable = 0 on next reconcile, then clear download_path so hasLocalData is initially false
    await database.reconcileBooks('primary', [activeBook]);
    native
      .database!.prepare(
        "UPDATE books SET download_path = NULL, download_status = 'none' WHERE id = ?",
      )
      .run(retainedBook.id);

    const initialBooks = await database.getBooks('primary');
    expect(initialBooks.find((item) => item.id === retainedBook.id)).toMatchObject({
      remoteAvailable: false,
      hasLocalData: false,
    });

    const foreignBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server_1755555555555:88:880:990',
            title: 'Retained Offline Book',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            bookmarks: [
              {
                id: 'bm-retained',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.25,
                label: 'Cross-server bookmark',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-retained',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Cross-server highlight',
                note: 'Restored on matching retained book',
                createdAt: '2026-10-10T00:00:00.000Z',
              },
            ],
          },
          {
            bookId: 'primary:999:888:777',
            title: 'Unmatched Foreign Primary Book',
            author: 'Different Author',
            series: null,
            bookmarks: [
              {
                id: 'bm-unmatched-primary',
                cfi: 'epubcfi(/6/8!/4/2)',
                href: 'chapter-2.xhtml',
                percentage: 0.5,
                label: 'Should not stage',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
          {
            bookId: 'server_1755555555555:555:444',
            title: 'Unmatched Foreign Rotated Book',
            author: 'Different Author',
            series: null,
            bookmarks: [
              {
                id: 'bm-unmatched-rotated',
                cfi: 'epubcfi(/6/10!/4/2)',
                href: 'chapter-3.xhtml',
                percentage: 0.7,
                label: 'Should not stage either',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'd'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(
      foreignBackup,
      'primary',
      () => true,
      { stageUnmatchedBooks: false },
    );
    expect(outcome).toEqual({
      matchedBookCount: 1,
      stagedBookCount: 0,
      skippedBookCount: 2,
    });

    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(native.database!.prepare('SELECT book_id, note FROM annotations').all()).toEqual([
      { book_id: retainedBook.id, note: 'Restored on matching retained book' },
    ]);
    expect(native.database!.prepare('SELECT book_id, label FROM bookmarks').all()).toEqual([
      { book_id: retainedBook.id, label: 'Cross-server bookmark' },
    ]);

    const notePrefs = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(notePrefs.has(bookmarksPreferenceKey(retainedBook.id))).toBe(true);
    expect(notePrefs.has(bookmarksPreferenceKey('primary:999:888:777'))).toBe(false);
    expect(notePrefs.has(bookmarksPreferenceKey('primary:555:444'))).toBe(false);

    const refreshedBooks = await database.getBooks('primary');
    expect(refreshedBooks.find((item) => item.id === retainedBook.id)).toMatchObject({
      remoteAvailable: false,
      hasLocalData: true,
    });
  });

  it('upserts newer v4 reading_state rows in SQLite without overwriting newer local rows or queueing syncProgress:false uploads', async () => {
    vi.resetModules();
    const database = await import('./database');

    await database.saveServer({ ...testServer, id: 'primary', credentialRef: 'cred_primary' });

    const unsyncedMultiFile = createTestBook({
      id: 'primary:50:500:101',
      serverId: 'primary',
      seriesId: 50,
      chapterId: 500,
      fileId: 101,
      title: 'Omnibus Box - Part 1.epub',
      author: 'Omnibus Author',
      series: 'Omnibus Collection',
      fileName: 'Omnibus Box - Part 1.epub',
      multiFileChapter: true,
      syncProgress: false,
    });
    const newerLocalBook = createTestBook({
      id: 'primary:60:600',
      serverId: 'primary',
      seriesId: 60,
      chapterId: 600,
      fileId: 102,
      title: 'Newer Local Book',
      author: 'Local Author',
      series: null,
    });
    await database.reconcileBooks('primary', [unsyncedMultiFile, newerLocalBook]);
    await database.saveLocalProgress(
      newerLocalBook,
      'epubcfi(/6/30!/4/2)',
      '/body/p[30]',
      0.9,
      15,
      'Chapter 15',
    );

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: unsyncedMultiFile.id,
            title: unsyncedMultiFile.title,
            author: unsyncedMultiFile.author,
            series: unsyncedMultiFile.series,
            fileName: unsyncedMultiFile.fileName ?? null,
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
            bookId: newerLocalBook.id,
            title: newerLocalBook.title,
            author: newerLocalBook.author,
            series: newerLocalBook.series,
            readingState: {
              cfi: 'epubcfi(/6/4!/4/2)',
              xpath: '/body/p[2]',
              percentage: 0.12,
              chapterLabel: 'Chapter 1',
              localUpdatedAt: '2020-01-01T00:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
        ],
        'c'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(
      backup,
      'primary',
      () => true,
      { includeSummary: true },
    );
    expect(outcome.matchedBookCount).toBe(2);
    expect(outcome.restoredPositionCount).toBe(1);
    expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 18 });
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const states = await database.getReadingStatesForServer('primary');
    expect(states.get(unsyncedMultiFile.id)).toMatchObject({
      cfi: 'epubcfi(/6/14!/4/2/1:0)',
      xpath: '/body/p[7]',
      percentage: 0.68,
      chapterLabel: 'Chapter 7',
      localUpdatedAt: '2026-11-10T12:00:00.000Z',
      pendingSync: false,
    });
    expect(states.get(newerLocalBook.id)?.percentage).toBe(0.9);
    const queuedForUnsynced = native
      .database!.prepare('SELECT * FROM sync_queue WHERE book_id = ?')
      .all(unsyncedMultiFile.id);
    expect(queuedForUnsynced).toEqual([]);
  });

  it('stages :offline backup entries in staged_reading_notes and promotes them into bookmarks and annotations on reconcileBooks with PRAGMA foreign_keys = ON', async () => {
    vi.resetModules();
    const database = await import('./database');
    await database.saveServer(testServer);

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500:offline',
            title: 'Displaced Offline Novel',
            author: 'Octavia E. Butler',
            series: 'Patternist',
            chapterKey: 'isbn:9780446676106',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-offline-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'ch1.xhtml',
                percentage: 0.25,
                label: 'Offline bookmark',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-offline-1',
                cfi: 'epubcfi(/6/6!/4/2)',
                excerpt: 'All that you touch you change.',
                note: 'Offline highlight note',
                createdAt: '2026-10-10T00:00:00.000Z',
              },
            ],
          },
        ],
        'd'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, testServer.id);
    expect(outcome).toEqual({
      matchedBookCount: 0,
      stagedBookCount: 1,
      skippedBookCount: 0,
    });

    const prefRows = native.database!.prepare('SELECT key FROM preferences').all() as Array<{
      key: string;
    }>;
    expect(prefRows.filter((row) => /:(?:offline|staged)/.test(row.key))).toEqual([]);

    const stagedBefore = native
      .database!.prepare('SELECT staged_id, source_book_id, title FROM staged_reading_notes')
      .all();
    expect(stagedBefore).toHaveLength(1);
    expect(stagedBefore[0]).toMatchObject({
      source_book_id: 'server:10:20:500:offline',
      title: 'Displaced Offline Novel',
    });

    const liveBook = createTestBook({
      id: 'server:10:20:500',
      serverId: testServer.id,
      libraryId: 1,
      seriesId: 10,
      volumeId: 1,
      chapterId: 20,
      fileId: 500,
      title: 'Displaced Offline Novel',
      author: 'Octavia E. Butler',
      series: 'Patternist',
      chapterKey: 'isbn:9780446676106',
    });
    await database.reconcileBooks(testServer.id, [liveBook]);

    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    expect(native.database!.prepare('SELECT book_id, label FROM bookmarks').all()).toEqual([
      { book_id: 'server:10:20:500', label: 'Offline bookmark' },
    ]);
    expect(native.database!.prepare('SELECT book_id, note FROM annotations').all()).toEqual([
      { book_id: 'server:10:20:500', note: 'Offline highlight note' },
    ]);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('creates two independent staged_reading_notes rows for colliding-coordinate restores of distinct books and promotes without cross-contamination', async () => {
    vi.resetModules();
    const database = await import('./database');
    await database.saveServer(testServer);

    const backupA = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Alpha',
            author: 'Author Alpha',
            series: 'Series Alpha',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-alpha',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'a.xhtml',
                percentage: 0.1,
                label: 'Alpha bookmark',
                savedAt: '2026-10-01T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-alpha',
                cfi: 'epubcfi(/6/2!/4/4)',
                excerpt: 'Alpha excerpt',
                note: 'Alpha note',
                createdAt: '2026-10-01T00:00:00.000Z',
              },
            ],
          },
        ],
        'e'.repeat(64),
      ),
    );
    const backupB = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Beta',
            author: 'Author Beta',
            series: 'Series Beta',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-beta',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'b.xhtml',
                percentage: 0.2,
                label: 'Beta bookmark',
                savedAt: '2026-10-02T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-beta',
                cfi: 'epubcfi(/6/4!/4/4)',
                excerpt: 'Beta excerpt',
                note: 'Beta note',
                createdAt: '2026-10-02T00:00:00.000Z',
              },
            ],
          },
        ],
        'e'.repeat(64),
      ),
    );

    await database.restoreReadingNotesBackupForCatalog(backupA, testServer.id);
    await database.restoreReadingNotesBackupForCatalog(backupB, testServer.id);

    const stagedRows = native
      .database!.prepare('SELECT staged_id, source_book_id, title FROM staged_reading_notes')
      .all() as Array<{ staged_id: string; source_book_id: string; title: string }>;
    expect(stagedRows).toHaveLength(2);
    expect(new Set(stagedRows.map((row) => row.staged_id)).size).toBe(2);
    expect(stagedRows.map((row) => row.title).sort()).toEqual(['Book Alpha', 'Book Beta']);

    // Re-restoring Book Alpha with an additional bookmark merges into Book Alpha's row only
    const backupA2 = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Alpha',
            author: 'Author Alpha',
            series: 'Series Alpha',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-alpha-2',
                cfi: 'epubcfi(/6/6!/4/2)',
                href: 'a2.xhtml',
                percentage: 0.3,
                label: 'Alpha bookmark 2',
                savedAt: '2026-10-03T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'e'.repeat(64),
      ),
    );
    await database.restoreReadingNotesBackupForCatalog(backupA2, testServer.id);
    expect(
      native.database!.prepare('SELECT COUNT(*) AS count FROM staged_reading_notes').get(),
    ).toEqual({ count: 2 });

    const liveAlpha = createTestBook({
      id: 'server:10:20:500',
      serverId: testServer.id,
      seriesId: 10,
      chapterId: 20,
      fileId: 500,
      title: 'Book Alpha',
      author: 'Author Alpha',
      series: 'Series Alpha',
    });
    const liveBeta = createTestBook({
      id: 'server:99:199:599',
      serverId: testServer.id,
      seriesId: 99,
      chapterId: 199,
      fileId: 599,
      title: 'Book Beta',
      author: 'Author Beta',
      series: 'Series Beta',
    });
    await database.reconcileBooks(testServer.id, [liveAlpha, liveBeta]);

    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    const bookmarks = native
      .database!.prepare('SELECT book_id, label FROM bookmarks ORDER BY book_id, label')
      .all();
    expect(bookmarks).toEqual([
      { book_id: 'server:10:20:500', label: 'Alpha bookmark' },
      { book_id: 'server:10:20:500', label: 'Alpha bookmark 2' },
      { book_id: 'server:99:199:599', label: 'Beta bookmark' },
    ]);
    const annotations = native
      .database!.prepare('SELECT book_id, note FROM annotations ORDER BY book_id')
      .all();
    expect(annotations).toEqual([
      { book_id: 'server:10:20:500', note: 'Alpha note' },
      { book_id: 'server:99:199:599', note: 'Beta note' },
    ]);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
