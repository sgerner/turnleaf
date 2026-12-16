import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics, exportDiagnostics, getDiagnosticCount } from '../diagnostics/log';
import { issue51VolumeDetail } from './fixtures/issue-51-volume-detail';
import { mapSeriesToBooks } from './mapper';
import {
  KavitaPayloadError,
  hasKnownShelfItemCount,
  normalizeCollections,
  normalizeKavitaUtcTimestamp,
  normalizeLibraries,
  normalizeReadingListItems,
  normalizeReadingLists,
  normalizeSeriesDetail,
  normalizeSeriesMetadata,
  normalizeSeriesPage,
  normalizeUserRating,
  normalizeUserReviews,
  sanitizeEpubFileName,
} from './normalization';

afterEach(() => {
  clearDiagnostics();
  vi.restoreAllMocks();
});

it.each([null, undefined])(
  'marks a volume with unavailable chapters as incomplete (%s)',
  (chapters) => {
    const normalized = normalizeSeriesDetail({ volumes: [{ id: 7, chapters }] });
    expect(normalized).toMatchObject({ incomplete: true, volumes: [] });
  },
);

function series(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 10,
    libraryId: 2,
    format: 3,
    pages: 120,
    pagesRead: 15,
    name: 'A Series',
    created: '2024-01-02T00:00:00Z',
    latestReadDate: '2024-03-04T00:00:00Z',
    coverImage: 'cover.jpg',
    ...overrides,
  };
}

function chapter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 20,
    volumeId: 10,
    format: 3,
    pages: 80,
    pagesRead: 25,
    title: 'Book One',
    titleName: 'Book One',
    summary: 'Summary',
    files: [{ id: 30, format: 3, bytes: 2048, extension: '.epub' }],
    writers: [{ name: 'Author' }],
    lastReadingProgressUtc: '2024-03-04T00:00:00Z',
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chapters: [],
    specials: [],
    volumes: [],
    storylineChapters: [],
    ...overrides,
  };
}

function expectPayloadError(
  callback: () => unknown,
  path: string,
  actualType: string,
  secretValue?: string,
): KavitaPayloadError {
  let thrown: unknown;
  try {
    callback();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(KavitaPayloadError);
  const error = thrown as KavitaPayloadError;
  expect(error.path).toBe(path);
  expect(error.actualType).toBe(actualType);
  expect(error.expected).toBeTruthy();
  if (secretValue) expect(error.message).not.toContain(secretValue);
  return error;
}

describe('user ratings and reviews', () => {
  it("keeps the user's own series rating only when it is set", () => {
    const [rated, unrated, flagged, missing] = normalizeSeriesPage([
      series({ id: 1, userRating: 4.5, hasUserRated: true }),
      series({ id: 2, userRating: 0, hasUserRated: false }),
      series({ id: 3, userRating: 3, hasUserRated: false }),
      series({ id: 4 }),
    ]);
    expect(rated?.userRating).toBe(4.5);
    expect(unrated).not.toHaveProperty('userRating');
    expect(flagged).not.toHaveProperty('userRating');
    expect(missing).not.toHaveProperty('userRating');
    expect(normalizeUserRating(7)).toBe(5);
    expect(normalizeUserRating(3.25)).toBe(3.3);
    expect(normalizeUserRating('4')).toBeUndefined();
    expect(normalizeUserRating(Number.NaN)).toBeUndefined();
  });

  it('reads series reviews and skips chapter reviews and malformed rows', () => {
    expect(
      normalizeUserReviews([
        { seriesId: 5, chapterId: null, body: '  Loved it  ', rating: 4 },
        { seriesId: 6, chapterId: 12, body: 'chapter review' },
        { seriesId: 7, body: '   ' },
        { seriesId: 'x', body: 'bad id' },
        { seriesId: 8, body: 42 },
        null,
      ]),
    ).toEqual([{ seriesId: 5, body: 'Loved it' }]);
    expect(normalizeUserReviews([{ seriesId: 9, body: 'x'.repeat(5000) }])[0]?.body).toHaveLength(
      4000,
    );
    expectPayloadError(() => normalizeUserReviews({}), '$', 'object');
  });
});

describe('normalizeSeriesPage', () => {
  it('normalizes an EPUB series page and accepts harmless unknown fields', () => {
    const [normalized] = normalizeSeriesPage([
      series({
        unexpectedKavitaMetadata: { nested: true },
        id: '9007199254740991',
        libraryId: '2',
        pages: '120',
        pagesRead: '15',
      }),
    ]);

    expect(normalized).toMatchObject({
      id: Number.MAX_SAFE_INTEGER,
      libraryId: 2,
      format: 3,
      pages: 120,
      pagesRead: 15,
      name: 'A Series',
    });
  });

  it('filters known non-EPUB formats before validating their other fields', () => {
    clearDiagnostics();
    const normalized = normalizeSeriesPage([
      { id: 'malformed-image', format: 0, files: 'not used' },
      { id: 'malformed-archive', format: 1, libraryId: null },
      { id: 'malformed-unknown', format: 2, libraryId: null },
      { id: 'malformed-pdf', format: 4, libraryId: null },
      series({ id: '3', format: 3 }),
    ]);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]!.id).toBe(3);
    expect(getDiagnosticCount()).toBe(0);
  });

  it('keeps unrecognized formats as candidates and defaults missing or malformed format to -1', () => {
    const normalized = normalizeSeriesPage([
      series({ id: 11, format: undefined }),
      series({ id: 13, format: 'future-format' }),
      series({ id: 14, format: 88 }),
    ]);

    expect(normalized.map(({ id, format }) => [id, format])).toEqual([
      [11, -1],
      [13, -1],
      [14, -1],
    ]);
  });

  it('leaves missing pagesRead undefined while defaulting absent page totals to zero', () => {
    const [normalized] = normalizeSeriesPage([series({ pages: undefined, pagesRead: undefined })]);

    expect(normalized!.pages).toBe(0);
    expect(normalized!.pagesRead).toBeUndefined();
    expect('pagesRead' in normalized!).toBe(false);
  });

  it('defaults null or wrong-type optional display metadata without leaking its value', () => {
    const secret = 'PRIVATE-INVALID-TITLE-4821';
    const [normalized] = normalizeSeriesPage([
      series({
        name: { private: secret },
        created: { internal: secret },
        latestReadDate: false,
        coverImage: 17,
      }),
    ]);

    expect(normalized!.name).toBeNull();
    expect(normalized!.created).toBe('');
    expect(normalized!.latestReadDate).toBe('');
    expect(normalized!.coverImage).toBeNull();
    expect(JSON.stringify(normalized)).not.toContain(secret);
  });

  it('retains boolean hasCoverImage values while treating omitted or non-boolean values as unknown without warnings', () => {
    clearDiagnostics();
    const secret = 'PRIVATE-HAS-COVER-9182';
    const normalized = normalizeSeriesPage([
      series({ id: 1, hasCoverImage: true }),
      series({ id: 2, hasCoverImage: false, coverImage: null }),
      series({ id: 3 }),
      series({ id: 4, hasCoverImage: null }),
      series({ id: 5, hasCoverImage: 'false' }),
      series({ id: 6, hasCoverImage: { private: secret } }),
    ]);

    expect(normalized.map((item) => [item.id, item.hasCoverImage])).toEqual([
      [1, true],
      [2, false],
      [3, undefined],
      [4, undefined],
      [5, undefined],
      [6, undefined],
    ]);
    expect('hasCoverImage' in normalized[2]!).toBe(false);
    expect(getDiagnosticCount()).toBe(0);
    expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).not.toContain(secret);
  });

  it('reports the exact missing series ID path and expected shape', () => {
    expectPayloadError(
      () => normalizeSeriesPage([series({ id: undefined })]),
      '$[0].id',
      'missing',
    );
  });

  it('rejects unsafe numeric strings for required IDs without exposing their value', () => {
    const secret = '9007199254740992';
    const error = expectPayloadError(
      () => normalizeSeriesPage([series({ id: secret })]),
      '$[0].id',
      'string',
      secret,
    );
    expect(error.expected).toBeTruthy();
  });

  it('rejects negative and fractional required IDs', () => {
    expectPayloadError(
      () => normalizeSeriesPage([series({ libraryId: -1 })]),
      '$[0].libraryId',
      'number',
    );
    expectPayloadError(() => normalizeSeriesPage([series({ id: 1.5 })]), '$[0].id', 'number');
  });

  it('parses lastChapterAddedUtc, short-circuits sentinel dates without Date.parse, and redacts malformed values', () => {
    const parseSpy = vi.spyOn(Date, 'parse');
    const [withValidDate, withSentinelDate, withOmittedDate] = normalizeSeriesPage([
      series({ id: 1, lastChapterAddedUtc: '2026-04-12T08:30:00Z' }),
      series({ id: 2, lastChapterAddedUtc: '0001-01-01T00:00:00Z' }),
      series({ id: 3, lastChapterAddedUtc: null }),
    ]);

    expect(withValidDate?.lastChapterAddedUtc).toBe('2026-04-12T08:30:00Z');
    expect(withSentinelDate?.lastChapterAddedUtc).toBe('0001-01-01T00:00:00Z');
    expect(withOmittedDate).not.toHaveProperty('lastChapterAddedUtc');
    expect(parseSpy.mock.calls.some(([arg]) => String(arg).startsWith('0001-01-01'))).toBe(false);
    expect(getDiagnosticCount()).toBe(0);

    const secret = 'SECRET-CHAPTER-DATE-TOKEN';
    const [malformed] = normalizeSeriesPage([
      series({ id: 4, lastChapterAddedUtc: `not-a-date:${secret}` }),
    ]);
    expect(malformed).not.toHaveProperty('lastChapterAddedUtc');
    const diagnostics = exportDiagnostics({ appVersion: '0.4.0', platform: 'web' });
    expect(diagnostics).toContain(
      'validation endpoint=/api/Series/v2 path=$[0].lastChapterAddedUtc expected=string actual=string detail=invalid-field',
    );
    expect(diagnostics).not.toContain(secret);
  });
});

