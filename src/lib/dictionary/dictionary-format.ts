/**
 * Shared types and the line format of Turnleaf's downloadable dictionaries.
 *
 * A dictionary file is UTF-8 JSON Lines, optionally gzip-compressed. The first
 * line is a header, every other line is one headword + part of speech:
 *
 *   {"turnleafDictionary":1,"name":"WordNet 3.1","language":"en","license":"WordNet License",
 *    "attribution":"WordNet 3.1, Princeton University","sourceUrl":"https://wordnet.princeton.edu/"}
 *   {"w":"run","p":"verb","s":[{"d":"move fast by using one's feet","x":"Don't run!"}]}
 *
 * `scripts/build-dictionary.mjs` produces this format from openly licensed sources.
 */

export const DICTIONARY_FORMAT_VERSION = 1;
export const DICTIONARY_MANIFEST_VERSION = 1;

export const MAX_TERM_LENGTH = 64;
export const MAX_TERM_WORDS = 4;
export const MAX_DEFINITION_LENGTH = 600;
export const MAX_SENSES_PER_ENTRY = 12;
export const MAX_RESULT_MEANINGS = 8;
export const MAX_RESULT_SENSES = 6;
const MAX_HEADER_FIELD_LENGTH = 400;
const MAX_POS_LENGTH = 40;

export interface DictionarySense {
  definition: string;
  example?: string | undefined;
}

export interface DictionaryMeaning {
  partOfSpeech: string;
  senses: DictionarySense[];
}

export type DictionarySource = 'online' | 'offline';

export interface DictionaryResult {
  term: string;
  phonetic?: string | undefined;
  meanings: DictionaryMeaning[];
  source: DictionarySource;
  /** Human-readable credit for the data, shown under the definition. */
  attribution: string;
  license: string;
  sourceUrl?: string | undefined;
}

export interface DictionaryHeader {
  name: string;
  language: string;
  license: string;
  attribution: string;
  sourceUrl?: string | undefined;
}

export interface InstalledDictionary extends DictionaryHeader {
  entries: number;
  installedAt: string;
}

/** One stored row: a lower-cased headword, its part of speech, and its senses. */
export interface DictionaryEntryRow {
  word: string;
  partOfSpeech: string;
  senses: DictionarySense[];
}

export interface DictionaryManifest extends DictionaryHeader {
  /** Absolute URL of the dictionary file (resolved against the manifest URL). */
  url: string;
  /** SHA-256 of the file as published (usually gzip). */
  sha256?: string | undefined;
  /** SHA-256 of the decompressed JSON Lines, for hosts that send Content-Encoding: gzip. */
  contentSha256?: string | undefined;
  bytes?: number | undefined;
  entries?: number | undefined;
}

function cleanText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EDGE_PUNCTUATION = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
const POSSESSIVE = /'s$/u;
/** Typographic apostrophes (’ ‘ ʼ) that books use where headwords use '. */
const APOSTROPHES = /[’‘ʼ]/gu;

function foldApostrophes(text: string): string {
  return text.replace(APOSTROPHES, "'");
}

/**
 * Turns a text selection into a dictionary lookup key: trims punctuation and
 * possessives, collapses whitespace, and lower-cases it. Returns null for
 * selections that are too long to be a word or short phrase.
 */
export function normalizeLookupTerm(text: string): string | null {
  const collapsed = foldApostrophes(text).replace(/\s+/gu, ' ').replace(EDGE_PUNCTUATION, '');
  if (!collapsed || collapsed.length > MAX_TERM_LENGTH) return null;
  const words = collapsed.split(' ');
  if (words.length > MAX_TERM_WORDS) return null;
  if (!/\p{L}/u.test(collapsed)) return null;
  const withoutPossessive = words.length === 1 ? collapsed.replace(POSSESSIVE, '') : collapsed;
  return withoutPossessive.toLocaleLowerCase();
}

/** Lower-cased key used for stored headwords. */
export function dictionaryKey(word: string): string {
  return foldApostrophes(word).replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
}

export function parseDictionaryHeader(line: string): DictionaryHeader | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.turnleafDictionary !== DICTIONARY_FORMAT_VERSION) return null;
  const name = cleanText(raw.name, MAX_HEADER_FIELD_LENGTH);
  const license = cleanText(raw.license, MAX_HEADER_FIELD_LENGTH);
  const attribution = cleanText(raw.attribution, MAX_HEADER_FIELD_LENGTH);
  if (!name || !license || !attribution) return null;
  const sourceUrl = parseHttpUrl(raw.sourceUrl);
  return {
    name,
    language: cleanText(raw.language, 16) || 'en',
    license,
    attribution,
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

export function parseSenses(value: unknown): DictionarySense[] {
  if (!Array.isArray(value)) return [];
  const senses: DictionarySense[] = [];
  for (const item of value) {
    if (senses.length >= MAX_SENSES_PER_ENTRY) break;
    if (!isRecord(item)) continue;
    const definition = cleanText(item.d, MAX_DEFINITION_LENGTH);
    if (!definition) continue;
    const example = cleanText(item.x, MAX_DEFINITION_LENGTH);
    senses.push(example ? { definition, example } : { definition });
  }
  return senses;
}

export function parseDictionaryEntryLine(line: string): DictionaryEntryRow | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const word = typeof raw.w === 'string' ? dictionaryKey(raw.w) : '';
  if (!word || word.length > MAX_TERM_LENGTH) return null;
  const senses = parseSenses(raw.s);
  if (senses.length === 0) return null;
  return { word, partOfSpeech: cleanText(raw.p, MAX_POS_LENGTH), senses };
}

