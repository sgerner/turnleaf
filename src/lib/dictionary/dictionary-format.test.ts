import { describe, expect, it } from 'vitest';
import {
  lookupCandidates,
  normalizeLookupTerm,
  parseDictionaryEntryLine,
  parseDictionaryHeader,
  parseDictionaryManifest,
  resultFromRows,
} from './dictionary-format';

describe('dictionary format', () => {
  it('normalizes selections into lookup terms', () => {
    expect(normalizeLookupTerm('  “Serendipity,” ')).toBe('serendipity');
    expect(normalizeLookupTerm('Harry’s')).toBe('harry');
    expect(normalizeLookupTerm('Don’t')).toBe("don't");
    expect(normalizeLookupTerm('well-known')).toBe('well-known');
    expect(normalizeLookupTerm('in\n spite  of')).toBe('in spite of');
    expect(normalizeLookupTerm('one two three four five')).toBeNull();
    expect(normalizeLookupTerm('1984')).toBeNull();
    expect(normalizeLookupTerm('…')).toBeNull();
    expect(normalizeLookupTerm('x'.repeat(65))).toBeNull();
  });

  it('guesses English base forms for inflected words', () => {
    expect(lookupCandidates('bells')).toEqual(['bells', 'bell']);
    expect(lookupCandidates('bodies')).toEqual(['bodies', 'body', 'bodie', 'bodi']);
    expect(lookupCandidates('hopes')).toEqual(['hopes', 'hope', 'hop']);
    expect(lookupCandidates('boxes')).toEqual(['boxes', 'box', 'boxe']);
    expect(lookupCandidates('hoping')).toEqual(['hoping', 'hope', 'hop']);
    expect(lookupCandidates('singing')).toEqual(['singing', 'sing', 'singe']);
    expect(lookupCandidates('added')).toEqual(['added', 'add', 'ad']);
    expect(lookupCandidates('running')).toContain('run');
    expect(lookupCandidates('making')).toContain('make');
    expect(lookupCandidates('stopped')).toContain('stop');
    expect(lookupCandidates('loved')).toContain('love');
    expect(lookupCandidates('glass')).toEqual(['glass']);
    expect(lookupCandidates('in spite of')).toEqual(['in spite of']);
    expect(lookupCandidates('bells', 'de')).toEqual(['bells']);
  });

  it('parses headers and entries defensively', () => {
    expect(
      parseDictionaryHeader(
        '{"turnleafDictionary":1,"name":"Test","license":"CC0","attribution":"Me","sourceUrl":"javascript:alert(1)"}',
      ),
    ).toEqual({ name: 'Test', language: 'en', license: 'CC0', attribution: 'Me' });
    expect(
      parseDictionaryHeader('{"turnleafDictionary":2,"name":"x","license":"x","attribution":"x"}'),
    ).toBeNull();
    expect(parseDictionaryHeader('not json')).toBeNull();

    expect(
      parseDictionaryEntryLine(
        '{"w":" Run ","p":"verb","s":[{"d":"move fast","x":"Run!"},{"x":"no def"},{"d":""}]}',
      ),
    ).toEqual({
      word: 'run',
      partOfSpeech: 'verb',
      senses: [{ definition: 'move fast', example: 'Run!' }],
    });
    expect(parseDictionaryEntryLine('{"w":"run","s":[]}')).toBeNull();
    expect(parseDictionaryEntryLine('[1]')).toBeNull();
  });

  it('merges rows by part of speech into a capped result', () => {
    const result = resultFromRows(
      'ring',
      [
        { word: 'ring', partOfSpeech: 'noun', senses: [{ definition: 'a band' }] },
        { word: 'ring', partOfSpeech: 'verb', senses: [{ definition: 'to sound' }] },
        { word: 'ring', partOfSpeech: 'noun', senses: [{ definition: 'a sound' }] },
      ],
      { name: 'Test', language: 'en', license: 'CC0', attribution: 'Me' },
    );
    expect(result).toEqual({
      term: 'ring',
      meanings: [
        { partOfSpeech: 'noun', senses: [{ definition: 'a band' }, { definition: 'a sound' }] },
        { partOfSpeech: 'verb', senses: [{ definition: 'to sound' }] },
      ],
      source: 'offline',
      attribution: 'Me',
      license: 'CC0',
    });
    expect(
      resultFromRows('x', [], { name: 'T', language: 'en', license: 'L', attribution: 'A' }),
    ).toBeNull();
  });

  it('resolves manifest data URLs relative to the manifest and validates checksums', () => {
    const manifest = parseDictionaryManifest(
      {
        turnleafDictionaryManifest: 1,
        name: 'Test',
        license: 'CC0',
        attribution: 'Me',
        url: 'dictionary.jsonl.gz',
        sha256: 'A'.repeat(64),
        bytes: 10,
      },
      'https://example.org/dict/manifest.json',
    );
    expect(manifest).toMatchObject({
      url: 'https://example.org/dict/dictionary.jsonl.gz',
      sha256: 'a'.repeat(64),
      bytes: 10,
    });
    expect(
      parseDictionaryManifest(
        {
          turnleafDictionaryManifest: 1,
          name: 'T',
          license: 'L',
          attribution: 'A',
          url: 'file:///etc/passwd',
        },
        'https://example.org/manifest.json',
      ),
    ).toBeNull();
    expect(parseDictionaryManifest({ name: 'T' }, 'https://example.org/m.json')).toBeNull();
  });
});
