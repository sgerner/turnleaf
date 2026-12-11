// @vitest-environment node

import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from './database';
import {
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import {
  migrations,
  V10_MIGRATION_VERSION,
  V16_MIGRATION_VERSION,
  V20_MIGRATION_VERSION,
} from './schema';

const activeServerId = 'srv_active';
const activeBookId = `${activeServerId}:82:1406`;
const timestamp = '2026-01-05T00:00:00.000Z';

let activeDb: DatabaseSync | null = null;

afterEach(() => {
  activeDb?.close();
  activeDb = null;
});

function createPopulatedV10Database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  activeDb = db;
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of migrations) {
    if (migration.version > V10_MIGRATION_VERSION) break;
    db.exec(migration.statements);
    db.exec(`PRAGMA user_version = ${migration.version};`);
  }
  db.prepare(
    `INSERT INTO server_config
    (id, display_name, base_url, credential_ref, last_connected_at)
    VALUES (?, ?, ?, ?, ?)`,
  ).run(activeServerId, 'Active', 'https://active.example', 'credential', timestamp);
  db.prepare(
    `INSERT INTO books
    (id, server_id, library_id, series_id, volume_id, chapter_id, title, format,
     metadata_refreshed_at)
    VALUES (?, ?, 1, 82, 188, 1406, 'Vol 3', 'epub', ?)`,
  ).run(activeBookId, activeServerId, timestamp);
  return db;
}

function putPreference(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
    key,
    typeof value === 'string' ? value : JSON.stringify(value),
    timestamp,
  );
}

function currentVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

