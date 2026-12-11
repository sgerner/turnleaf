import { CapacitorSQLite } from '@capacitor-community/sqlite';
import type { DictionarySqlBackend, DictionarySqlConnection } from './dictionary-store';

/**
 * A separate SQLite database file for the downloaded dictionary, so the app
 * database (and its backups, resets, and migrations) never carries it.
 *
 * Talks to the plugin directly instead of through `SQLiteConnection`, whose
 * connection-consistency check would close the app database's connection. The
 * connection is opened per operation and closed afterwards, so the app
 * database's own consistency check never finds a long-lived extra connection.
 */
export const DICTIONARY_DATABASE = 'turnleafDictionary';

type Plugin = Pick<
  typeof CapacitorSQLite,
  | 'createConnection'
  | 'closeConnection'
  | 'open'
  | 'close'
  | 'execute'
  | 'executeSet'
  | 'query'
  | 'deleteDatabase'
  | 'isDBExists'
>;

export function createNativeDictionaryBackend(
  plugin: Plugin = CapacitorSQLite,
): DictionarySqlBackend {
  const database = DICTIONARY_DATABASE;
  let queue: Promise<unknown> = Promise.resolve();

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  }

  async function openConnection(): Promise<void> {
    try {
      await plugin.createConnection({
        database,
        version: 1,
        encrypted: false,
        mode: 'no-encryption',
        readonly: false,
      });
    } catch {
      // A connection left behind by a reloaded web view: drop it and retry once.
      await plugin.closeConnection({ database, readonly: false }).catch(() => undefined);
      await plugin.createConnection({
        database,
        version: 1,
        encrypted: false,
        mode: 'no-encryption',
        readonly: false,
      });
    }
    await plugin.open({ database, readonly: false });
  }

  async function closeConnection(): Promise<void> {
    await plugin.close({ database, readonly: false }).catch(() => undefined);
    await plugin.closeConnection({ database, readonly: false }).catch(() => undefined);
  }

  const connection: DictionarySqlConnection = {
    async execute(statements) {
      await plugin.execute({ database, statements, transaction: true, readonly: false });
    },
    async runBatch(statements) {
      await plugin.executeSet({
        database,
        set: statements.map((item) => ({ statement: item.statement, values: [...item.values] })),
        transaction: true,
        readonly: false,
      });
    },
    async query(statement, values = []) {
      const result = await plugin.query({ database, statement, values, readonly: false });
      return (result.values ?? []) as Record<string, unknown>[];
    },
  };

  return {
    withConnection: (operation) =>
      serialize(async () => {
        await openConnection();
        try {
          return await operation(connection);
        } finally {
          await closeConnection();
        }
      }),
    deleteDatabase: () =>
      serialize(async () => {
        const exists = await plugin
          .isDBExists({ database, readonly: false })
          .then((result) => result.result === true)
          .catch(() => true);
        if (!exists) return;
        await openConnection();
        try {
          await plugin.deleteDatabase({ database, readonly: false });
        } finally {
          await plugin.closeConnection({ database, readonly: false }).catch(() => undefined);
        }
      }),
  };
}
