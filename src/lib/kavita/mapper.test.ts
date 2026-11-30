import { expect, it } from 'vitest';
import { issue51VolumeDetail } from './fixtures/issue-51-volume-detail';
import { bookCoverKey, computeCoverKey, mapSeriesToBooks, parseCoverKey } from './mapper';
import { normalizeSeriesPage, normalizeSeriesDetail } from './normalization';
import type { KavitaSeries, KavitaSeriesDetail } from './types';

it.each([
  {
    label: 'both omitted',
    pagesRead: null,
    lastReadingProgressUtc: null,
    expectedPagesRead: 0,
    expectedLastReadAt: null,
    hasProgressFlag: true,
    hasReadDateFlag: true,
  },
  {
    label: 'explicit zero and unread sentinel',
    pagesRead: 0,
    lastReadingProgressUtc: '0001-01-01T00:00:00',
    expectedPagesRead: 0,
    expectedLastReadAt: null,
    hasProgressFlag: false,
    hasReadDateFlag: false,
  },
  {
    label: 'known progress with omitted read date',
    pagesRead: 6,
    lastReadingProgressUtc: null,
    expectedPagesRead: 6,
    expectedLastReadAt: null,
    hasProgressFlag: false,
    hasReadDateFlag: true,
  },
  {
    label: 'omitted progress with known read date',
    pagesRead: null,
    lastReadingProgressUtc: '2026-09-04T10:00:00Z',
    expectedPagesRead: 0,
    expectedLastReadAt: '2026-09-04T10:00:00Z',
    hasProgressFlag: true,
    hasReadDateFlag: false,
  },
])(
  'carries unknown progress flags and omits known markers ($label)',
  ({
    pagesRead,
    lastReadingProgressUtc,
    expectedPagesRead,
    expectedLastReadAt,
    hasProgressFlag,
    hasReadDateFlag,
  }) => {
    const series = normalizeSeriesPage([{ id: 1, libraryId: 1, format: 3 }])[0]!;
    const detail = normalizeSeriesDetail({
      volumes: [
        {
          id: 7,
          chapters: [
            {
              id: 9,
              pagesRead,
              lastReadingProgressUtc,
              files: [{ id: 9, format: 3 }],
            },
          ],
        },
      ],
    });
    const book = mapSeriesToBooks('primary', series, detail)[0]!;
    expect(book.pagesRead).toBe(expectedPagesRead);
    expect(book.lastReadAt).toBe(expectedLastReadAt);
    expect('remoteProgressKnown' in book).toBe(hasProgressFlag);
    expect('remoteReadDateKnown' in book).toBe(hasReadDateFlag);
    expect(book.remoteProgressKnown).toBe(hasProgressFlag ? false : undefined);
    expect(book.remoteReadDateKnown).toBe(hasReadDateFlag ? false : undefined);
    expect(book.volumeId).toBe(7);
  },
);