describe('normalizeLibraries', () => {
  it('accepts numeric strings for IDs and counters and ignores unknown fields', () => {
    expect(
      normalizeLibraries([{ id: '4', type: '2', name: 'Books', unrelated: 'future Kavita field' }]),
    ).toEqual([{ id: 4, type: 2, name: 'Books' }]);
  });

  it('defaults absent or wrong-type library names to null', () => {
    expect(
      normalizeLibraries([
        { id: 1, type: 2 },
        { id: 2, type: 4, name: { private: 'do not serialize' } },
        { id: 3, type: 2, name: null },
      ]).map(({ name }) => name),
    ).toEqual([null, null, null]);
  });

  it('reports invalid library IDs with a path and type, without including raw data', () => {
    const secret = 'bad-library-id-do-not-leak';
    expectPayloadError(
      () => normalizeLibraries([{ id: secret, type: 2 }]),
      '$[0].id',
      'string',
      secret,
    );
  });
});

describe('normalizeSeriesDetail', () => {
  it('normalizes a complete empty detail payload', () => {
    expect(normalizeSeriesDetail(detail())).toEqual({
      chapters: [],
      specials: [],
      volumes: [],
      storylineChapters: [],
    });
  });

  it('marks explicit null collections incomplete while filling them with empty arrays', () => {
    expect(normalizeSeriesDetail({ chapters: [], specials: null })).toEqual({
      chapters: [],
      specials: [],
      volumes: [],
      storylineChapters: [],
      incomplete: true,
    });
  });

  it('fills omitted auxiliary collections without marking them incomplete', () => {
    expect(normalizeSeriesDetail({ volumes: [] })).toEqual({
      chapters: [],
      specials: [],
      volumes: [],
      storylineChapters: [],
    });
  });

  it('rejects detail payloads where every present collection is null or missing', () => {
    expectPayloadError(
      () => normalizeSeriesDetail({ chapters: null, specials: undefined }),
      '$',
      'object',
    );
  });

  it('rejects a detail object with no collection keys', () => {
    expectPayloadError(() => normalizeSeriesDetail({ unrelated: [] }), '$', 'object');
  });

  it('rejects a malformed collection instead of silently replacing it', () => {
    expectPayloadError(
      () => normalizeSeriesDetail({ chapters: { unexpected: true }, specials: [] }),
      '$.chapters',
      'object',
    );
  });

  it('skips known non-EPUB chapters before validating their metadata or files', () => {
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          { format: 1, id: 'bad', files: 'malformed' },
          { format: 2, id: 'unknown-non-epub', files: [{ id: 9, format: 2, extension: '.bin' }] },
        ],
      }),
    );

    expect(normalized.chapters).toEqual([]);
    expect(normalized.incomplete).toBe(true);
  });

  it('keeps available EPUBs and marks the detail incomplete when a known non-EPUB row has malformed files', () => {
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          { format: 0, id: 'malformed-image', files: 'not an array' },
          chapter({ id: 22 }),
        ],
      }),
    );

    expect(normalized.chapters.map(({ id }) => id)).toEqual([22]);
    expect(normalized.incomplete).toBe(true);
  });

  it('keeps EPUBs from available volumes when another collection is null and marks detail incomplete', () => {
    const normalized = normalizeSeriesDetail({
      chapters: null,
      volumes: [{ id: '10', chapters: [chapter()] }],
    });

    expect(normalized.volumes).toHaveLength(1);
    expect(normalized.volumes![0]!.chapters.map(({ id }) => id)).toEqual([20]);
    expect(
      mapSeriesToBooks(
        'server',
        {
          id: 10,
          libraryId: 2,
          format: 3,
          pages: 120,
          pagesRead: 0,
          name: 'A Series',
          created: '2024-01-02T00:00:00Z',
          latestReadDate: '2024-03-04T00:00:00Z',
        },
        normalized,
      ).map(({ chapterId }) => chapterId),
    ).toEqual([20]);
    expect(normalized.incomplete).toBe(true);
  });

  it('uses a nested parent volume ID when an EPUB chapter omits volumeId', () => {
    const normalized = normalizeSeriesDetail(
      detail({ volumes: [{ id: '10', chapters: [chapter({ volumeId: undefined })] }] }),
    );

    expect(normalized.volumes![0]!.id).toBe(10);
    expect(normalized.volumes![0]!.chapters[0]!.volumeId).toBe(10);
  });

  it('recognizes EPUB from file format or extension even when chapter format differs', () => {
    const byFileFormat = chapter({
      id: '21',
      format: 1,
      files: [{ id: '31', format: '3', bytes: 2048, extension: '.cbz' }],
    });
    const byExtension = chapter({
      id: '22',
      format: 2,
      files: [{ id: '32', format: 88, bytes: 2048, extension: '.EPUB' }],
    });
    const normalized = normalizeSeriesDetail(detail({ chapters: [byFileFormat, byExtension] }));

    expect(normalized.chapters.map(({ id }) => id)).toEqual([21, 22]);
  });

  it('uses file format 3 when a valid EPUB omits chapter format', () => {
    const normalized = normalizeSeriesDetail(
      detail({ chapters: [chapter({ format: undefined })] }),
    );

    expect(normalized.chapters[0]!.format).toBe(3);
  });

  it('rejects an EPUB candidate whose file format and extension are both unrecognized', () => {
    expectPayloadError(
      () =>
        normalizeSeriesDetail(
          detail({
            chapters: [
              chapter({
                format: 88,
                files: [{ id: 30, format: 88, bytes: 2048, extension: null }],
              }),
            ],
          }),
        ),
      '$.chapters[0].files[0].format',
      'number',
    );
  });

  it('validates IDs and files for detected EPUB chapters at their precise paths', () => {
    expectPayloadError(
      () => normalizeSeriesDetail(detail({ chapters: [chapter({ id: undefined })] })),
      '$.chapters[0].id',
      'missing',
    );
    expectPayloadError(
      () => normalizeSeriesDetail(detail({ chapters: [chapter({ volumeId: undefined })] })),
      '$.chapters[0].volumeId',
      'missing',
    );
    expectPayloadError(
      () => normalizeSeriesDetail(detail({ chapters: [chapter({ files: undefined })] })),
      '$.chapters[0].files',
      'missing',
    );
    expectPayloadError(
      () =>
        normalizeSeriesDetail(
          detail({ chapters: [chapter({ files: [{ format: 3, extension: '.epub' }] })] }),
        ),
      '$.chapters[0].files[0].id',
      'missing',
    );
  });

  it('defaults null or missing pages and bytes to zero and leaves missing pagesRead undefined', () => {
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({
            pages: null,
            pagesRead: undefined,
            files: [{ id: 30, format: 3, bytes: null, extension: '.epub' }],
          }),
          chapter({
            id: 21,
            volumeId: 10,
            pages: undefined,
            files: [{ id: 31, format: '3', bytes: undefined, extension: '.epub' }],
          }),
        ],
      }),
    );

    expect(normalized.chapters[0]!.pages).toBe(0);
    expect(normalized.chapters[0]!.pagesRead).toBeUndefined();
    expect('pagesRead' in normalized.chapters[0]!).toBe(false);
    expect(normalized.chapters[0]!.files[0]!.bytes).toBe(0);
    expect(normalized.chapters[1]!.pages).toBe(0);
    expect(normalized.chapters[1]!.files[0]).toMatchObject({ format: 3, bytes: 0 });
  });

  it('defaults malformed optional text metadata and cover-like values', () => {
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({
            title: 17,
            titleName: null,
            summary: { internal: 'private summary' },
            lastReadingProgressUtc: false,
            files: [{ id: 30, format: 3, bytes: 1, extension: 99 }],
          }),
        ],
      }),
    );

    expect(normalized.chapters[0]).toMatchObject({
      title: '',
      titleName: '',
      summary: '',
      lastReadingProgressUtc: null,
    });
    expect(normalized.chapters[0]!.files[0]!.extension).toBeNull();
    expect(JSON.stringify(normalized)).not.toContain('private summary');
  });

  it('preserves validated volume.name, non-negative volume.minNumber, and chapter.volumeTitle while omitting loose-leaf sentinels', () => {
    clearDiagnostics();
    const normalized = normalizeSeriesDetail(
      detail({
        volumes: [
          {
            id: '101',
            name: '1',
            minNumber: 1,
            chapters: [chapter({ id: 201, volumeId: 101, volumeTitle: '1' })],
          },
          {
            id: 102,
            name: 'Volume 1.5',
            minNumber: '1.5',
            chapters: [chapter({ id: 202, volumeId: 102, volumeTitle: '' })],
          },
          {
            id: 103,
            name: '-100000',
            minNumber: -100000,
            chapters: [chapter({ id: 203, volumeId: 103, volumeTitle: null })],
          },
          {
            id: 104,
            minNumber: 0,
            chapters: [chapter({ id: 204, volumeId: 104 })],
          },
          {
            id: 105,
            minNumber: '-100000',
            chapters: [chapter({ id: 205, volumeId: 105 })],
          },
        ],
      }),
    );

    expect(normalized.volumes).toEqual([
      {
        id: 101,
        name: '1',
        minNumber: 1,
        chapters: [expect.objectContaining({ id: 201, volumeTitle: '1' })],
      },
      {
        id: 102,
        name: 'Volume 1.5',
        minNumber: 1.5,
        chapters: [expect.not.objectContaining({ volumeTitle: expect.anything() })],
      },
      {
        id: 103,
        name: '-100000',
        chapters: [expect.not.objectContaining({ volumeTitle: expect.anything() })],
      },
      {
        id: 104,
        minNumber: 0,
        chapters: [expect.objectContaining({ id: 204 })],
      },
      {
        id: 105,
        chapters: [expect.objectContaining({ id: 205 })],
      },
    ]);
    expect(getDiagnosticCount()).toBe(0);
  });

  it('redacts non-string and malformed volume metadata without leaking secrets', () => {
    clearDiagnostics();
    const secret = 'PRIVATE-VOLUME-SECRET-9182';
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [chapter({ id: 301, volumeTitle: { secret } })],
        volumes: [
          {
            id: 401,
            name: { secret },
            minNumber: secret,
            chapters: [chapter({ id: 302, volumeId: 401, volumeTitle: [secret] })],
          },
          {
            id: 402,
            name: false,
            minNumber: Number.NaN,
            chapters: [chapter({ id: 303, volumeId: 402 })],
          },
        ],
      }),
    );

    expect(normalized.chapters[0]!.volumeTitle).toBeUndefined();
    expect(normalized.volumes![0]).toEqual({
      id: 401,
      chapters: [expect.objectContaining({ id: 302 })],
    });
    expect(normalized.volumes![0]!.chapters[0]!.volumeTitle).toBeUndefined();
    expect(normalized.volumes![1]).toEqual({
      id: 402,
      chapters: [expect.objectContaining({ id: 303 })],
    });
    expect(JSON.stringify(normalized)).not.toContain(secret);

    const exported = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(exported).not.toContain(secret);
    expect(exported).toContain('path=$.chapters[0].volumeTitle expected=string actual=object');
    expect(exported).toContain('path=$.volumes[0].name expected=string actual=object');
    expect(exported).toContain('path=$.volumes[0].minNumber expected=number actual=string');
    expect(exported).toContain(
      'path=$.volumes[0].chapters[0].volumeTitle expected=string actual=array',
    );
    expect(exported).toContain('path=$.volumes[1].name expected=string actual=boolean');
    expect(exported).toContain('path=$.volumes[1].minNumber expected=number actual=number');
  });

  it('re-validates duplicate chapter IDs when volumeTitle differs or is malformed', () => {
    clearDiagnostics();
    const normalized = normalizeSeriesDetail({
      chapters: [chapter({ id: 20 })],
      storylineChapters: [chapter({ id: 20, volumeTitle: '2' })],
      volumes: [{ id: 10, chapters: [chapter({ id: 20, volumeTitle: 99 })] }],
    });

    expect(normalized.chapters[0]!.volumeTitle).toBeUndefined();
    expect(normalized.storylineChapters[0]!.volumeTitle).toBe('2');
    expect(normalized.volumes![0]!.chapters[0]!.volumeTitle).toBeUndefined();
    expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).toContain(
      'path=$.volumes[0].chapters[0].volumeTitle expected=string actual=number',
    );
  });

  it('ignores malformed writer entries while preserving usable names', () => {
    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({
            writers: [null, 'bad writer', { name: 88 }, { name: 'Useful Author' }, {}],
          }),
        ],
      }),
    );

    expect(normalized.chapters[0]!.writers).toEqual([{ name: 'Useful Author' }]);
  });

  it('reports malformed nested chapter IDs without leaking the raw value', () => {
    const secret = 'bad-chapter-id-do-not-leak';
    expectPayloadError(
      () => normalizeSeriesDetail(detail({ chapters: [chapter({ id: secret })] })),
      '$.chapters[0].id',
      'string',
      secret,
    );
  });

  it('retains per-file page counts, strips server directories from filePath, and flags multi-file chapters', () => {
    clearDiagnostics();
    const posixSecretDir = '/var/lib/kavita/private-library/Rawlinson';
    const windowsSecretDir = 'C:\\Users\\PrivateReader\\Kavita\\Books';
    const normalized = normalizeSeriesDetail(
      detail({
        volumes: [
          {
            id: 188,
            chapters: [
              chapter({
                id: 1406,
                volumeId: 188,
                pages: 9,
                files: [
                  {
                    id: 2114,
                    format: 3,
                    bytes: 1955734,
                    pages: 5,
                    extension: '.epub',
                    filePath: `${posixSecretDir}/pg16163-images-3.epub`,
                  },
                  {
                    id: 2115,
                    format: 3,
                    bytes: 2169759,
                    pages: '4',
                    extension: '.epub',
                    filePath: `${windowsSecretDir}\\Vol-3-Media.epub`,
                  },
                ],
              }),
              chapter({
                id: 1407,
                volumeId: 188,
                pages: 310,
                files: [
                  {
                    id: 2116,
                    format: 3,
                    bytes: 820000,
                    pages: 10,
                    extension: '.epub',
                    filePath: '/srv/books/mixed/book-edition.epub',
                  },
                  {
                    id: 2117,
                    format: 4,
                    bytes: 9500000,
                    pages: 300,
                    extension: '.pdf',
                    filePath: '/srv/books/mixed/scan-edition.pdf',
                  },
                ],
              }),
            ],
          },
        ],
      }),
    );

    const [multiEpub, mixedChapter] = normalized.volumes![0]!.chapters;
    expect(multiEpub).toMatchObject({
      id: 1406,
      pages: 9,
      hasMultipleFiles: true,
      files: [
        {
          id: 2114,
          bytes: 1955734,
          pages: 5,
          fileName: 'pg16163-images-3.epub',
        },
        {
          id: 2115,
          bytes: 2169759,
          pages: 4,
          fileName: 'Vol-3-Media.epub',
        },
      ],
    });
    expect(mixedChapter).toMatchObject({
      id: 1407,
      hasMultipleFiles: true,
      files: [
        {
          id: 2116,
          bytes: 820000,
          pages: 10,
          fileName: 'book-edition.epub',
        },
      ],
    });
    expect(mixedChapter!.files).toHaveLength(1);
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain('private-library');
    expect(serialized).not.toContain('PrivateReader');
    expect(serialized).not.toContain('/srv/books');
  });

  it('sanitizes edge-case filePath values and never leaks invalid filePath payloads into diagnostics', () => {
    clearDiagnostics();
    const secretPath = '/srv/secret-folder/do-not-log';
    expect(sanitizeEpubFileName('D:portable-edition.epub')).toBe('portable-edition.epub');
    expect(sanitizeEpubFileName('/srv/books/trailing-slash/')).toBeNull();
    expect(sanitizeEpubFileName('/srv/books/..')).toBeNull();
    expect(sanitizeEpubFileName('C:')).toBeNull();

    const normalized = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({
            files: [
              {
                id: 30,
                format: 3,
                bytes: 1024,
                pages: 'invalid-pages',
                extension: '.epub',
                filePath: { leaked: secretPath },
              },
            ],
          }),
        ],
      }),
    );

    expect(normalized.chapters[0]!.files[0]).toEqual({
      id: 30,
      format: 3,
      bytes: 1024,
      extension: '.epub',
    });
    const diagnostics = exportDiagnostics({ appVersion: '0.1.0', platform: 'web' });
    expect(diagnostics).toContain('path=$.chapters[0].files[0].pages');
    expect(diagnostics).toContain('path=$.chapters[0].files[0].filePath');
    expect(diagnostics).not.toContain('secret-folder');
    expect(diagnostics).not.toContain('invalid-pages');
  });

  it('preserves optional chapter lineage markers when valid and ignores malformed markers quietly', () => {
    const valid = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({
            range: 'Volume 2',
            number: '2',
            sortOrder: 2,
            isSpecial: false,
            isbn: '978-0-441-47812-5',
          }),
          chapter({
            id: 22,
            range: 99,
            number: {},
            sortOrder: 'nan',
            isSpecial: 'yes',
            isbn: '   ',
          }),
        ],
        specials: [
          chapter({
            range: 'Volume 2',
            number: '2',
            sortOrder: 2,
            isSpecial: false,
            isbn: '978-0-441-47812-5',
          }),
        ],
        storylineChapters: [
          chapter({
            range: 'Volume 3',
            number: '3',
            sortOrder: 3,
            isSpecial: false,
            isbn: '978-0-441-47812-5',
          }),
        ],
      }),
    );

    expect(valid.chapters[0]).toMatchObject({
      range: 'Volume 2',
      number: '2',
      sortOrder: 2,
      isSpecial: false,
      isbn: '978-0-441-47812-5',
    });
    expect(valid.specials[0]).toBe(valid.chapters[0]);
    expect(valid.storylineChapters[0]).not.toBe(valid.chapters[0]);
    expect(valid.storylineChapters[0]?.range).toBe('Volume 3');
    expect(valid.chapters[1]).not.toHaveProperty('range');
    expect(valid.chapters[1]).not.toHaveProperty('isbn');
  });

  it('reuses clean normalized chapters across collections within one call without sharing across calls', () => {
    const formatInheritedFile = { id: 30, bytes: 2048 };
    const normalized = normalizeSeriesDetail({
      chapters: [chapter(), chapter({ id: 21, format: 3, files: [formatInheritedFile] })],
      specials: [chapter({ id: '20', volumeId: '10', pages: '80', pagesRead: '25' })],
      storylineChapters: [
        chapter(),
        chapter({ id: 21, format: '3', files: [{ id: '30', bytes: '2048' }] }),
      ],
      volumes: [{ id: 10, chapters: [chapter({ volumeId: undefined })] }],
    });

    const first = normalized.chapters[0]!;
    const inherited = normalized.chapters[1]!;
    expect(normalized.specials[0]).toBe(first);
    expect(normalized.storylineChapters[0]).toBe(first);
    expect(normalized.storylineChapters[1]).toBe(inherited);
    expect(normalized.volumes![0]!.chapters[0]).toBe(first);

    const nextCall = normalizeSeriesDetail(detail({ chapters: [chapter()] }));
    expect(nextCall.chapters[0]).toEqual(first);
    expect(nextCall.chapters[0]).not.toBe(first);
  });

  it('re-validates duplicate chapter IDs when fields differ or diagnostics are triggered', () => {
    clearDiagnostics();
    const differing = normalizeSeriesDetail({
      chapters: [chapter({ titleName: 'Flat Edition', pagesRead: 5 })],
      storylineChapters: [chapter({ titleName: 'Storyline Edition', pagesRead: 12 })],
      volumes: [
        { id: 10, chapters: [chapter({ title: null })] },
        { id: 99, chapters: [chapter({ volumeId: undefined })] },
        { id: 10, chapters: [chapter({ writers: [{ name: 88 }] })] },
      ],
    });

    expect(differing.chapters[0]!.titleName).toBe('Flat Edition');
    expect(differing.storylineChapters[0]!.titleName).toBe('Storyline Edition');
    expect(differing.volumes![0]!.chapters[0]!.title).toBe('');
    expect(differing.volumes![1]!.chapters[0]!.volumeId).toBe(99);
    expect(differing.volumes![2]!.chapters[0]!.writers).toEqual([]);
    const exported = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(exported).toContain('path=$.volumes[0].chapters[0].title');
    expect(exported).toContain('path=$.volumes[2].chapters[0].writers');

    clearDiagnostics();
    normalizeSeriesDetail({
      chapters: [chapter({ pagesRead: undefined })],
      volumes: [{ id: 10, chapters: [chapter({ pagesRead: undefined })] }],
    });
    const repeatedDiagnostics = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(repeatedDiagnostics).toContain('path=$.chapters[0].pagesRead');
    expect(repeatedDiagnostics).toContain('path=$.volumes[0].chapters[0].pagesRead');

    clearDiagnostics();
    normalizeSeriesDetail({
      chapters: [chapter({ files: [{ id: 30, format: 3, bytes: null, extension: '.epub' }] })],
      volumes: [
        {
          id: 10,
          chapters: [chapter({ files: [{ id: 30, format: 3, bytes: null, extension: '.epub' }] })],
        },
      ],
    });
    const fileBytesDiagnostics = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(fileBytesDiagnostics).toContain('path=$.chapters[0].files[0].bytes');
    expect(fileBytesDiagnostics).toContain('path=$.volumes[0].chapters[0].files[0].bytes');
  });

  it('preserves exact error paths across collections and skips null diagnostics on rejected payloads', () => {
    clearDiagnostics();
    expectPayloadError(
      () => normalizeSeriesDetail({ chapters: null, volumes: undefined }),
      '$',
      'object',
    );
    expect(getDiagnosticCount()).toBe(0);

    expectPayloadError(
      () =>
        normalizeSeriesDetail({
          chapters: [chapter()],
          volumes: [{ id: 10, chapters: 'not-an-array' }],
        }),
      '$.volumes[0].chapters',
      'string',
    );
    expectPayloadError(
      () =>
        normalizeSeriesDetail({
          chapters: [chapter()],
          volumes: [{ id: 10, chapters: [chapter({ files: [null] })] }],
        }),
      '$.volumes[0].chapters[0].files[0]',
      'null',
    );
    expectPayloadError(
      () =>
        normalizeSeriesDetail({
          chapters: [chapter()],
          volumes: [
            {
              id: 10,
              chapters: [
                chapter({
                  format: 88,
                  files: [{ id: 30, format: 'bad', bytes: 2048, extension: null }],
                }),
              ],
            },
          ],
        }),
      '$.volumes[0].chapters[0].files[0].format',
      'string',
    );
    expectPayloadError(
      () =>
        normalizeSeriesDetail({
          chapters: [chapter()],
          volumes: [{ id: 10, chapters: [chapter({ files: [{ format: 3 }] })] }],
        }),
      '$.volumes[0].chapters[0].files[0].id',
      'missing',
    );
    expectPayloadError(
      () =>
        normalizeSeriesDetail({
          chapters: [chapter()],
          specials: [chapter({ volumeId: undefined })],
        }),
      '$.specials[0].volumeId',
      'missing',
    );
  });

  it('reuses clean multi-EPUB chapters across collections and invalidates cache when file metadata differs', () => {
    const multiFiles = [
      {
        id: 2114,
        format: 3,
        bytes: 1955734,
        pages: 5,
        extension: '.epub',
        filePath: '/srv/a/pg16163-images-3.epub',
      },
      {
        id: 2115,
        format: 3,
        bytes: 2169759,
        pages: 4,
        extension: '.epub',
        filePath: '/srv/a/Vol-3-Media.epub',
      },
    ];
    const reused = normalizeSeriesDetail({
      chapters: [chapter({ id: 1406, volumeId: 188, files: multiFiles })],
      volumes: [
        {
          id: 188,
          chapters: [
            chapter({
              id: 1406,
              volumeId: undefined,
              files: [
                { ...multiFiles[0], pages: '5', filePath: 'C:\\Books\\pg16163-images-3.epub' },
                { ...multiFiles[1], pages: '4', fileName: 'Vol-3-Media.epub', filePath: undefined },
              ],
            }),
          ],
        },
      ],
    });
    expect(reused.volumes![0]!.chapters[0]).toBe(reused.chapters[0]);

    const differing = normalizeSeriesDetail({
      chapters: [
        chapter({
          id: 1407,
          volumeId: 188,
          files: [
            { id: 2116, format: 3, bytes: 820000, pages: 10, extension: '.epub' },
            { id: 2117, format: 4, bytes: 9500000, pages: 300, extension: '.pdf' },
          ],
        }),
      ],
      specials: [
        chapter({
          id: 1407,
          volumeId: 188,
          files: [{ id: 2116, format: 3, bytes: 820000, pages: 10, extension: '.epub' }],
        }),
      ],
      storylineChapters: [
        chapter({
          id: 1407,
          volumeId: 188,
          files: [
            {
              id: 2116,
              format: 3,
              bytes: 820000,
              pages: 12,
              extension: '.epub',
              filePath: '/srv/other.epub',
            },
          ],
        }),
      ],
    });
    expect(differing.chapters[0]!.hasMultipleFiles).toBe(true);
    expect(differing.specials[0]!.hasMultipleFiles).toBeUndefined();
    expect(differing.storylineChapters[0]!.files[0]).toMatchObject({
      pages: 12,
      fileName: 'other.epub',
    });
  });

  it('short-circuits Kavita unread sentinel timestamps without calling Date.parse', () => {
    const parseSpy = vi.spyOn(Date, 'parse');

    const normalizedDetail = normalizeSeriesDetail({
      ...issue51VolumeDetail,
      specials: [chapter({ id: 99, lastReadingProgressUtc: '0001-01-01T00:00:00Z' })],
    });
    const normalizedSeries = normalizeSeriesPage([
      series({
        created: '0001-01-01T00:00:00',
        latestReadDate: '0001-01-01T00:00:00Z',
      }),
    ]);

    expect(parseSpy).not.toHaveBeenCalled();
    expect(normalizedDetail.volumes![0]!.chapters[0]!.lastReadingProgressUtc).toBe(
      '0001-01-01T00:00:00',
    );
    expect(normalizedDetail.specials[0]!.lastReadingProgressUtc).toBe('0001-01-01T00:00:00Z');
    expect(normalizedSeries[0]!.latestReadDate).toBe('0001-01-01T00:00:00Z');
  });

  it('preserves 7-tick unread sentinels and accepts 7-tick zoneless UTC dates on chapters', () => {
    const parseSpy = vi.spyOn(Date, 'parse');
    const sentinelDetail = normalizeSeriesDetail(
      detail({
        chapters: [chapter({ id: 101, lastReadingProgressUtc: '0001-01-01T00:00:00.0000000' })],
      }),
    );
    expect(parseSpy).not.toHaveBeenCalled();
    expect(sentinelDetail.chapters[0]!.lastReadingProgressUtc).toBe('0001-01-01T00:00:00.0000000');

    const tickDetail = normalizeSeriesDetail(
      detail({
        chapters: [
          chapter({ id: 102, lastReadingProgressUtc: '2026-09-04T10:00:00.1234567' }),
          chapter({ id: 103, lastReadingProgressUtc: '2024-02-29T16:30:00+02:00' }),
          chapter({ id: 104, lastReadingProgressUtc: '2026-02-30T10:00:00Z' }),
        ],
      }),
    );
    expect(tickDetail.chapters[0]!.lastReadingProgressUtc).toBe('2026-09-04T10:00:00.1234567');
    expect(tickDetail.chapters[1]!.lastReadingProgressUtc).toBe('2024-02-29T16:30:00+02:00');
    expect(tickDetail.chapters[2]!.lastReadingProgressUtc).toBeNull();
    expect(getDiagnosticCount()).toBe(1);
    expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).toContain(
      'path=$.chapters[2].lastReadingProgressUtc',
    );
  });
});

