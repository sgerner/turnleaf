import {
  deserializeSenses,
  serializeSenses,
  type DictionaryEntryRow,
  type DictionaryHeader,
  type InstalledDictionary,
} from './dictionary-format';

/**
 * Writes one dictionary import; nothing is visible to lookups until `commit`,
 * and the installed dictionary stays in place until then (and after `abort`).
 */
export interface DictionaryImportSink {
  add(rows: readonly DictionaryEntryRow[]): Promise<void>;
  commit(entries: number): Promise<InstalledDictionary>;
  abort(): Promise<void>;
}

/**
 * The downloaded dictionary lives in its own store, separate from the app
 * database: SQLite on native platforms, IndexedDB in the browser preview.
 */
export interface DictionaryStore {
  info(): Promise<InstalledDictionary | null>;
  lookup(word: string): Promise<DictionaryEntryRow[]>;
  beginImport(header: DictionaryHeader): Promise<DictionaryImportSink>;
  remove(): Promise<void>;
}

/** Minimal SQL surface; implemented by the native plugin and by node:sqlite in tests. */
export interface DictionarySqlBackend {
  /** Runs `operation` with an open connection and closes it afterwards. */
  withConnection<T>(operation: (db: DictionarySqlConnection) => Promise<T>): Promise<T>;
  deleteDatabase(): Promise<void>;
}

export interface DictionarySqlConnection {
  execute(statements: string): Promise<void>;
  /** Runs the batch in one transaction. */
  runBatch(statements: ReadonlyArray<{ statement: string; values: unknown[] }>): Promise<void>;
  query(statement: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
}

const META_KEY = 'dictionary';
const MAX_LOOKUP_ROWS = 16;

/** Holds a replacement import until it is committed. */
const STAGING_TABLE = 'dictionary_entries_import';

function createEntriesTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  word TEXT NOT NULL,
  pos TEXT NOT NULL,
  senses TEXT NOT NULL
);`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dictionary_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
${createEntriesTable('dictionary_entries')}
CREATE INDEX IF NOT EXISTS dictionary_entries_word ON dictionary_entries (word);
`;

function parseInstalled(value: unknown): InstalledDictionary | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value) as Partial<InstalledDictionary>;
    if (
      typeof parsed.name !== 'string' ||
      typeof parsed.license !== 'string' ||
      typeof parsed.attribution !== 'string' ||
      typeof parsed.entries !== 'number' ||
      typeof parsed.installedAt !== 'string'
    ) {
      return null;
    }
    return {
      name: parsed.name,
      language: typeof parsed.language === 'string' ? parsed.language : 'en',
      license: parsed.license,
      attribution: parsed.attribution,
      ...(typeof parsed.sourceUrl === 'string' ? { sourceUrl: parsed.sourceUrl } : {}),
      entries: parsed.entries,
      installedAt: parsed.installedAt,
    };
  } catch {
    return null;
  }
}

export function createSqlDictionaryStore(backend: DictionarySqlBackend): DictionaryStore {
  return {
    info: () =>
      backend.withConnection(async (db) => {
        await db.execute(SCHEMA);
        const rows = await db.query('SELECT value FROM dictionary_meta WHERE key = ?', [META_KEY]);
        return parseInstalled(rows[0]?.value);
      }),

    lookup: (word) =>
      backend.withConnection(async (db) => {
        await db.execute(SCHEMA);
        const installed = await db.query('SELECT 1 AS ok FROM dictionary_meta WHERE key = ?', [
          META_KEY,
        ]);
        if (installed.length === 0) return [];
        const rows = await db.query(
          `SELECT word, pos, senses FROM dictionary_entries WHERE word = ? ORDER BY rowid LIMIT ${MAX_LOOKUP_ROWS}`,
          [word],
        );
        return rows.map((row) => ({
          word: String(row.word),
          partOfSpeech: String(row.pos ?? ''),
          senses: deserializeSenses(String(row.senses ?? '[]')),
        }));
      }),

    async beginImport(header) {
      // A replace import keeps the connection open for its whole duration.
      let finish: (() => void) | null = null;
      let connection: DictionarySqlConnection | null = null;
      const opened = new Promise<DictionarySqlConnection>((resolveOpened, rejectOpened) => {
        void backend
          .withConnection(
            (db) =>
              new Promise<void>((resolveDone) => {
                connection = db;
                finish = resolveDone;
                resolveOpened(db);
              }),
          )
          .catch(rejectOpened);
      });
      const db = await opened;
      const close = () => {
        connection = null;
        finish?.();
        finish = null;
      };
      try {
        // The new copy is staged in its own table, so the installed dictionary keeps working
        // (and survives a failed or cancelled import) until `commit` swaps it in.
        await db.execute(SCHEMA);
        await db.execute(
          `DROP TABLE IF EXISTS ${STAGING_TABLE}; ${createEntriesTable(STAGING_TABLE)}`,
        );
      } catch (error) {
        close();
        throw error;
      }
      return {
        async add(rows) {
          if (!connection || rows.length === 0) return;
          await connection.runBatch(
            rows.map((row) => ({
              statement: `INSERT INTO ${STAGING_TABLE} (word, pos, senses) VALUES (?, ?, ?)`,
              values: [row.word, row.partOfSpeech, serializeSenses(row.senses)],
            })),
          );
        },
        async commit(entries) {
          if (!connection) throw new Error('Dictionary import is closed.');
          const installed: InstalledDictionary = {
            ...header,
            entries,
            installedAt: new Date().toISOString(),
          };
          try {
            await connection.runBatch([
              { statement: 'DROP TABLE IF EXISTS dictionary_entries', values: [] },
              {
                statement: `ALTER TABLE ${STAGING_TABLE} RENAME TO dictionary_entries`,
                values: [],
              },
              {
                statement:
                  'CREATE INDEX IF NOT EXISTS dictionary_entries_word ON dictionary_entries (word)',
                values: [],
              },
              {
                statement: 'INSERT OR REPLACE INTO dictionary_meta (key, value) VALUES (?, ?)',
                values: [META_KEY, JSON.stringify(installed)],
              },
            ]);
          } finally {
            close();
          }
          return installed;
        },
        async abort() {
          try {
            await connection?.execute(`DROP TABLE IF EXISTS ${STAGING_TABLE};`);
          } catch {
            // A leftover staging table is dropped by the next import.
          } finally {
            close();
          }
        },
      };
    },

    remove: () => backend.deleteDatabase(),
  };
}
