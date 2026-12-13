#!/usr/bin/env node
// Builds a Turnleaf offline dictionary (gzip JSON Lines + manifest.json) from an
// openly licensed source. Nothing is hosted by the project: publish the two
// output files on any HTTPS host that allows cross-origin GET (CORS), then enter
// the manifest URL under Reader settings > Dictionary > Download dictionary.
// Keep the licence and attribution fields: the app shows them to readers.
//
// Sources:
// - WordNet 3.1 database files (https://wordnet.princeton.edu/download), WordNet
//   License: free use with the copyright notice kept. ~150k headwords.
// - kaikki.org Wiktextract English extract (https://kaikki.org/dictionary/English/),
//   CC BY-SA 4.0 and GFDL. Larger; use --max-senses / --limit to trim it.
//
//   node scripts/build-dictionary.mjs --source wordnet --input ./WordNet-3.1/dict --out ./out
//   node scripts/build-dictionary.mjs --source kaikki --input ./kaikki.org-dictionary-English.jsonl.gz --out ./out
//   node scripts/build-dictionary.mjs --sample            # small local test file in dev/dictionary-sample
//
// The app downloads `manifest.json`, which names the data file (relative or
// absolute URL), its SHA-256, and the licence/attribution shown to readers.
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip, gunzipSync } from 'node:zlib';
import { Readable } from 'node:stream';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAT_VERSION = 1;
export const DATA_FILE = 'dictionary.jsonl.gz';
const MAX_TEXT = 600;

export const SOURCES = {
  wordnet: {
    name: 'WordNet 3.1 (English)',
    language: 'en',
    license: 'WordNet License (Princeton University)',
    attribution: 'WordNet 3.1, Princeton University',
    sourceUrl: 'https://wordnet.princeton.edu/',
  },
  kaikki: {
    name: 'Wiktionary English (kaikki.org extract)',
    language: 'en',
    license: 'CC BY-SA 4.0 and GFDL',
    attribution: 'Wiktionary contributors, extracted with Wiktextract by kaikki.org',
    sourceUrl: 'https://kaikki.org/dictionary/English/',
  },
  sample: {
    name: 'Turnleaf sample dictionary',
    language: 'en',
    license: 'CC0 1.0 (test data)',
    attribution: 'Turnleaf contributors (sample definitions for local testing)',
    sourceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
  },
};

