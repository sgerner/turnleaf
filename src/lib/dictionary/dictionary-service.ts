import { Capacitor } from '@capacitor/core';
import { getPreferences, setPreference } from '../database/database';
import {
  dictionaryKey,
  lookupCandidates,
  resultFromRows,
  type DictionaryResult,
  type InstalledDictionary,
} from './dictionary-format';
import { createSqlDictionaryStore, type DictionaryStore } from './dictionary-store';
import { DictionaryLookupError, lookupOnline } from './online-dictionary';
import {
  DICTIONARY_SETTINGS_PREFERENCE_KEY,
  defaultDictionarySettings,
  parseDictionarySettings,
  serializeDictionarySettings,
  type DictionarySettings,
} from './dictionary-settings';

export {
  DICTIONARY_SETTINGS_PREFERENCE_KEY,
  defaultDictionarySettings,
  parseDictionarySettings,
  serializeDictionarySettings,
  type DictionarySettings,
} from './dictionary-settings';

export type DefineOutcome =
  | { kind: 'result'; result: DictionaryResult }
  | { kind: 'not-found'; checkedOnline: boolean }
  | { kind: 'needs-consent' }
  | { kind: 'error'; reason: 'offline' | 'failed' };

/**
 * Looks a term up in the downloaded dictionary first. Online lookup is the
 * default source but only runs once the reader has allowed it, because it
 * sends the word to a third-party service.
 */
export async function defineTerm(
  term: string,
  context: {
    settings: DictionarySettings;
    store: DictionaryStore | null;
    fetch?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<DefineOutcome> {
  let installed: InstalledDictionary | null = null;
  if (context.store) {
    try {
      installed = await context.store.info();
      if (installed) {
        for (const candidate of lookupCandidates(dictionaryKey(term), installed.language)) {
          const rows = await context.store.lookup(candidate);
          const result = resultFromRows(candidate, rows, installed);
          if (result) return { kind: 'result', result };
        }
      }
    } catch {
      installed = null;
    }
  }
  if (!context.settings.onlineLookup) {
    return installed ? { kind: 'not-found', checkedOnline: false } : { kind: 'needs-consent' };
  }
  try {
    // The online service resolves most inflections itself; one base-form retry covers the rest.
    for (const candidate of lookupCandidates(term).slice(0, 2)) {
      const result = await lookupOnline(candidate, {
        fetch: context.fetch,
        signal: context.signal,
      });
      if (result) return { kind: 'result', result };
    }
    return { kind: 'not-found', checkedOnline: true };
  } catch (error) {
    if (context.signal?.aborted) throw error;
    return {
      kind: 'error',
      reason: error instanceof DictionaryLookupError ? error.reason : 'failed',
    };
  }
}

let defaultStore: Promise<DictionaryStore | null> | null = null;

/** SQLite file on native platforms, IndexedDB in the browser preview. */
export function getDictionaryStore(): Promise<DictionaryStore | null> {
  defaultStore ??= (async () => {
    if (Capacitor.isNativePlatform()) {
      const { createNativeDictionaryBackend } = await import('./dictionary-native-sqlite');
      return createSqlDictionaryStore(createNativeDictionaryBackend());
    }
    if (typeof indexedDB === 'undefined') return null;
    const { createIdbDictionaryStore } = await import('./dictionary-idb');
    return createIdbDictionaryStore();
  })().catch(() => null);
  return defaultStore;
}

export async function loadDictionarySettings(): Promise<DictionarySettings> {
  try {
    const values = await getPreferences([DICTIONARY_SETTINGS_PREFERENCE_KEY]);
    return parseDictionarySettings(values.get(DICTIONARY_SETTINGS_PREFERENCE_KEY));
  } catch {
    return { ...defaultDictionarySettings };
  }
}

export async function saveDictionarySettings(settings: DictionarySettings): Promise<void> {
  await setPreference(DICTIONARY_SETTINGS_PREFERENCE_KEY, serializeDictionarySettings(settings));
}