/** Stored senses use the same compact keys as the file format. */
export function serializeSenses(senses: readonly DictionarySense[]): string {
  return JSON.stringify(
    senses.map((sense) =>
      sense.example ? { d: sense.definition, x: sense.example } : { d: sense.definition },
    ),
  );
}

export function deserializeSenses(value: string): DictionarySense[] {
  try {
    return parseSenses(JSON.parse(value));
  } catch {
    return [];
  }
}

export function resultFromRows(
  term: string,
  rows: readonly DictionaryEntryRow[],
  dictionary: DictionaryHeader,
): DictionaryResult | null {
  const meanings: DictionaryMeaning[] = [];
  for (const row of rows) {
    if (meanings.length >= MAX_RESULT_MEANINGS) break;
    const senses = row.senses.slice(0, MAX_RESULT_SENSES);
    if (senses.length === 0) continue;
    const existing = meanings.find((meaning) => meaning.partOfSpeech === row.partOfSpeech);
    if (existing) {
      existing.senses = [...existing.senses, ...senses].slice(0, MAX_RESULT_SENSES);
    } else {
      meanings.push({ partOfSpeech: row.partOfSpeech, senses });
    }
  }
  if (meanings.length === 0) return null;
  return {
    term,
    meanings,
    source: 'offline',
    attribution: dictionary.attribution,
    license: dictionary.license,
    ...(dictionary.sourceUrl ? { sourceUrl: dictionary.sourceUrl } : {}),
  };
}

export function parseHttpUrl(value: unknown, base?: string): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return undefined;
  try {
    const url = new URL(value.trim(), base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function parseDictionaryManifest(
  value: unknown,
  manifestUrl: string,
): DictionaryManifest | null {
  if (!isRecord(value) || value.turnleafDictionaryManifest !== DICTIONARY_MANIFEST_VERSION) {
    return null;
  }
  const header = parseDictionaryHeader(
    JSON.stringify({ ...value, turnleafDictionary: DICTIONARY_FORMAT_VERSION }),
  );
  const url = parseHttpUrl(value.url, manifestUrl);
  if (!header || !url) return null;
  const sha256 =
    typeof value.sha256 === 'string' && SHA256_HEX.test(value.sha256.toLowerCase())
      ? value.sha256.toLowerCase()
      : undefined;
  const contentSha256 =
    typeof value.contentSha256 === 'string' && SHA256_HEX.test(value.contentSha256.toLowerCase())
      ? value.contentSha256.toLowerCase()
      : undefined;
  const bytes =
    typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes > 0
      ? value.bytes
      : undefined;
  const entries =
    typeof value.entries === 'number' && Number.isSafeInteger(value.entries) && value.entries > 0
      ? value.entries
      : undefined;
  return { ...header, url, sha256, contentSha256, bytes, entries };
}

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

function isConsonant(letter: string | undefined): boolean {
  return letter !== undefined && /^[a-z]$/u.test(letter) && !VOWELS.has(letter);
}

/**
 * Base-form guesses for the stem left after "-ed" or "-ing", best first. A
 * short vowel before one final consonant ("hop" from "hoped", "hoping") means
 * the base ended in a silent e, because "hop" itself would double its
 * consonant ("hopped"); "added" and "stopped" keep or drop a doubled one.
 */
function verbStemCandidates(stem: string): string[] {
  const last = stem.at(-1);
  if (stem.length >= 3 && last === stem.at(-2) && isConsonant(last)) {
    return [stem, stem.slice(0, -1)];
  }
  const shortVowelBeforeConsonant =
    isConsonant(last) &&
    !'wxy'.includes(last!) &&
    VOWELS.has(stem.at(-2) ?? '') &&
    !VOWELS.has(stem.at(-3) ?? '');
  return shortVowelBeforeConsonant ? [`${stem}e`, stem] : [stem, `${stem}e`];
}

/**
 * The term itself plus simple English base-form guesses ("bells" → "bell",
 * "running" → "run"), so inflected words in a book still find their headword.
 * Guesses are ordered so the first one found is the likeliest headword:
 * "hopes" and "hoping" try "hope" before "hop", "boxes" tries "box" first.
 */
export function lookupCandidates(term: string, language = 'en'): string[] {
  const candidates = [term];
  if (language !== 'en' || term.includes(' ') || !/^[a-z'’‘ʼ-]+$/u.test(term)) return candidates;
  const add = (value: string) => {
    if (value.length >= 2 && !candidates.includes(value)) candidates.push(value);
  };
  if (term.endsWith('ies')) add(`${term.slice(0, -3)}y`);
  if (term.endsWith('s') && !term.endsWith('ss')) {
    const withoutS = term.slice(0, -1);
    const withoutEs = term.endsWith('es') ? term.slice(0, -2) : null;
    // "-es" after a hissing sound is the plural ending itself ("boxes", "wishes").
    if (withoutEs && /(?:ss|x|z|ch|sh)$/u.test(withoutEs)) add(withoutEs);
    add(withoutS);
    if (withoutEs) add(withoutEs);
  }
  if (term.endsWith('ied')) add(`${term.slice(0, -3)}y`);
  if (term.endsWith('ed')) verbStemCandidates(term.slice(0, -2)).forEach(add);
  if (term.endsWith('ing')) verbStemCandidates(term.slice(0, -3)).forEach(add);
  return candidates;
}
