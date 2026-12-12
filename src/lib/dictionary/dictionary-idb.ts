import type {
  DictionaryEntryRow,
  DictionaryHeader,
  InstalledDictionary,
} from './dictionary-format';
import type { DictionaryImportSink, DictionaryStore } from './dictionary-store';

/** Browser-preview dictionary store; native builds use the separate SQLite file. */
const DB_NAME = 'turnleaf-dictionary';
const DB_VERSION = 2;
/**
 * Two entry stores take turns: an import fills the inactive one and the meta
 * record switches over on commit, so a failed or cancelled replacement never
 * touches the installed dictionary.
 */
const ENTRY_STORES = ['entries', 'entries-b'] as const;
type EntryStoreName = (typeof ENTRY_STORES)[number];
const META = 'meta';
const META_KEY = 'dictionary';
const MAX_LOOKUP_ROWS = 16;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed.'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ENTRY_STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { autoIncrement: true }).createIndex('word', 'word');
        }
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed.'));
  });
}

export function createIdbDictionaryStore(factory: IDBFactory = indexedDB): DictionaryStore {
  async function withDb<T>(operation: (db: IDBDatabase) => Promise<T>): Promise<T> {
    const db = await openDb(factory);
    try {
      return await operation(db);
    } finally {
      db.close();
    }
  }

  /** The meta record also names the entry store that holds the installed copy. */
  type StoredMeta = InstalledDictionary & { entryStore?: EntryStoreName };

  async function readMeta(
    db: IDBDatabase,
  ): Promise<{ installed: InstalledDictionary; entryStore: EntryStoreName } | null> {
    const tx = db.transaction(META, 'readonly');
    const value = (await request(tx.objectStore(META).get(META_KEY))) as StoredMeta | undefined;
    if (!value || typeof value.name !== 'string') return null;
    const { entryStore, ...installed } = value;
    return { installed, entryStore: entryStore === 'entries-b' ? 'entries-b' : 'entries' };
  }

  return {
    info: () => withDb(async (db) => (await readMeta(db))?.installed ?? null),

    lookup: (word) =>
      withDb(async (db) => {
        const meta = await readMeta(db);
        if (!meta) return [];
        const tx = db.transaction(meta.entryStore, 'readonly');
        const rows = (await request(
          tx.objectStore(meta.entryStore).index('word').getAll(word, MAX_LOOKUP_ROWS),
        )) as DictionaryEntryRow[];
        return rows;
      }),

    async beginImport(header: DictionaryHeader): Promise<DictionaryImportSink> {
      const db = await openDb(factory);
      let open = true;
      let staging: EntryStoreName;
      const clearStaging = async () => {
        const tx = db.transaction(staging, 'readwrite');
        tx.objectStore(staging).clear();
        await transactionDone(tx);
      };
      try {
        const active = (await readMeta(db))?.entryStore ?? 'entries';
        staging = active === 'entries' ? 'entries-b' : 'entries';
        await clearStaging();
      } catch (error) {
        db.close();
        throw error;
      }
      const close = () => {
        if (open) db.close();
        open = false;
      };
      return {
        async add(rows) {
          if (!open || rows.length === 0) return;
          const tx = db.transaction(staging, 'readwrite');
          const store = tx.objectStore(staging);
          for (const row of rows) store.add(row);
          await transactionDone(tx);
        },
        async commit(entries) {
          if (!open) throw new Error('Dictionary import is closed.');
          const installed: InstalledDictionary = {
            ...header,
            entries,
            installedAt: new Date().toISOString(),
          };
          const previous = staging === 'entries' ? 'entries-b' : 'entries';
          try {
            // One transaction switches to the new copy and drops the old one.
            const tx = db.transaction([META, previous], 'readwrite');
            const meta: StoredMeta = { ...installed, entryStore: staging };
            tx.objectStore(META).put(meta, META_KEY);
            tx.objectStore(previous).clear();
            await transactionDone(tx);
          } finally {
            close();
          }
          return installed;
        },
        async abort() {
          try {
            if (open) await clearStaging();
          } catch {
            // The staged rows are cleared by the next import.
          } finally {
            close();
          }
        },
      };
    },

    remove: () =>
      new Promise<void>((resolve, reject) => {
        const req = factory.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error('IndexedDB delete failed.'));
        req.onblocked = () => resolve();
      }),
  };
}