describe('normalizeKavitaUtcTimestamp', () => {
  it.each(['America/Los_Angeles', 'UTC', 'Asia/Tokyo'])(
    'normalizes zoneless, leap-day, 7-tick, and offset timestamps identically in %s',
    (timeZone) => {
      const previousTz = process.env.TZ;
      process.env.TZ = timeZone;
      try {
        expect(normalizeKavitaUtcTimestamp('2026-09-04T10:00:00')).toBe('2026-09-04T10:00:00.000Z');
        expect(normalizeKavitaUtcTimestamp('2024-02-29')).toBe('2024-02-29T00:00:00.000Z');
        expect(normalizeKavitaUtcTimestamp('2024-02-29T14:30:00.1234567')).toBe(
          '2024-02-29T14:30:00.123Z',
        );
        expect(normalizeKavitaUtcTimestamp('2000-02-29T23:59:59Z')).toBe(
          '2000-02-29T23:59:59.000Z',
        );
        expect(normalizeKavitaUtcTimestamp('2024-03-01T01:30:00+02:00')).toBe(
          '2024-02-29T23:30:00.000Z',
        );
        expect(normalizeKavitaUtcTimestamp('2024-02-29T23:30:00-0200')).toBe(
          '2024-03-01T01:30:00.000Z',
        );
        expect(normalizeKavitaUtcTimestamp('2026-09-04 10:00:00.1234567')).toBe(
          '2026-09-04T10:00:00.123Z',
        );
        expect(normalizeKavitaUtcTimestamp('2026-09-04T10:00:00.9999999')).toBe(
          '2026-09-04T10:00:00.999Z',
        );
        expect(normalizeKavitaUtcTimestamp('2026-09-04T10:00:00.1234567Z')).toBe(
          '2026-09-04T10:00:00.123Z',
        );
        expect(normalizeKavitaUtcTimestamp('2026-09-04T12:00:00.1234567+02:00')).toBe(
          '2026-09-04T10:00:00.123Z',
        );
        expect(normalizeKavitaUtcTimestamp('2026-09-04T02:00:00-08:00')).toBe(
          '2026-09-04T10:00:00.000Z',
        );
      } finally {
        if (previousTz === undefined) delete process.env.TZ;
        else process.env.TZ = previousTz;
      }
    },
  );

  it.each([
    null,
    undefined,
    '',
    '   ',
    'not-a-date',
    '2026',
    '2026/02/28',
    '2026-2-5',
    'February 30, 2026',
    'hello 2026-01-01',
    '2026-01-01Z',
    '2026-00-10T10:00:00Z',
    '2026-13-01T10:00:00',
    '2026-01-00T10:00:00Z',
    '2026-02-30',
    '2026-02-30T10:00:00',
    '2026-02-30T10:00:00Z',
    '2024-02-30T10:00:00Z',
    '2025-02-29T10:00:00Z',
    '1900-02-29T10:00:00Z',
    '2026-04-31T10:00:00Z',
    '2026-09-31T10:00:00Z',
    '2026-09-04T24:00:00Z',
    '2026-09-04T10:60:00Z',
    '2026-09-04T10:00:60Z',
    '2026-09-04T10:00:00+24:00',
    '2026-09-04T10:00:00+02:60',
    '0000-06-15T00:00:00Z',
    '0001-01-01',
    '0001-01-01T00:00:00',
    '0001-01-01T00:00:00Z',
    '0001-01-01T00:00:00.0000000',
    '0001-01-02T01:00:00+02:00',
    '0000-12-31T16:00:00-08:00',
  ])('maps empty, malformed, impossible-calendar, and sentinel timestamp %j to null', (value) => {
    expect(normalizeKavitaUtcTimestamp(value)).toBeNull();
  });
});

