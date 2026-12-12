import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  assertDictionaryEntryLimit,
  DictionaryImportError,
  downloadDictionary,
  importDictionaryFile,
  limitDictionaryStream,
} from './dictionary-import';
import { normalizeLookupTerm } from './dictionary-format';
import { defineTerm, parseDictionarySettings } from './dictionary-service';
import { createSqlDictionaryStore, type DictionarySqlBackend } from './dictionary-store';

function sqliteBackend(): DictionarySqlBackend & { db: DatabaseSync } {
  let db = new DatabaseSync(':memory:');
  return {
    get db() {
      return db;
    },
    withConnection: (operation) =>
      operation({
        execute: async (statements) => db.exec(statements),
        runBatch: async (statements) => {
          db.exec('BEGIN');
          try {
            for (const { statement, values } of statements) {
              db.prepare(statement).run(...(values as Array<string | number | null>));
            }
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        },
        query: async (statement, values = []) =>
          db.prepare(statement).all(...(values as Array<string | number | null>)) as Record<
            string,
            unknown
          >[],
      }),
    deleteDatabase: async () => {
      db.close();
      db = new DatabaseSync(':memory:');
    },
  };
}

const HEADER = {
  turnleafDictionary: 1,
  name: 'Test dictionary',
  language: 'en',
  license: 'CC0 1.0',
  attribution: 'Test authors',
};

function dictionaryFile(lines: unknown[], gzip = true): Blob {
  const text = `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`;
  return new Blob([gzip ? gzipSync(text) : Buffer.from(text)]);
}

const ENTRIES = [
  HEADER,
  { w: 'Bell', p: 'noun', s: [{ d: 'A ringing instrument.', x: 'The bell rang.' }] },
  'not json',
  { w: 'fox', p: 'noun', s: [{ d: 'A small wild canine.' }] },
  { w: 'fox', p: 'verb', s: [{ d: 'To trick.' }] },
];

describe('dictionary store and import', () => {
  it('imports gzip and plain files into a separate store and looks up base forms', async () => {
    const backend = sqliteBackend();
    const store = createSqlDictionaryStore(backend);
    expect(await store.info()).toBeNull();

    const progress = vi.fn();
    const installed = await importDictionaryFile(dictionaryFile(ENTRIES), store, {
      onProgress: progress,
      yieldToMain: async () => undefined,
    });
    expect(installed).toMatchObject({ name: 'Test dictionary', entries: 3, license: 'CC0 1.0' });
    expect(progress).toHaveBeenLastCalledWith({ phase: 'import', done: 3 });
    expect(await store.info()).toMatchObject({ name: 'Test dictionary', entries: 3 });

    const outcome = await defineTerm('bells', {
      settings: parseDictionarySettings(null),
      store,
    });
    expect(outcome).toEqual({
      kind: 'result',
      result: {
        term: 'bell',
        meanings: [
          {
            partOfSpeech: 'noun',
            senses: [{ definition: 'A ringing instrument.', example: 'The bell rang.' }],
          },
        ],
        source: 'offline',
        attribution: 'Test authors',
        license: 'CC0 1.0',
      },
    });

    // A plain JSONL import replaces the previous copy.
    await importDictionaryFile(
      dictionaryFile([HEADER, { w: 'river', p: 'noun', s: [{ d: 'Flowing water.' }] }], false),
      store,
      { yieldToMain: async () => undefined },
    );
    expect(await store.lookup('fox')).toEqual([]);
    expect(await store.lookup('river')).toHaveLength(1);

    await store.remove();
    expect(await store.info()).toBeNull();
  });

  it('bounds decompressed bytes and rejects a single overlong JSONL line', async () => {
    const compressed = dictionaryFile(ENTRIES);
    const decoded = compressed
      .stream()
      .pipeThrough(
        new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      );
    const reader = limitDictionaryStream(decoded, 1).getReader();
    await expect(reader.read()).rejects.toEqual(new DictionaryImportError('too-large'));
    reader.releaseLock();

    const store = createSqlDictionaryStore(sqliteBackend());
    await expect(
      importDictionaryFile(dictionaryFile([HEADER, `${'x'.repeat(70_000)}\n`]), store),
    ).rejects.toEqual(new DictionaryImportError('invalid-file'));
    expect(await store.info()).toBeNull();
  });

  it('checks the maximum before staging full and final partial batches', () => {
    expect(() => assertDictionaryEntryLimit(2, 1, 3)).not.toThrow();
    expect(() => assertDictionaryEntryLimit(3, 1, 3)).toThrow(
      new DictionaryImportError('too-large'),
    );
  });

  it('rejects files without a valid header or entries and leaves nothing installed', async () => {
    const store = createSqlDictionaryStore(sqliteBackend());
    await expect(importDictionaryFile(dictionaryFile([{ w: 'x' }]), store)).rejects.toEqual(
      new DictionaryImportError('invalid-file'),
    );
    await expect(importDictionaryFile(dictionaryFile([HEADER, 'junk']), store)).rejects.toEqual(
      new DictionaryImportError('invalid-file'),
    );
    expect(await store.info()).toBeNull();
  });

  it('downloads through a manifest and verifies the checksum', async () => {
    const file = dictionaryFile(ENTRIES);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const manifest = (hash: string) => ({
      turnleafDictionaryManifest: 1,
      ...HEADER,
      url: 'data/dictionary.jsonl.gz',
      sha256: hash,
    });
    const fetchFor = (hash: string) =>
      vi.fn(async (url: string | URL | Request) => {
        const href = String(url);
        if (href === 'https://dict.example/manifest.json') {
          return new Response(JSON.stringify(manifest(hash)));
        }
        if (href === 'https://dict.example/data/dictionary.jsonl.gz') return new Response(bytes);
        return new Response('missing', { status: 404 });
      });

    const store = createSqlDictionaryStore(sqliteBackend());
    await expect(
      downloadDictionary('https://dict.example/manifest.json', store, {
        fetch: fetchFor('0'.repeat(64)),
      }),
    ).rejects.toEqual(new DictionaryImportError('checksum'));
    expect(await store.info()).toBeNull();

    const fetchMock = fetchFor(sha256);
    const installed = await downloadDictionary('https://dict.example/manifest.json', store, {
      fetch: fetchMock,
      yieldToMain: async () => undefined,
    });
    expect(installed.entries).toBe(3);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://dict.example/data/dictionary.jsonl.gz',
      expect.objectContaining({ credentials: 'omit' }),
    );

    // A host that adds Content-Encoding: gzip delivers the decompressed lines instead.
    const plain = new Uint8Array(await dictionaryFile(ENTRIES, false).arrayBuffer());
    const contentSha256 = createHash('sha256').update(plain).digest('hex');
    const decodedFetch = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith('manifest.json')
        ? new Response(JSON.stringify({ ...manifest(sha256), contentSha256 }))
        : new Response(plain),
    );
    await expect(
      downloadDictionary('https://dict.example/manifest.json', store, {
        fetch: decodedFetch,
        yieldToMain: async () => undefined,
      }),
    ).resolves.toMatchObject({ entries: 3 });

    await expect(
      downloadDictionary('ftp://dict.example/manifest.json', store, { fetch: fetchMock }),
    ).rejects.toEqual(new DictionaryImportError('invalid-manifest'));
  });

  it('asks for consent before any online lookup and prefers the local copy', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 404 }));
    expect(
      await defineTerm('fox', {
        settings: parseDictionarySettings(null),
        store: null,
        fetch: fetchMock,
      }),
    ).toEqual({ kind: 'needs-consent' });
    expect(fetchMock).not.toHaveBeenCalled();

    expect(
      await defineTerm('zzz', {
        settings: parseDictionarySettings('{"onlineLookup":true}'),
        store: null,
        fetch: fetchMock,
      }),
    ).toEqual({ kind: 'not-found', checkedOnline: true });

    const store = createSqlDictionaryStore(sqliteBackend());
    await importDictionaryFile(dictionaryFile(ENTRIES), store, {
      yieldToMain: async () => undefined,
    });
    fetchMock.mockClear();
    const local = await defineTerm('fox', {
      settings: parseDictionarySettings('{"onlineLookup":true}'),
      store,
      fetch: fetchMock,
    });
    expect(local.kind === 'result' && local.result.source).toBe('offline');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await defineTerm('zzz', { settings: parseDictionarySettings(null), store, fetch: fetchMock }),
    ).toEqual({ kind: 'not-found', checkedOnline: false });
  });

  it('parses dictionary settings defensively', () => {
    expect(parseDictionarySettings('{"onlineLookup":"yes","manifestUrl":42}')).toEqual({
      onlineLookup: false,
      manifestUrl: '',
    });
    expect(parseDictionarySettings('{oops')).toEqual({ onlineLookup: false, manifestUrl: '' });
  });

  it('prefers the -e base form over a shorter stem for inflected words', async () => {
    const store = createSqlDictionaryStore(sqliteBackend());
    await importDictionaryFile(
      dictionaryFile([
        HEADER,
        { w: 'hop', p: 'verb', s: [{ d: 'to jump on one foot' }] },
        { w: 'hope', p: 'verb', s: [{ d: 'to want something to happen' }] },
        { w: 'not', p: 'adverb', s: [{ d: 'negation' }] },
        { w: 'note', p: 'noun', s: [{ d: 'a short written message' }] },
      ]),
      store,
    );
    const settings = parseDictionarySettings(null);
    const lookedUp: Record<string, string | null> = {};
    for (const word of ['hopes', 'hoped', 'hoping', 'notes']) {
      const outcome = await defineTerm(normalizeLookupTerm(word)!, { settings, store });
      lookedUp[word] = outcome.kind === 'result' ? outcome.result.term : null;
    }
    expect(lookedUp).toEqual({ hopes: 'hope', hoped: 'hope', hoping: 'hope', notes: 'note' });
  });

  it('matches typographic apostrophes in a selection to ASCII-apostrophe headwords', async () => {
    const store = createSqlDictionaryStore(sqliteBackend());
    // WordNet and Wiktionary headwords use the ASCII apostrophe.
    await importDictionaryFile(
      dictionaryFile([
        HEADER,
        { w: "o'clock", p: 'adverb', s: [{ d: 'according to the clock' }] },
        { w: "don't", p: 'verb', s: [{ d: 'do not' }] },
      ]),
      store,
    );
    const settings = parseDictionarySettings(null);
    const kinds: Record<string, string> = {};
    for (const selection of ['o’clock', 'Don’t']) {
      const outcome = await defineTerm(normalizeLookupTerm(selection)!, { settings, store });
      kinds[selection] = outcome.kind === 'result' ? outcome.result.term : outcome.kind;
    }
    expect(kinds).toEqual({ 'o’clock': "o'clock", 'Don’t': "don't" });
  });

  it('keeps the installed dictionary if replacement metadata fails during commit', async () => {
    const backend = sqliteBackend();
    const store = createSqlDictionaryStore(backend);
    await importDictionaryFile(
      dictionaryFile([HEADER, { w: 'fox', p: 'noun', s: [{ d: 'a wild canine' }] }]),
      store,
    );
    backend.db.exec(`
      CREATE TRIGGER reject_dictionary_metadata
      BEFORE INSERT ON dictionary_meta
      WHEN NEW.key = 'dictionary'
      BEGIN
        SELECT RAISE(ABORT, 'metadata insert failed');
      END;
    `);

    await expect(
      importDictionaryFile(
        dictionaryFile([
          { ...HEADER, name: 'Replacement dictionary' },
          { w: 'river', p: 'noun', s: [{ d: 'flowing water' }] },
        ]),
        store,
      ),
    ).rejects.toThrow('metadata insert failed');

    expect(await store.info()).toMatchObject({ name: 'Test dictionary', entries: 1 });
    expect(await store.lookup('fox')).toHaveLength(1);
    expect(await store.lookup('river')).toEqual([]);
  });

  it('keeps the installed dictionary when a replacement import fails partway', async () => {
    const store = createSqlDictionaryStore(sqliteBackend());
    await importDictionaryFile(
      dictionaryFile([HEADER, { w: 'fox', p: 'noun', s: [{ d: 'a wild canine' }] }]),
      store,
    );
    expect((await store.info())?.entries).toBe(1);

    // A truncated gzip download: valid header, then the stream breaks.
    const lines = [JSON.stringify({ ...HEADER, name: 'Bigger dictionary' })];
    for (let i = 0; i < 5_000; i += 1) {
      lines.push(
        JSON.stringify({
          w: `word${i}`,
          p: 'noun',
          s: [{ d: `definition ${i} ${'x'.repeat(40)}` }],
        }),
      );
    }
    const full = gzipSync(`${lines.join('\n')}\n`);
    const truncated = new Blob([full.subarray(0, Math.floor(full.length * 0.6))]);
    await expect(importDictionaryFile(truncated, store)).rejects.toBeInstanceOf(
      DictionaryImportError,
    );

    expect(await store.info()).not.toBeNull();
    expect((await store.lookup('fox')).length).toBe(1);
  });
});
