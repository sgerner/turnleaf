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
            // Book absent from SQLite `books` table — previously caused FOREIGN KEY constraint failed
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
        ],
        'b'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, rotatedId);
    expect(outcome).toEqual({
      matchedBookCount: 1,
      skippedBookCount: 1,
    });

    // Relational SQLite rows are committed for the matched book and absent for the missing book.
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

    // Reading back via getPreferencesByPrefix preserves updatedAt and readerNoteMeta.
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

    // Removing the server deletes relational study rows AND readerNoteMeta preferences.
    await database.removeServer(rotatedId);
    const afterRemove = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect([...afterRemove.keys()]).toEqual([]);
    const globalPrefs = await database.getPreferences(['librarySort']);
    expect(globalPrefs.get('librarySort')).toBe('title');
  });
});
