import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SOURCES,
  buildDictionary,
  kaikkiEntry,
  parseArguments,
  parseWordNetDataLine,
  parseWordNetIndexLine,
} from './build-dictionary.mjs';

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('build-dictionary', () => {
  it('parses WordNet index and data lines', () => {
    expect(parseWordNetIndexLine('  1 This software and database is being provided')).toBeNull();
    expect(parseWordNetIndexLine('dog n 2 3 @ ~ #m 2 1 02086723 10133978  ')).toEqual({
      lemma: 'dog',
      offsets: ['02086723', '10133978'],
    });
    expect(parseWordNetIndexLine('hot_dog n 1 0 1 0 07697537')).toEqual({
      lemma: 'hot dog',
      offsets: ['07697537'],
    });
    expect(
      parseWordNetDataLine(
        '02086723 05 n 03 dog 0 domestic_dog 0 Canis_familiaris 0 023 @ 02085998 n 0000 | a member of the genus Canis; "the dog barked all night"; "another"',
      ),
    ).toEqual({
      offset: '02086723',
      definition: 'a member of the genus Canis',
      example: 'the dog barked all night',
    });
  });

  it('keeps English kaikki senses and drops form-of senses', () => {
    expect(
      kaikkiEntry({
        word: 'bells',
        pos: 'noun',
        lang_code: 'en',
        senses: [{ glosses: ['plural of bell'], tags: ['form-of'] }],
      }),
    ).toBeNull();
    expect(
      kaikkiEntry({ word: 'Hund', lang_code: 'de', senses: [{ glosses: ['dog'] }] }),
    ).toBeNull();
    expect(
      kaikkiEntry({
        word: 'bell',
        pos: 'noun',
        lang_code: 'en',
        senses: [
          {
            glosses: ['instrument', 'A hollow metal instrument.'],
            examples: [{ text: 'Ring it.' }],
          },
        ],
      }),
    ).toEqual({ w: 'bell', p: 'noun', s: [{ d: 'A hollow metal instrument.', x: 'Ring it.' }] });
  });

  it('writes a gzip file with a header line and a checksummed manifest', async () => {
    const out = mkdtempSync(join(tmpdir(), 'turnleaf-dictionary-'));
    tempDirs.push(out);
    async function* entries() {
      yield { w: 'bell', p: 'noun', s: [{ d: 'A ringing instrument.' }] };
      yield { w: 'fox', p: 'noun', s: [{ d: 'A canine.' }] };
    }
    const manifest = await buildDictionary(entries(), SOURCES.sample, out, {
      baseUrl: 'https://dict.example/en/',
    });
    expect(manifest).toMatchObject({
      turnleafDictionaryManifest: 1,
      url: 'https://dict.example/en/dictionary.jsonl.gz',
      entries: 2,
      license: SOURCES.sample.license,
    });
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.contentSha256).not.toBe(manifest.sha256);
    const lines = gunzipSync(readFileSync(join(out, 'dictionary.jsonl.gz')))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ turnleafDictionary: 1, name: SOURCES.sample.name });
    expect(lines.slice(1).map((line) => line.w)).toEqual(['bell', 'fox']);
    expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))).toEqual(manifest);
  });

  it('validates command-line options', () => {
    expect(() => parseArguments([])).toThrow(/--source/);
    expect(() => parseArguments(['--source', 'kaikki'])).toThrow(/--input/);
    expect(parseArguments(['--sample']).out).toMatch(/dictionary-sample$/);
    expect(() => parseArguments(['--sample', '--bogus'])).toThrow(/Unknown option/);
  });
});
