/** Dictionary options; kept free of storage imports so backups can normalize them. */
export const DICTIONARY_SETTINGS_PREFERENCE_KEY = 'dictionarySettings';

export interface DictionarySettings {
  /** The reader consented to sending looked-up words to the online dictionary. */
  onlineLookup: boolean;
  /** Where "Download dictionary" fetches its manifest from. Empty until set. */
  manifestUrl: string;
}

export const defaultDictionarySettings: DictionarySettings = {
  onlineLookup: false,
  manifestUrl: '',
};

export function parseDictionarySettings(value: string | null | undefined): DictionarySettings {
  if (!value) return { ...defaultDictionarySettings };
  try {
    const raw = JSON.parse(value) as Partial<Record<keyof DictionarySettings, unknown>>;
    return {
      onlineLookup: raw.onlineLookup === true,
      manifestUrl: typeof raw.manifestUrl === 'string' ? raw.manifestUrl.trim().slice(0, 2048) : '',
    };
  } catch {
    return { ...defaultDictionarySettings };
  }
}

export function serializeDictionarySettings(settings: DictionarySettings): string {
  return JSON.stringify(settings);
}