describe('SQLite v10 to v11 study-record migration', () => {
  it('copies active legacy study records atomically, retains source preferences, and is idempotent', async () => {
    const db = createPopulatedV10Database();
    putPreference(db, `readerAnnotations:${activeBookId}`, [
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/4!/4/2)',
        excerpt: 'A selected passage',
        note: 'Margin note',
        createdAt: timestamp,
        href: 'chapter-3.xhtml',
        chapter: 'Chapter 3',
        percentage: 0.42,
      },
    ]);
    putPreference(db, `readerBookmarks:${activeBookId}`, [
      {
        id: 'bm-1',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'chapter-2.xhtml',
        percentage: 0.25,
        label: 'Chapter 2',
        savedAt: timestamp,
      },
    ]);
    putPreference(db, `readerHistory:${activeBookId}`, [
      {
        id: 'hist-1',
        cfi: 'epubcfi(/6/6!/4/2)',
        href: 'chapter-4.xhtml',
        percentage: 0.6,
        label: 'Chapter 4',
        savedAt: timestamp,
      },
    ]);
    putPreference(db, 'libraryAuthor', 'Ursula Le Guin');
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(
      db
        .prepare('SELECT id, book_id, href, percentage, chapter_title, sync_state FROM annotations')
        .all(),
    ).toEqual([
      {
        id: `${activeBookId}:ann-1`,
        book_id: activeBookId,
        href: 'chapter-3.xhtml',
        percentage: 0.42,
        chapter_title: 'Chapter 3',
        sync_state: 'pending_create',
      },
    ]);
    expect(db.prepare('SELECT id, book_id, cfi, label, sync_state FROM bookmarks').all()).toEqual([
      {
        id: `${activeBookId}:bm-1`,
        book_id: activeBookId,
        cfi: 'epubcfi(/6/2!/4/2)',
        label: 'Chapter 2',
        sync_state: 'pending_create',
      },
    ]);
    expect(db.prepare('SELECT book_id, id, href, percentage FROM reading_history').all()).toEqual([
      { book_id: activeBookId, id: 'hist-1', href: 'chapter-4.xhtml', percentage: 0.6 },
    ]);
    expect(db.prepare('SELECT key, value FROM preferences ORDER BY key').all()).toEqual([
      { key: 'libraryAuthor', value: 'Ursula Le Guin' },
      { key: `readerAnnotations:${activeBookId}`, value: expect.any(String) },
      { key: `readerBookmarks:${activeBookId}`, value: expect.any(String) },
      { key: `readerHistory:${activeBookId}`, value: expect.any(String) },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    await migrateDatabase(adapter);
    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS count FROM annotations').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM bookmarks').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM reading_history').get()).toEqual({ count: 1 });
  });

  it('preserves malformed, mixed, and unmatched legacy entries', async () => {
    const db = createPopulatedV10Database();
    const validBookmark = {
      id: 'bm-1',
      cfi: 'epubcfi(/6/2!/4/2)',
      href: 'chapter-2.xhtml',
      percentage: 0.25,
      label: 'Chapter 2',
      savedAt: timestamp,
    };
    putPreference(db, `readerAnnotations:${activeBookId}`, '[not-json');
    putPreference(db, `readerBookmarks:${activeBookId}`, [validBookmark, { id: 'bad-entry' }]);
    putPreference(db, `readerHistory:${activeServerId}:82:999`, [
      { ...validBookmark, id: 'unmatched-history' },
    ]);
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS count FROM annotations').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM bookmarks').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM reading_history').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT key FROM preferences ORDER BY key').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
      { key: `readerBookmarks:${activeBookId}` },
      { key: `readerHistory:${activeServerId}:82:999` },
    ]);
  });

  it('preserves all legacy entries when there are no active books', async () => {
    const db = createPopulatedV10Database();
    putPreference(db, `readerAnnotations:${activeBookId}`, [
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Passage',
        note: '',
        createdAt: timestamp,
      },
    ]);
    db.exec('DELETE FROM books; DELETE FROM server_config;');
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS count FROM annotations').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT key FROM preferences ORDER BY key').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
    ]);
  });

  it('migrates only the most recently active server and leaves the other server keys intact', async () => {
    const db = createPopulatedV10Database();
    const newerServerId = 'srv_newer';
    const newerBookId = `${newerServerId}:82:1406`;
    db.prepare(
      `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, last_connected_at)
      VALUES (?, ?, ?, ?, ?)`,
    ).run(
      newerServerId,
      'Newer',
      'https://newer.example',
      'newer-credential',
      '2026-01-06T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO books
      (id, server_id, library_id, series_id, volume_id, chapter_id, title, format,
       metadata_refreshed_at)
      VALUES (?, ?, 1, 82, 188, 1406, 'Vol 3', 'epub', ?)`,
    ).run(newerBookId, newerServerId, timestamp);
    putPreference(db, `readerAnnotations:${activeBookId}`, [
      {
        id: 'inactive-ann',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Keep for the inactive server',
        note: '',
        createdAt: timestamp,
      },
    ]);
    putPreference(db, `readerAnnotations:${newerBookId}`, [
      {
        id: 'active-ann',
        cfi: 'epubcfi(/6/4!/4/2)',
        excerpt: 'Migrate for the active server',
        note: '',
        createdAt: timestamp,
      },
    ]);
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(db.prepare('SELECT id, book_id FROM annotations').all()).toEqual([
      { id: `${newerBookId}:active-ann`, book_id: newerBookId },
    ]);
    expect(db.prepare('SELECT key FROM preferences ORDER BY key').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
      { key: `readerAnnotations:${newerBookId}` },
    ]);
  });

  it('deduplicates repeated record IDs deterministically and retains valid empty arrays', async () => {
    const db = createPopulatedV10Database();
    const emptyBookId = `${activeServerId}:82:1407`;
    db.prepare(
      `INSERT INTO books
      (id, server_id, library_id, series_id, volume_id, chapter_id, title, format,
       metadata_refreshed_at)
      VALUES (?, ?, 1, 82, 188, 1407, 'Vol 4', 'epub', ?)`,
    ).run(emptyBookId, activeServerId, timestamp);
    putPreference(db, `readerAnnotations:${activeBookId}`, [
      {
        id: 'ann-duplicate',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'First occurrence',
        note: '',
        createdAt: timestamp,
      },
      {
        id: 'ann-duplicate',
        cfi: 'epubcfi(/6/4!/4/2)',
        excerpt: 'Later duplicate',
        note: 'Ignored',
        createdAt: '2026-01-06T00:00:00.000Z',
      },
    ]);
    putPreference(db, `readerBookmarks:${activeBookId}`, [
      {
        id: 'bookmark-duplicate',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'first.xhtml',
        percentage: 0.2,
        label: 'First bookmark',
        savedAt: timestamp,
      },
      {
        id: 'bookmark-duplicate',
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'later.xhtml',
        percentage: 0.4,
        label: 'Later bookmark',
        savedAt: '2026-01-06T00:00:00.000Z',
      },
    ]);
    putPreference(db, `readerHistory:${activeBookId}`, [
      {
        id: 'history-duplicate',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'first.xhtml',
        percentage: 0.2,
        label: 'First history entry',
        savedAt: timestamp,
      },
      {
        id: 'history-duplicate',
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'later.xhtml',
        percentage: 0.4,
        label: 'Later history entry',
        savedAt: '2026-01-06T00:00:00.000Z',
      },
    ]);
    for (const prefix of ['readerAnnotations', 'readerBookmarks', 'readerHistory']) {
      putPreference(db, `${prefix}:${emptyBookId}`, []);
    }
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(db.prepare('SELECT id, excerpt FROM annotations').all()).toEqual([
      { id: `${activeBookId}:ann-duplicate`, excerpt: 'First occurrence' },
    ]);
    expect(db.prepare('SELECT id, href, label FROM bookmarks').all()).toEqual([
      { id: `${activeBookId}:bookmark-duplicate`, href: 'first.xhtml', label: 'First bookmark' },
    ]);
    expect(db.prepare('SELECT id, href, label FROM reading_history').all()).toEqual([
      { id: 'history-duplicate', href: 'first.xhtml', label: 'First history entry' },
    ]);
    expect(db.prepare('SELECT key FROM preferences ORDER BY key').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
      { key: `readerAnnotations:${emptyBookId}` },
      { key: `readerBookmarks:${activeBookId}` },
      { key: `readerBookmarks:${emptyBookId}` },
      { key: `readerHistory:${activeBookId}` },
      { key: `readerHistory:${emptyBookId}` },
    ]);
  });

  it('rolls back schema, copy, and version on failure, then retries cleanly', async () => {
    const db = createPopulatedV10Database();
    putPreference(db, `readerAnnotations:${activeBookId}`, [
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Passage',
        note: '',
        createdAt: timestamp,
      },
    ]);
    const state: SqliteTestConnectionState = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failStatementMatching: 'PRAGMA user_version',
    };
    const adapter = createSqliteTestAdapter(state);

    await expect(migrateDatabase(adapter)).rejects.toThrow(/PRAGMA user_version/);
    expect(currentVersion(db)).toBe(V10_MIGRATION_VERSION);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='annotations'").all(),
    ).toEqual([]);
    expect(db.prepare('SELECT key FROM preferences').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
    ]);

    await migrateDatabase(adapter);
    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS count FROM annotations').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT key FROM preferences').all()).toEqual([
      { key: `readerAnnotations:${activeBookId}` },
    ]);
  });
});

describe('SQLite v16 to v17 bookmark metadata migration', () => {
  it('adds chapter_title and excerpt columns while preserving existing bookmarks and custom names', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    db.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations) {
      if (migration.version > V16_MIGRATION_VERSION) break;
      db.exec(migration.statements);
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }
    db.prepare(
      `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, last_connected_at)
      VALUES (?, ?, ?, ?, ?)`,
    ).run(activeServerId, 'Active', 'https://active.example', 'credential', timestamp);
    db.prepare(
      `INSERT INTO books
      (id, server_id, library_id, series_id, volume_id, chapter_id, title, format,
       metadata_refreshed_at)
      VALUES (?, ?, 1, 82, 188, 1406, 'Vol 3', 'epub', ?)`,
    ).run(activeBookId, activeServerId, timestamp);
    db.prepare(
      `INSERT INTO bookmarks
      (id, book_id, cfi, href, percentage, label, excerpt, saved_at, updated_at, sync_state, sync_revision, attempt_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_create', 1, 0)`,
    ).run(
      `${activeBookId}:bm-custom`,
      activeBookId,
      'epubcfi(/6/4!/4/2)',
      'Text/ch02.xhtml',
      0.34,
      'Key quote about the storm',
      '',
      timestamp,
      timestamp,
    );
    db.prepare(
      `INSERT INTO reading_history
      (book_id, id, cfi, href, percentage, label, saved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      activeBookId,
      'hist-1',
      'epubcfi(/6/6!/4/2)',
      'Text/ch03.xhtml',
      0.52,
      '52% · Text/ch03.xhtml',
      timestamp,
    );

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    const bookmarkCols = (
      db.prepare("PRAGMA table_info('bookmarks')").all() as Array<{ name: string }>
    ).map((col) => col.name);
    const historyCols = (
      db.prepare("PRAGMA table_info('reading_history')").all() as Array<{ name: string }>
    ).map((col) => col.name);
    expect(bookmarkCols).toContain('chapter_title');
    expect(historyCols).toContain('chapter_title');
    expect(historyCols).toContain('excerpt');

    expect(
      db
        .prepare('SELECT id, label, chapter_title, excerpt FROM bookmarks WHERE book_id=?')
        .all(activeBookId),
    ).toEqual([
      {
        id: `${activeBookId}:bm-custom`,
        label: 'Key quote about the storm',
        chapter_title: null,
        excerpt: '',
      },
    ]);
    expect(
      db
        .prepare('SELECT id, label, chapter_title, excerpt FROM reading_history WHERE book_id=?')
        .all(activeBookId),
    ).toEqual([
      {
        id: 'hist-1',
        label: '52% · Text/ch03.xhtml',
        chapter_title: null,
        excerpt: null,
      },
    ]);

    // Idempotent re-run
    await migrateDatabase(adapter);
    expect(currentVersion(db)).toBe(V20_MIGRATION_VERSION);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