it('maps a Kavita standalone EPUB special into one local book', () => {
  const series = {
    id: 7,
    name: 'Seascraper',
    libraryId: 1,
    format: 3,
    pages: 16,
    pagesRead: 8,
    created: '2026-06-12',
    latestReadDate: '2026-06-20',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const special = {
    id: 7,
    title: 'Seascraper',
    titleName: 'Seascraper',
    volumeId: 7,
    pages: 16,
    pagesRead: 8,
    summary: '<p>Sea.</p>',
    format: 3,
    files: [{ id: 7, bytes: 799783, extension: '.epub', format: 3 }],
    writers: [{ name: 'Benjamin Wood' }],
    lastReadingProgressUtc: '2026',
  };
  const detail = {
    chapters: [],
    specials: [special],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;
  expect(mapSeriesToBooks('primary', series, detail)).toHaveLength(1);
  expect(mapSeriesToBooks('primary', series, detail)[0]).toMatchObject({
    id: 'primary:7:7',
    author: 'Benjamin Wood',
    chapterId: 7,
    fileSize: 799783,
  });
});

it('maps every EPUB chapter nested in Kavita volumes', () => {
  const series = {
    id: 82,
    name: 'The Seven Great Monarchies',
    libraryId: 1,
    format: 3,
    pages: 25,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const chapter = (
    id: number,
    volumeId: number,
    titleName: string,
  ): KavitaSeriesDetail['chapters'][number] => ({
    id,
    title: `Book ${titleName}`,
    titleName,
    volumeId,
    pages: 10,
    pagesRead: 0,
    summary: '',
    format: 3,
    files: [{ id, bytes: 1000 + id, extension: '.epub', format: 3 }],
    writers: [{ name: 'George Rawlinson' }],
    lastReadingProgressUtc: '0001-01-01T00:00:00',
  });
  const detail = {
    chapters: [],
    specials: [],
    volumes: [
      { id: 188, chapters: [chapter(1406, 188, 'Vol 3')] },
      { id: 189, chapters: [chapter(1407, 189, 'Vol 5')] },
    ],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail).map((book) => book.id)).toEqual([
    'primary:82:1406',
    'primary:82:1407',
  ]);
});

it('deduplicates a chapter exposed both flat and inside its volume', () => {
  const series = {
    id: 9,
    name: 'A Series',
    libraryId: 1,
    format: 3,
    pages: 10,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const chapter = {
    id: 90,
    title: 'Book One',
    titleName: 'Book One',
    volumeId: 9,
    pages: 10,
    pagesRead: 0,
    summary: '',
    format: 3,
    files: [{ id: 90, bytes: 900, extension: '.epub', format: 3 }],
    writers: [],
    lastReadingProgressUtc: '0001-01-01T00:00:00',
  };
  const detail = {
    chapters: [chapter],
    specials: [],
    volumes: [{ id: 9, chapters: [chapter] }],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toHaveLength(1);
});

it('prefers flat collections in order and keeps non-EPUB chapter IDs out of seen', () => {
  const series = {
    id: 9,
    name: 'A Series',
    libraryId: 1,
    format: 3,
    pages: 10,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const makeChapter = (
    id: number,
    titleName: string,
    overrides: Partial<KavitaSeriesDetail['chapters'][number]> = {},
  ): KavitaSeriesDetail['chapters'][number] => ({
    id,
    title: titleName,
    titleName,
    volumeId: 9,
    pages: 10,
    pagesRead: 0,
    summary: '',
    format: 3,
    files: [{ id, bytes: 900, extension: '.epub', format: 3 }],
    writers: [{ name: 'Author One' }, { name: 'Author Two' }],
    lastReadingProgressUtc: '0001-01-01T00:00:00Z',
    ...overrides,
  });

  const detail = {
    chapters: [
      makeChapter(90, 'From Chapters'),
      makeChapter(92, 'Archive Placeholder', {
        format: 1,
        files: [{ id: 920, bytes: 500, extension: '.cbz', format: 1 }],
      }),
      makeChapter(93, 'Empty Files Placeholder', {
        files: [{ id: 930, bytes: 500, extension: '.pdf', format: 4 }],
      }),
    ],
    specials: [makeChapter(90, 'From Specials'), makeChapter(91, 'From Specials')],
    storylineChapters: [
      makeChapter(91, 'From Storyline'),
      makeChapter(92, 'EPUB After Non-EPUB Format'),
    ],
    volumes: [
      {
        id: 9,
        chapters: [
          makeChapter(90, 'From Volume'),
          makeChapter(91, 'From Volume'),
          makeChapter(93, 'EPUB After Non-EPUB File'),
        ],
      },
    ],
  } satisfies KavitaSeriesDetail;

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books.map((book) => [book.chapterId, book.title, book.lastReadAt, book.author])).toEqual([
    [90, 'From Chapters', null, 'Author One, Author Two'],
    [91, 'From Specials', null, 'Author One, Author Two'],
    [92, 'EPUB After Non-EPUB Format', null, 'Author One, Author Two'],
    [93, 'EPUB After Non-EPUB File', null, 'Author One, Author Two'],
  ]);
  expect(books.every((book) => book.remoteReadDateKnown === undefined)).toBe(true);
});

it('maps the minimized volume-only payload reported in issue #51', () => {
  const series = {
    id: 82,
    name: 'The Seven Great Monarchies Of The Ancient Eastern World',
    libraryId: 1,
    format: 3,
    pages: 44,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;

  const books = mapSeriesToBooks('primary', series, issue51VolumeDetail);
  expect(books.map((book) => book.chapterId)).toEqual([1406, 1407, 1409, 1408]);
  expect(books.map((book) => book.series)).toEqual(Array(4).fill(series.name));
});

it('keeps chapter progress and dates separate from series aggregates', () => {
  const series = {
    id: 12,
    name: 'Mixed Progress',
    libraryId: 1,
    format: 3,
    pages: 20,
    pagesRead: 12,
    created: '2026-09-05',
    latestReadDate: '2026-09-06T10:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const chapter = (
    id: number,
    pagesRead: number,
    lastReadingProgressUtc: string,
  ): KavitaSeriesDetail['chapters'][number] => ({
    id,
    title: `Book ${id}`,
    titleName: `Book ${id}`,
    volumeId: id,
    pages: 20,
    pagesRead,
    summary: '',
    format: 3,
    files: [{ id, bytes: 1000, extension: '.epub', format: 3 }],
    writers: [],
    lastReadingProgressUtc,
  });
  const detail = {
    chapters: [],
    specials: [],
    volumes: [
      { id: 12, chapters: [chapter(120, 12, '2026-09-04T10:00:00')] },
      { id: 13, chapters: [chapter(121, 0, '0001-01-01T00:00:00')] },
    ],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toMatchObject([
    { chapterId: 120, pagesRead: 12, lastReadAt: '2026-09-04T10:00:00' },
    { chapterId: 121, pagesRead: 0, lastReadAt: null },
  ]);
});

it('keeps absent chapter progress unknown rather than applying a series aggregate', () => {
  const series = {
    id: 13,
    name: 'Missing Progress',
    libraryId: 1,
    format: 3,
    pages: 20,
    pagesRead: 12,
    created: '2026-09-05',
    latestReadDate: '2026-09-06T10:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const chapter = {
    id: 130,
    title: 'Book 130',
    titleName: 'Book 130',
    volumeId: 13,
    pages: 20,
    format: 3,
    files: [{ id: 130, bytes: 1000, extension: '.epub', format: 3 }],
    writers: [],
    summary: '',
  };
  const detail = {
    chapters: [],
    specials: [],
    volumes: [{ id: 13, chapters: [chapter] }],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)[0]).toMatchObject({
    pagesRead: 0,
    lastReadAt: null,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });
});

it('maps EPUBs when Kavita omits optional names, covers, or file extensions', () => {
  const series = {
    id: 14,
    name: null,
    libraryId: 1,
    format: 3,
    pages: 20,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: null,
  } satisfies KavitaSeries;
  const chapter = {
    id: 140,
    title: '',
    titleName: '',
    volumeId: 14,
    pages: 20,
    pagesRead: 0,
    summary: '',
    format: null,
    files: [{ id: 140, bytes: 1000, extension: null, format: 3 }],
    writers: [],
  };
  const detail = {
    chapters: [chapter],
    specials: [],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toMatchObject([
    {
      chapterId: 140,
      title: 'Book 140',
      series: null,
      fileSize: 1000,
    },
  ]);
});

it('computes distinct per-book coverKeys across volumes and updates revisions only on cover metadata changes', () => {
  const series = {
    id: 82,
    name: 'The Seven Great Monarchies Of The Ancient Eastern World',
    libraryId: 1,
    format: 3,
    pages: 44,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'series.webp',
  } satisfies KavitaSeries;

  const books = mapSeriesToBooks('primary', series, issue51VolumeDetail);
  const keys = books.map((book) => bookCoverKey(book));
  expect(keys).toHaveLength(4);
  expect(new Set(keys).size).toBe(4);
  expect(keys[0]).toMatch(/^s82-v188-c1406\.cvs--[a-z0-9]+$/);
  expect(keys[1]).toMatch(/^s82-v189-c1407\.cvs--[a-z0-9]+$/);
  expect(keys[2]).toMatch(/^s82-v191-c1409\.cvs--[a-z0-9]+$/);
  expect(keys[3]).toMatch(/^s82-v190-c1408\.cvs--[a-z0-9]+$/);

  const firstChapter = issue51VolumeDetail.volumes[0]!.chapters[0]!;
  const firstVolume = issue51VolumeDetail.volumes[0]!;
  const progressOnlyChanged = computeCoverKey(
    series,
    {
      ...firstChapter,
      pagesRead: 9,
      lastReadingProgressUtc: '2026-09-12T10:00:00Z',
    },
    firstVolume,
  );
  expect(progressOnlyChanged).toBe(keys[0]);

  const chapterCoverUpdated = computeCoverKey(
    series,
    {
      ...firstChapter,
      lastModifiedUtc: '2026-09-12T10:00:00Z',
    },
    firstVolume,
  );
  expect(chapterCoverUpdated).not.toBe(keys[0]);

  const volumeCoverUpdated = computeCoverKey(series, firstChapter, {
    ...firstVolume,
    coverImage: 'volume-188-v2.webp',
  });
  expect(volumeCoverUpdated).not.toBe(keys[0]);
  expect(volumeCoverUpdated).not.toBe(chapterCoverUpdated);
});

it('encodes skipped cover scopes for zero volumeId and hasCoverImage === false', () => {
  const series = {
    id: 82,
    name: 'Monarchies',
    libraryId: 1,
    format: 3,
    pages: 10,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: null,
    hasCoverImage: true,
  } satisfies KavitaSeries;
  const chapter = {
    ...issue51VolumeDetail.volumes[0]!.chapters[0]!,
    volumeId: 0,
    hasCoverImage: false,
  };

  const key = computeCoverKey(series, chapter);
  expect(parseCoverKey(key)).toMatchObject({
    seriesId: 82,
    volumeId: 0,
    chapterId: 1406,
    chapterAllowed: false,
    volumeAllowed: false,
    seriesAllowed: true,
  });

  const noneKey = computeCoverKey({ ...series, hasCoverImage: false }, chapter);
  expect(
    bookCoverKey({ seriesId: 82, volumeId: 0, chapterId: 1406, coverKey: noneKey }),
  ).toBeNull();
});

it('derives stable chapterKey markers while keeping composite server:series:chapter IDs', () => {
  const series = {
    id: 42,
    name: 'Hainish Cycle',
    libraryId: 1,
    format: 3,
    pages: 20,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: null,
  } satisfies KavitaSeries;
  const detail = {
    chapters: [],
    specials: [
      {
        id: 100,
        title: 'Replaced Filename v1',
        titleName: 'The Dispossessed',
        volumeId: 420,
        pages: 10,
        pagesRead: 0,
        summary: '',
        format: 3,
        isbn: '978-0-06-105488-4',
        range: 'the-dispossessed-v1.epub',
        number: '-100000',
        isSpecial: true,
        files: [{ id: 100, bytes: 153600, extension: '.epub', format: 3 }],
        writers: [{ name: 'Ursula K. Le Guin' }],
      },
      {
        id: 101,
        title: 'Book 2',
        titleName: 'Book 2',
        volumeId: 421,
        pages: 12,
        pagesRead: 0,
        summary: '',
        format: 3,
        number: '2',
        range: 'Book 2',
        files: [{ id: 101, bytes: 160000, extension: '.epub', format: 3 }],
        writers: [{ name: 'Ursula K. Le Guin' }],
      },
    ],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toMatchObject([
    {
      id: 'primary:42:100',
      chapterKey: 'isbn:9780061054884',
      remoteFileSize: 153600,
    },
    {
      id: 'primary:42:101',
      chapterKey: 'number:2',
      remoteFileSize: 160000,
    },
  ]);
});