const WORDNET_POS = { noun: 'noun', verb: 'verb', adj: 'adjective', adv: 'adverb' };

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1).trimEnd()}…` : text;
}

function sense(definition, example) {
  const d = cleanText(definition);
  if (!d) return null;
  const x = cleanText(example);
  return x ? { d, x } : { d };
}

/** `lemma pos synset_cnt p_cnt [ptr...] sense_cnt tagsense_cnt offset...` */
export function parseWordNetIndexLine(line) {
  if (!line || line.startsWith(' ')) return null;
  const fields = line.trim().split(/\s+/);
  if (fields.length < 6) return null;
  const [lemma, , synsetCountText, pointerCountText] = fields;
  const synsetCount = Number(synsetCountText);
  const pointerCount = Number(pointerCountText);
  if (!Number.isInteger(synsetCount) || !Number.isInteger(pointerCount)) return null;
  const offsets = fields.slice(4 + pointerCount + 2, 4 + pointerCount + 2 + synsetCount);
  if (offsets.length !== synsetCount) return null;
  return { lemma: lemma.replace(/_/g, ' '), offsets };
}

/** `offset lex_filenum ss_type w_cnt word lex_id ... | gloss; "example"` */
export function parseWordNetDataLine(line) {
  if (!line || line.startsWith(' ')) return null;
  const bar = line.indexOf(' | ');
  if (bar < 0) return null;
  const offset = line.slice(0, line.indexOf(' '));
  const gloss = line.slice(bar + 3);
  const parts = gloss.split(/;\s*/);
  const definitionParts = [];
  let example = '';
  for (const part of parts) {
    const quoted = /^"(.*)"$/.exec(part.trim());
    if (quoted) {
      example ||= quoted[1];
    } else if (!example) {
      definitionParts.push(part);
    }
  }
  return { offset, definition: definitionParts.join('; '), example };
}

async function* readLines(path) {
  const input = createReadStream(path);
  const stream = path.endsWith('.gz') ? input.pipe(createGunzip()) : input;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) yield line;
}

export async function* wordnetEntries(dictDir, { maxSenses = 8 } = {}) {
  for (const [file, pos] of Object.entries(WORDNET_POS)) {
    const glosses = new Map();
    for await (const line of readLines(join(dictDir, `data.${file}`))) {
      const parsed = parseWordNetDataLine(line);
      if (parsed) glosses.set(parsed.offset, parsed);
    }
    for await (const line of readLines(join(dictDir, `index.${file}`))) {
      const parsed = parseWordNetIndexLine(line);
      if (!parsed) continue;
      const senses = parsed.offsets
        .map((offset) => glosses.get(offset))
        .filter(Boolean)
        .map((gloss) => sense(gloss.definition, gloss.example))
        .filter(Boolean)
        .slice(0, maxSenses);
      if (senses.length > 0) yield { w: parsed.lemma, p: pos, s: senses };
    }
  }
}

/** One kaikki.org (Wiktextract) JSON line to a dictionary entry, or null. */
export function kaikkiEntry(record, { language = 'en', maxSenses = 8 } = {}) {
  if (!record || typeof record !== 'object' || typeof record.word !== 'string') return null;
  if (record.lang_code && record.lang_code !== language) return null;
  const senses = [];
  for (const item of Array.isArray(record.senses) ? record.senses : []) {
    if (senses.length >= maxSenses) break;
    const tags = Array.isArray(item?.tags) ? item.tags : [];
    if (tags.includes('form-of') || tags.includes('alt-of')) continue;
    const glosses = Array.isArray(item?.glosses) ? item.glosses : [];
    const definition = glosses.at(-1);
    const example = Array.isArray(item?.examples) ? item.examples[0]?.text : undefined;
    const next = sense(definition, example);
    if (next) senses.push(next);
  }
  if (senses.length === 0) return null;
  return { w: record.word, p: cleanText(record.pos ?? '').slice(0, 40), s: senses };
}

export async function* kaikkiEntries(path, options = {}) {
  for await (const line of readLines(path)) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = kaikkiEntry(record, options);
    if (entry) yield entry;
  }
}

export function headerLine(source) {
  return JSON.stringify({ turnleafDictionary: FORMAT_VERSION, ...source });
}

/** Writes `dictionary.jsonl.gz` and `manifest.json` into `outDir`. */
export async function buildDictionary(
  entries,
  source,
  outDir,
  { baseUrl = '', limit = Infinity } = {},
) {
  mkdirSync(outDir, { recursive: true });
  const dataPath = join(outDir, DATA_FILE);
  let count = 0;
  async function* lines() {
    yield `${headerLine(source)}\n`;
    for await (const entry of entries) {
      if (count >= limit) break;
      count += 1;
      yield `${JSON.stringify(entry)}\n`;
    }
  }
  await pipeline(Readable.from(lines()), createGzip({ level: 9 }), createWriteStream(dataPath));
  const bytes = statSync(dataPath).size;
  const compressed = readFileSync(dataPath);
  const sha256 = createHash('sha256').update(compressed).digest('hex');
  // Hosts that serve .gz with Content-Encoding: gzip hand the app decompressed bytes.
  const contentSha256 = createHash('sha256').update(gunzipSync(compressed)).digest('hex');
  const manifest = {
    turnleafDictionaryManifest: FORMAT_VERSION,
    ...source,
    url: baseUrl ? new URL(DATA_FILE, baseUrl).href : DATA_FILE,
    sha256,
    contentSha256,
    bytes,
    entries: count,
  };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function parseArguments(argv) {
  const options = { maxSenses: 8, limit: Infinity };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag} needs a value.`);
      index += 1;
      return next;
    };
    if (flag === '--sample') options.source = 'sample';
    else if (flag === '--source') options.source = value();
    else if (flag === '--input') options.input = value();
    else if (flag === '--out') options.out = value();
    else if (flag === '--base-url') options.baseUrl = value();
    else if (flag === '--max-senses') options.maxSenses = Number(value());
    else if (flag === '--limit') options.limit = Number(value());
    else throw new Error(`Unknown option ${flag}.`);
  }
  if (!['wordnet', 'kaikki', 'sample'].includes(options.source ?? '')) {
    throw new Error('Choose --source wordnet, --source kaikki, or --sample.');
  }
  if (options.source === 'sample') {
    options.input ??= join(projectRoot, 'scripts', 'fixtures', 'dictionary-sample.kaikki.jsonl');
    options.out ??= join(projectRoot, 'dev', 'dictionary-sample');
  }
  if (!options.input || !options.out) throw new Error('--input and --out are required.');
  if (!(options.maxSenses > 0) || !(options.limit > 0)) {
    throw new Error('--max-senses and --limit must be positive.');
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const source = SOURCES[options.source];
  const entries =
    options.source === 'wordnet'
      ? wordnetEntries(options.input, options)
      : kaikkiEntries(options.input, options);
  const manifest = await buildDictionary(entries, source, resolve(options.out), options);
  console.log(
    `Wrote ${manifest.entries} entries (${manifest.bytes} bytes, sha256 ${manifest.sha256}) to ${resolve(options.out)}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
