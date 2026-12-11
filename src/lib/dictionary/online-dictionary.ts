import {
  MAX_DEFINITION_LENGTH,
  MAX_RESULT_MEANINGS,
  MAX_RESULT_SENSES,
  type DictionaryMeaning,
  type DictionaryResult,
} from './dictionary-format';

/** Free Dictionary API (Wiktionary data). Only the looked-up word is sent. */
export const ONLINE_DICTIONARY_HOST = 'api.dictionaryapi.dev';
const ONLINE_DICTIONARY_ENDPOINT = `https://${ONLINE_DICTIONARY_HOST}/api/v2/entries/en/`;
const ONLINE_LOOKUP_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

export const ONLINE_DICTIONARY_ATTRIBUTION = 'Wiktionary contributors, via the Free Dictionary API';
export const ONLINE_DICTIONARY_LICENSE = 'CC BY-SA 3.0';
export const ONLINE_DICTIONARY_SOURCE_URL = 'https://dictionaryapi.dev/';

export class DictionaryLookupError extends Error {
  constructor(readonly reason: 'offline' | 'failed') {
    super(reason === 'offline' ? 'Dictionary lookup needs a connection.' : 'Lookup failed.');
    this.name = 'DictionaryLookupError';
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\s+/gu, ' ').trim();
  return normalized.length > MAX_DEFINITION_LENGTH
    ? `${normalized.slice(0, MAX_DEFINITION_LENGTH - 1).trimEnd()}…`
    : normalized;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null && !Array.isArray(item),
      )
    : [];
}

/** Maps the Free Dictionary API response to the shared result shape. */
export function parseOnlineDictionaryResponse(
  term: string,
  body: unknown,
): DictionaryResult | null {
  const entries = records(body);
  const meanings: DictionaryMeaning[] = [];
  let phonetic = '';
  let licenseName = '';
  let sourceUrl = '';
  for (const entry of entries) {
    phonetic ||=
      text(entry.phonetic) ||
      records(entry.phonetics)
        .map((p) => text(p.text))
        .find(Boolean) ||
      '';
    const license = records([entry.license])[0];
    licenseName ||= text(license?.name);
    sourceUrl ||=
      (Array.isArray(entry.sourceUrls) ? entry.sourceUrls : [])
        .map((url: unknown) => text(url))
        .find((url: string) => url.startsWith('https://')) ?? '';
    for (const meaning of records(entry.meanings)) {
      if (meanings.length >= MAX_RESULT_MEANINGS) break;
      const partOfSpeech = text(meaning.partOfSpeech).slice(0, 40);
      const senses = records(meaning.definitions)
        .map((definition) => {
          const value = text(definition.definition);
          const example = text(definition.example);
          return example ? { definition: value, example } : { definition: value };
        })
        .filter((sense) => sense.definition)
        .slice(0, MAX_RESULT_SENSES);
      if (senses.length === 0) continue;
      const existing = meanings.find((item) => item.partOfSpeech === partOfSpeech);
      if (existing) {
        existing.senses = [...existing.senses, ...senses].slice(0, MAX_RESULT_SENSES);
      } else {
        meanings.push({ partOfSpeech, senses });
      }
    }
  }
  if (meanings.length === 0) return null;
  return {
    term,
    ...(phonetic ? { phonetic } : {}),
    meanings,
    source: 'online',
    attribution: ONLINE_DICTIONARY_ATTRIBUTION,
    license: licenseName || ONLINE_DICTIONARY_LICENSE,
    sourceUrl: sourceUrl || ONLINE_DICTIONARY_SOURCE_URL,
  };
}

/**
 * Looks a word up online from the app page (never from the book iframe).
 * Resolves null when the service has no entry for the word.
 */
export async function lookupOnline(
  term: string,
  options: { fetch?: typeof fetch | undefined; signal?: AbortSignal | undefined } = {},
): Promise<DictionaryResult | null> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new DictionaryLookupError('offline');
  }
  const timeout = AbortSignal.timeout(ONLINE_LOOKUP_TIMEOUT_MS);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeout])
      : (options.signal ?? timeout);
  let response: Response;
  try {
    response = await fetchImpl(`${ONLINE_DICTIONARY_ENDPOINT}${encodeURIComponent(term)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new DictionaryLookupError('failed');
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new DictionaryLookupError('failed');
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_RESPONSE_BYTES) throw new DictionaryLookupError('failed');
  let body: unknown;
  try {
    const raw = await response.text();
    if (raw.length > MAX_RESPONSE_BYTES) throw new DictionaryLookupError('failed');
    body = JSON.parse(raw);
  } catch {
    throw new DictionaryLookupError('failed');
  }
  return parseOnlineDictionaryResponse(term, body);
}