describe('normalizeReadingLists, normalizeReadingListItems, and normalizeCollections', () => {
  it('normalizes reading lists and collections with fallback titles', () => {
    expect(
      normalizeReadingLists([
        {
          id: '12',
          title: '  Hugo Winners  ',
          promoted: true,
          itemCount: '4',
          summary: 'Selected novels',
        },
        { id: 15, title: '   ' },
      ]),
    ).toEqual([
      { id: 12, title: 'Hugo Winners', promoted: true, itemCount: 4 },
      { id: 15, title: 'Reading List 15', promoted: false, itemCount: 0 },
    ]);

    expect(
      normalizeCollections([
        { id: '9', title: '  Space Opera  ', promoted: true, itemCount: 7 },
        { id: 10, title: null },
      ]),
    ).toEqual([
      { id: 9, title: 'Space Opera', promoted: true, itemCount: 7 },
      { id: 10, title: 'Collection 10', promoted: false, itemCount: 0 },
    ]);
  });

  it('sorts reading list items by curated order and drops known non-EPUB media', () => {
    const items = normalizeReadingListItems([
      { id: 1, order: 2, seriesId: 20, chapterId: 200, seriesFormat: 3 },
      { id: 2, order: 0, seriesId: 10, chapterId: 100, format: 3 },
      { id: 3, order: 1, seriesId: 99, chapterId: 990, seriesFormat: 1 },
      { id: 4, order: 1, seriesId: 30, chapterId: 0 },
    ]);

    expect(items).toEqual([
      { id: 2, order: 0, seriesId: 10, chapterId: 100 },
      { id: 4, order: 1, seriesId: 30, chapterId: 0 },
      { id: 1, order: 2, seriesId: 20, chapterId: 200, seriesFormat: 3 },
    ]);
  });

  it('tracks whether reading list and collection itemCount was explicitly supplied without fallback', () => {
    const lists = normalizeReadingLists([
      { id: 1, title: 'Explicit Zero', itemCount: 0 },
      { id: 2, title: 'Explicit Zero String', promoted: true, itemCount: '0' },
      { id: 3, title: 'Explicit Positive', itemCount: '3' },
      { id: 4, title: 'Omitted Count' },
      { id: 5, title: 'Null Count', itemCount: null },
      { id: 6, title: 'Malformed Count', itemCount: 'unknown' },
    ]);
    expect(lists).toEqual([
      { id: 1, title: 'Explicit Zero', promoted: false, itemCount: 0 },
      { id: 2, title: 'Explicit Zero String', promoted: true, itemCount: 0 },
      { id: 3, title: 'Explicit Positive', promoted: false, itemCount: 3 },
      { id: 4, title: 'Omitted Count', promoted: false, itemCount: 0 },
      { id: 5, title: 'Null Count', promoted: false, itemCount: 0 },
      { id: 6, title: 'Malformed Count', promoted: false, itemCount: 0 },
    ]);
    expect(lists.map((list) => hasKnownShelfItemCount(list))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);

    const collections = normalizeCollections([
      { id: 1, title: 'Explicit Zero', itemCount: 0 },
      { id: 2, title: 'Explicit Zero String', promoted: true, itemCount: '0' },
      { id: 3, title: 'Omitted Count' },
      { id: 4, title: 'Null Count', itemCount: null },
      { id: 5, title: 'Malformed Count', itemCount: 'unknown' },
    ]);
    expect(collections.map((collection) => hasKnownShelfItemCount(collection))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

it('normalizes optional cover metadata and rechecks nested chapter cache entries', () => {
  const parseSpy = vi.spyOn(Date, 'parse');
  const [normalizedSeries] = normalizeSeriesPage([
    series({
      created: '0001-01-01T00:00:00',
      latestReadDate: '0001-01-01T00:00:00Z',
      hasCoverImage: false,
      coverImageLocked: true,
      lastModifiedUtc: '0001-01-01T00:00:00Z',
      lastFolderScanned: '0001-01-01T00:00:00',
    }),
  ]);
  expect(parseSpy).not.toHaveBeenCalled();
  parseSpy.mockRestore();

  const normalizedDetail = normalizeSeriesDetail(
    detail({
      chapters: [chapter({ coverImage: 'flat-cover.webp', hasCoverImage: true })],
      volumes: [
        {
          id: 10,
          hasCoverImage: true,
          coverImageLocked: false,
          coverImage: 'volume-cover.webp',
          lastModifiedUtc: '2026-09-10T12:00:00Z',
          lastFolderScanned: '2026-09-10T11:30:00Z',
          chapters: [
            chapter({
              coverImage: 'chapter-cover.webp',
              hasCoverImage: false,
              coverImageLocked: true,
              lastModifiedUtc: '2026-09-11T08:15:00Z',
              lastFolderScanned: '2026-09-11T08:00:00Z',
            }),
          ],
        },
      ],
    }),
  );

  expect(normalizedSeries).toMatchObject({
    hasCoverImage: false,
    coverImageLocked: true,
    lastFolderScanned: '0001-01-01T00:00:00',
  });
  expect('lastModifiedUtc' in normalizedSeries!).toBe(false);
  expect(normalizedDetail.volumes![0]).toMatchObject({
    hasCoverImage: true,
    coverImageLocked: false,
    coverImage: 'volume-cover.webp',
    lastModifiedUtc: '2026-09-10T12:00:00Z',
    lastFolderScanned: '2026-09-10T11:30:00Z',
  });
  expect(normalizedDetail.chapters[0]!.coverImage).toBe('flat-cover.webp');
  expect(normalizedDetail.volumes![0]!.chapters[0]).toMatchObject({
    coverImage: 'chapter-cover.webp',
    hasCoverImage: false,
    coverImageLocked: true,
    lastModifiedUtc: '2026-09-11T08:15:00Z',
    lastFolderScanned: '2026-09-11T08:00:00Z',
  });
});

it('drops malformed cover metadata without copying raw values into diagnostics', () => {
  const secret = 'PRIVATE-COVER-SECRET-991';
  const [normalizedSeries] = normalizeSeriesPage([
    series({
      hasCoverImage: 'yes',
      coverImageLocked: { secret },
      lastModifiedUtc: `not-a-date-${secret}`,
      lastFolderScanned: 42,
    }),
  ]);
  const normalizedDetail = normalizeSeriesDetail({
    chapters: [chapter({ coverImage: 'flat-cover.webp', hasCoverImage: true })],
    specials: [],
    storylineChapters: [],
    volumes: [
      {
        id: 10,
        hasCoverImage: 'invalid',
        coverImage: { secret },
        lastModifiedUtc: `bad-${secret}`,
        chapters: [chapter({ coverImage: 'chapter-cover.webp', hasCoverImage: false })],
      },
    ],
  });

  expect(normalizedSeries!.hasCoverImage).toBeUndefined();
  expect(normalizedSeries!.coverImageLocked).toBeUndefined();
  expect('lastModifiedUtc' in normalizedSeries!).toBe(false);
  expect(normalizedSeries!.lastFolderScanned).toBeUndefined();
  expect(normalizedDetail.volumes![0]!.hasCoverImage).toBeUndefined();
  expect(normalizedDetail.volumes![0]!.coverImage).toBeUndefined();
  expect(normalizedDetail.volumes![0]!.lastModifiedUtc).toBeUndefined();
  expect(normalizedDetail.chapters[0]!.coverImage).toBe('flat-cover.webp');
  expect(normalizedDetail.volumes![0]!.chapters[0]!.coverImage).toBe('chapter-cover.webp');
  expect(normalizedDetail.volumes![0]!.chapters[0]!.hasCoverImage).toBe(false);
  expect(JSON.stringify({ normalizedSeries, normalizedDetail })).not.toContain(secret);
  expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).not.toContain(secret);
});

describe('normalizeSeriesMetadata', () => {
  it('normalizes SeriesMetadataDto summary, writers, genres, and tags while ignoring unrelated fields', () => {
    clearDiagnostics();
    const metadata = normalizeSeriesMetadata({
      id: 14,
      seriesId: 82,
      summary: '<p>Curated series synopsis from Kavita Web.</p>',
      writers: [{ id: 1, name: 'George Rawlinson' }, { name: 'Ursula K. Le Guin' }],
      genres: [
        { id: 1, title: '  History ' },
        { id: 2, title: 'history' },
        { id: 3, title: '   ' },
        { id: 4, title: 'Sci-Fi' },
      ],
      tags: [
        { id: 10, title: 'Space Opera' },
        { id: 11, title: ' space opera ' },
        { id: 12, title: 'Classic' },
      ],
      releaseYear: 1885,
    });

    expect(metadata).toEqual({
      summary: '<p>Curated series synopsis from Kavita Web.</p>',
      writers: [{ name: 'George Rawlinson' }, { name: 'Ursula K. Le Guin' }],
      genres: ['History', 'Sci-Fi'],
      tags: ['Space Opera', 'Classic'],
    });
    expect(getDiagnosticCount()).toBe(0);
  });

  it('defaults omitted or null summary, writers, genres, and tags without recording diagnostics', () => {
    clearDiagnostics();
    expect(normalizeSeriesMetadata({})).toEqual({
      summary: '',
      writers: [],
      genres: [],
      tags: [],
    });
    expect(
      normalizeSeriesMetadata({ summary: null, writers: null, genres: null, tags: null }),
    ).toEqual({
      summary: '',
      writers: [],
      genres: [],
      tags: [],
    });
    expect(getDiagnosticCount()).toBe(0);
  });

  it('records sanitized validation diagnostics on malformed summary, writers, genres, and tags without leaking values', () => {
    clearDiagnostics();
    const secret = 'PRIVATE-SERIES-METADATA-772';
    const nonArrayFields = normalizeSeriesMetadata({
      summary: { secret },
      writers: secret,
      genres: secret,
      tags: { secret },
    });
    expect(nonArrayFields).toEqual({ summary: '', writers: [], genres: [], tags: [] });

    const mixedFields = normalizeSeriesMetadata({
      summary: 'Valid summary',
      writers: [{ name: 'Octavia E. Butler' }, { name: 42, secret }, secret, null],
      genres: [{ title: 'Sci-Fi' }, { title: 99, secret }, secret, null],
      tags: [{ title: 'Hugo Winner' }, { title: false, secret }, 123],
    });
    expect(mixedFields).toEqual({
      summary: 'Valid summary',
      writers: [{ name: 'Octavia E. Butler' }],
      genres: ['Sci-Fi'],
      tags: ['Hugo Winner'],
    });

    const exported = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(exported).toContain('endpoint=/api/Series/metadata');
    expect(exported).toContain('path=$.summary');
    expect(exported).toContain('path=$.writers');
    expect(exported).toContain('path=$.writers[1]');
    expect(exported).toContain('path=$.writers[2]');
    expect(exported).toContain('path=$.writers[3]');
    expect(exported).toContain('path=$.genres');
    expect(exported).toContain('path=$.genres[1]');
    expect(exported).toContain('path=$.genres[2]');
    expect(exported).toContain('path=$.genres[3]');
    expect(exported).toContain('path=$.tags');
    expect(exported).toContain('path=$.tags[1]');
    expect(exported).toContain('path=$.tags[2]');
    expect(exported).not.toContain(secret);
  });

  it.each([
    [null, 'null'],
    [[], 'array'],
    ['text', 'string'],
    [42, 'number'],
  ] as const)('rejects non-object root payload (%s)', (payload, actualType) => {
    clearDiagnostics();
    let caught: unknown;
    try {
      normalizeSeriesMetadata(payload);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KavitaPayloadError);
    expect(caught).toMatchObject({
      path: '$',
      expected: 'object',
      actualType,
    });
    expect(getDiagnosticCount()).toBe(0);
  });
});
