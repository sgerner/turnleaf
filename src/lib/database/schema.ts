export const V8_MIGRATION_VERSION = 8;
export const V9_MIGRATION_VERSION = 9;
export const V10_MIGRATION_VERSION = 10;
export const STUDY_STORAGE_MIGRATION_VERSION = 11;
export const V11_MIGRATION_VERSION = STUDY_STORAGE_MIGRATION_VERSION;
export const V12_MIGRATION_VERSION = 12;
export const SHELVES_MIGRATION_VERSION = V12_MIGRATION_VERSION;
export const V13_MIGRATION_VERSION = 13;
export const V14_MIGRATION_VERSION = 14;
export const V15_MIGRATION_VERSION = 15;
export const V16_MIGRATION_VERSION = 16;
export const SERIES_FINGERPRINTS_MIGRATION_VERSION = V16_MIGRATION_VERSION;
export const V17_MIGRATION_VERSION = 17;
export const BOOKMARK_METADATA_MIGRATION_VERSION = V17_MIGRATION_VERSION;
export const V18_MIGRATION_VERSION = 18;
export const SYNC_CONFLICT_HOLD_MIGRATION_VERSION = V18_MIGRATION_VERSION;
export const V19_MIGRATION_VERSION = 19;
export const STAGED_READING_NOTES_MIGRATION_VERSION = V19_MIGRATION_VERSION;
export const V20_MIGRATION_VERSION = 20;
export const STAGED_READING_STATE_MIGRATION_VERSION = V20_MIGRATION_VERSION;
export const V21_MIGRATION_VERSION = 21;
export const TAXONOMY_MIGRATION_VERSION = V21_MIGRATION_VERSION;

export const V8_BOOK_COLUMNS = [
  { name: 'remote_file_size', definition: 'INTEGER' },
  { name: 'downloaded_bytes', definition: 'INTEGER' },
  { name: 'downloaded_pages', definition: 'INTEGER' },
  { name: 'chapter_key', definition: 'TEXT' },
] as const;

export const V9_BOOK_COLUMNS = [
  { name: 'file_id', definition: 'INTEGER' },
  { name: 'file_name', definition: 'TEXT' },
  { name: 'chapter_epub_index', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'multi_file_chapter', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'sync_progress', definition: 'INTEGER NOT NULL DEFAULT 1' },
] as const;

export const BOOKS_SERVER_FILE_INDEX_NAME = 'books_server_file_idx';

export const BOOKS_SERVER_FILE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${BOOKS_SERVER_FILE_INDEX_NAME} ON books(server_id, file_id);`;

export const V10_BOOK_COLUMNS = [
  { name: 'sort_order', definition: 'REAL' },
  { name: 'min_number', definition: 'REAL' },
  { name: 'volume_number', definition: 'REAL' },
] as const;

export const DELETE_LEGACY_STUDY_PREFERENCES_SQL = `
  DELETE FROM preferences
    WHERE key LIKE 'readerAnnotations:%'
       OR key LIKE 'readerBookmarks:%'
       OR key LIKE 'readerHistory:%';
`;

export const V12_BOOK_COLUMNS = [{ name: 'writers_json', definition: 'TEXT' }] as const;

export const SHELVES_SERVER_KIND_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS shelves_server_kind_idx ON shelves(server_id, kind, sort_order);';

export const V13_SYNC_QUEUE_COLUMNS = [
  { name: 'last_error_key', definition: 'TEXT' },
  { name: 'last_error_params', definition: 'TEXT' },
] as const;

export const V14_BOOK_COLUMNS = [{ name: 'has_cover_image', definition: 'INTEGER' }] as const;

export const V15_READING_STATE_COLUMNS = [{ name: 'local_synced_at', definition: 'TEXT' }] as const;

export const V17_BOOKMARK_COLUMNS = [{ name: 'chapter_title', definition: 'TEXT' }] as const;

export const V17_READING_HISTORY_COLUMNS = [
  { name: 'chapter_title', definition: 'TEXT' },
  { name: 'excerpt', definition: 'TEXT' },
] as const;

export const V18_SYNC_QUEUE_COLUMNS = [
  { name: 'conflict_hold', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'conflict_remote_json', definition: 'TEXT' },
  { name: 'conflict_baseline_page_num', definition: 'INTEGER' },
  { name: 'conflict_baseline_xpath', definition: 'TEXT' },
  { name: 'conflict_baseline_updated_at', definition: 'TEXT' },
] as const;

export const BOOKS_SERIES_SERVER_INDEX_NAME = 'books_series_server_idx';

export const BOOKS_SERIES_SERVER_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${BOOKS_SERIES_SERVER_INDEX_NAME} ON books(series_id, server_id, remote_available);`;

