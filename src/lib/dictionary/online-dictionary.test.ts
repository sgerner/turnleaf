import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DictionaryLookupError,
  lookupOnline,
  parseOnlineDictionaryResponse,
} from './online-dictionary';

const SAMPLE = [
  {
    word: 'fox',
    phonetic: '/fɒks/',
    meanings: [
      {
        partOfSpeech: 'noun',
        definitions: [{ definition: 'A small wild canine.', example: 'The fox ran.' }],
      },
      { partOfSpeech: 'verb', definitions: [{ definition: 'To trick.' }, { nope: true }] },
    ],
    license: { name: 'CC BY-SA 3.0', url: 'https://creativecommons.org/licenses/by-sa/3.0' },
    sourceUrls: ['https://en.wiktionary.org/wiki/fox'],
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('online dictionary', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps the Free Dictionary API response', () => {
    expect(parseOnlineDictionaryResponse('fox', SAMPLE)).toEqual({
      term: 'fox',
      phonetic: '/fɒks/',
      meanings: [
        {
          partOfSpeech: 'noun',
          senses: [{ definition: 'A small wild canine.', example: 'The fox ran.' }],
        },
        { partOfSpeech: 'verb', senses: [{ definition: 'To trick.' }] },
      ],
      source: 'online',
      attribution: 'Wiktionary contributors, via the Free Dictionary API',
      license: 'CC BY-SA 3.0',
      sourceUrl: 'https://en.wiktionary.org/wiki/fox',
    });
    expect(parseOnlineDictionaryResponse('x', { title: 'No Definitions Found' })).toBeNull();
  });

  it('sends only the encoded word without credentials or referrer', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(SAMPLE));
    await lookupOnline('in spite of', { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.dictionaryapi.dev/api/v2/entries/en/in%20spite%20of',
      expect.objectContaining({
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        method: 'GET',
      }),
    );
  });

  it('treats 404 as not found and other failures as errors', async () => {
    await expect(
      lookupOnline('zzz', {
        fetch: async () => jsonResponse({ title: 'No Definitions Found' }, 404),
      }),
    ).resolves.toBeNull();
    await expect(lookupOnline('fox', { fetch: async () => jsonResponse({}, 500) })).rejects.toEqual(
      new DictionaryLookupError('failed'),
    );
    await expect(
      lookupOnline('fox', {
        fetch: async () => {
          throw new TypeError('network');
        },
      }),
    ).rejects.toMatchObject({ reason: 'failed' });
    await expect(
      lookupOnline('fox', { fetch: async () => new Response('<html>', { status: 200 }) }),
    ).rejects.toMatchObject({ reason: 'failed' });
  });

  it('reports offline without calling the network', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const fetchMock = vi.fn();
    await expect(lookupOnline('fox', { fetch: fetchMock })).rejects.toMatchObject({
      reason: 'offline',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