export const STAGED_READING_NOTES_SERVER_INDEX_NAME = 'staged_reading_notes_server_idx';

export const STAGED_READING_NOTES_SERVER_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${STAGED_READING_NOTES_SERVER_INDEX_NAME} ON staged_reading_notes(server_id, updated_at);`;

export const V20_STAGED_READING_NOTES_COLUMNS = [
  { name: 'reading_state_json', definition: 'TEXT' },
] as const;

export const V21_BOOK_COLUMNS = [
  { name: 'genres_json', definition: 'TEXT' },
  { name: 'tags_json', definition: 'TEXT' },
  { name: 'taxonomy_synced', definition: 'INTEGER NOT NULL DEFAULT 0' },
] as const;

export const migrations = [
  {
    version: 1,
    statements: `
      CREATE TABLE IF NOT EXISTS server_config (
        id TEXT PRIMARY KEY NOT NULL,
        display_name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        kavita_version TEXT,
        last_connected_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS books (
        id TEXT PRIMARY KEY NOT NULL,
        server_id TEXT NOT NULL,
        library_id INTEGER NOT NULL,
        series_id INTEGER NOT NULL,
        volume_id INTEGER NOT NULL,
        chapter_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        series TEXT,
        description_html TEXT,
        cover_path TEXT,
        format TEXT NOT NULL,
        metadata_refreshed_at TEXT NOT NULL,
        download_path TEXT,
        download_status TEXT NOT NULL DEFAULT 'none',
        file_size INTEGER,
        FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS reading_state (
        book_id TEXT PRIMARY KEY NOT NULL,
        cfi TEXT NOT NULL,
        kavita_xpath TEXT,
        percentage REAL NOT NULL,
        chapter_label TEXT,
        spine_href TEXT,
        local_updated_at TEXT NOT NULL,
        synced_local_updated_at TEXT,
        server_page_num INTEGER,
        server_xpath TEXT,
        server_updated_at TEXT,
        pending_sync INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sync_queue (
        book_id TEXT PRIMARY KEY NOT NULL,
        payload_json TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 2,
    statements: `
      ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN pages_read INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE books ADD COLUMN last_read_at TEXT;
    `,
  },
  {
    version: 3,
    statements: `
      CREATE TABLE preferences (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    statements: `
      ALTER TABLE books ADD COLUMN remote_available INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 5,
    statements: `
      CREATE INDEX IF NOT EXISTS books_server_title_idx ON books(server_id, title, id);
    `,
  },
  {
    version: 6,
    statements: `
      ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 7,
    statements: `
      ALTER TABLE reading_state ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0;
      UPDATE reading_state SET sync_revision=COALESCE(
        (SELECT revision FROM sync_queue WHERE sync_queue.book_id=reading_state.book_id), 0
      );
    `,
  },
  {
    version: V8_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
      ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
      ALTER TABLE books ADD COLUMN chapter_key TEXT;
    `,
  },
  {
    version: V9_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN file_name TEXT;
      ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
      ${BOOKS_SERVER_FILE_INDEX_SQL}
    `,
  },
  {
    version: V10_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      ALTER TABLE books ADD COLUMN volume_number REAL;
    `,
  },
  {
    version: STUDY_STORAGE_MIGRATION_VERSION,
    statements: `
      CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY NOT NULL,
        book_id TEXT NOT NULL,
        remote_id INTEGER,
        cfi TEXT NOT NULL DEFAULT '',
        xpath TEXT NOT NULL DEFAULT '',
        ending_xpath TEXT,
        page_number INTEGER NOT NULL DEFAULT 0,
        slot_index INTEGER NOT NULL DEFAULT 0,
        contains_spoiler INTEGER NOT NULL DEFAULT 0,
        context TEXT,
        chapter_title TEXT,
        href TEXT,
        percentage REAL,
        excerpt TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        remote_updated_at TEXT,
        sync_state TEXT NOT NULL DEFAULT 'synced',
        sync_revision INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_error TEXT,
        FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS annotations_book_created_idx
        ON annotations(book_id, created_at, id);
      CREATE INDEX IF NOT EXISTS annotations_sync_state_idx
        ON annotations(sync_state, book_id);

      CREATE TABLE IF NOT EXISTS bookmarks (
        id TEXT PRIMARY KEY NOT NULL,
        book_id TEXT NOT NULL,
        remote_id INTEGER,
        cfi TEXT NOT NULL DEFAULT '',
        xpath TEXT,
        href TEXT NOT NULL DEFAULT '',
        percentage REAL NOT NULL DEFAULT 0,
        page_number INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT '',
        remote_title TEXT,
        remote_page_number INTEGER,
        saved_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sync_state TEXT NOT NULL DEFAULT 'synced',
        sync_revision INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_error TEXT,
        FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS bookmarks_book_saved_idx
        ON bookmarks(book_id, saved_at DESC, id);
      CREATE INDEX IF NOT EXISTS bookmarks_sync_state_idx
        ON bookmarks(sync_state, book_id);

      CREATE TABLE IF NOT EXISTS reading_history (
        book_id TEXT NOT NULL,
        id TEXT NOT NULL,
        cfi TEXT NOT NULL,
        href TEXT NOT NULL,
        percentage REAL NOT NULL,
        label TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        PRIMARY KEY(book_id, id),
        FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS reading_history_book_saved_idx
        ON reading_history(book_id, saved_at DESC);

      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: V12_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN writers_json TEXT;

      CREATE TABLE IF NOT EXISTS server_libraries (
        server_id TEXT NOT NULL,
        library_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        library_type INTEGER NOT NULL DEFAULT 2,
        PRIMARY KEY(server_id, library_id),
        FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS shelves (
        id TEXT PRIMARY KEY NOT NULL,
        server_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        remote_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        promoted INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS shelf_items (
        shelf_id TEXT NOT NULL,
        item_order INTEGER NOT NULL,
        series_id INTEGER NOT NULL,
        chapter_id INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(shelf_id, item_order, series_id, chapter_id),
        FOREIGN KEY(shelf_id) REFERENCES shelves(id) ON DELETE CASCADE
      );

      ${SHELVES_SERVER_KIND_INDEX_SQL}
    `,
  },
  {
    version: V13_MIGRATION_VERSION,
    statements: `
      ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;
      ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;
    `,
  },
  {
    version: V14_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
    `,
  },
  {
    version: V15_MIGRATION_VERSION,
    statements: `
      ALTER TABLE reading_state ADD COLUMN local_synced_at TEXT;
      UPDATE reading_state SET local_synced_at=synced_local_updated_at
        WHERE local_synced_at IS NULL AND synced_local_updated_at IS NOT NULL;
    `,
  },
  {
    version: V16_MIGRATION_VERSION,
    statements: `
      CREATE TABLE IF NOT EXISTS series_fingerprints (
        server_id TEXT NOT NULL,
        series_id INTEGER NOT NULL,
        library_id INTEGER NOT NULL,
        name TEXT,
        format INTEGER NOT NULL,
        pages INTEGER NOT NULL DEFAULT 0,
        pages_read INTEGER,
        created TEXT NOT NULL DEFAULT '',
        latest_read_date TEXT NOT NULL DEFAULT '',
        last_chapter_added_utc TEXT NOT NULL DEFAULT '',
        cover_token TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (server_id, series_id),
        FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
      );

      ${BOOKS_SERIES_SERVER_INDEX_SQL}
    `,
  },
  {
    version: V17_MIGRATION_VERSION,
    statements: `
      ALTER TABLE bookmarks ADD COLUMN chapter_title TEXT;
      ALTER TABLE reading_history ADD COLUMN chapter_title TEXT;
      ALTER TABLE reading_history ADD COLUMN excerpt TEXT;
    `,
  },
  {
    version: V18_MIGRATION_VERSION,
    statements: `
      ALTER TABLE sync_queue ADD COLUMN conflict_hold INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sync_queue ADD COLUMN conflict_remote_json TEXT;
      ALTER TABLE sync_queue ADD COLUMN conflict_baseline_page_num INTEGER;
      ALTER TABLE sync_queue ADD COLUMN conflict_baseline_xpath TEXT;
      ALTER TABLE sync_queue ADD COLUMN conflict_baseline_updated_at TEXT;
    `,
  },
  {
    version: V19_MIGRATION_VERSION,
    statements: `
      CREATE TABLE IF NOT EXISTS staged_reading_notes (
        staged_id TEXT PRIMARY KEY NOT NULL,
        server_id TEXT NOT NULL,
        source_book_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        author TEXT,
        series TEXT,
        chapter_key TEXT,
        file_name TEXT,
        library_id INTEGER,
        series_id INTEGER,
        chapter_id INTEGER,
        file_id INTEGER,
        bookmarks_json TEXT NOT NULL DEFAULT '[]',
        annotations_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
      );

      ${STAGED_READING_NOTES_SERVER_INDEX_SQL}
    `,
  },
  {
    version: V20_MIGRATION_VERSION,
    statements: `
      ALTER TABLE staged_reading_notes ADD COLUMN reading_state_json TEXT;
    `,
  },
  {
    version: V21_MIGRATION_VERSION,
    statements: `
      ALTER TABLE books ADD COLUMN genres_json TEXT;
      ALTER TABLE books ADD COLUMN tags_json TEXT;
      ALTER TABLE books ADD COLUMN taxonomy_synced INTEGER NOT NULL DEFAULT 0;
    `,
  },
] as const;
