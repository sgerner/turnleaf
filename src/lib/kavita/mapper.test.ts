import { expect, it } from 'vitest';
import { bookActionsLabel, distinctBookSeries, openBookLabel } from '../a11y/book-labels';
import { buildBookArchiveTarget } from '../downloads/epub-validation';
import { issue51VolumeDetail } from './fixtures/issue-51-volume-detail';
import {
  bookCoverKey,
  computeCoverKey,
  coverSlotKey,
  mapSeriesToBooks,
  parseCoverKey,
} from './mapper';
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
    expectedLastReadAt: '2026-09-04T10:00:00.000Z',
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

it('retains nested chapter volumeTitle when a preferred flat row omits it while keeping flat field precedence', () => {
  const series = {
    id: 19,
    name: 'Legend of the Galactic Heroes',
    libraryId: 1,
    format: 3,
    pages: 600,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;

  const duplicateRepresentationFixture = normalizeSeriesDetail({
    chapters: [
      {
        id: 1901,
        volumeId: 2901,
        title: 'Book -100000',
        titleName: '',
        pages: 240,
        pagesRead: 45,
        summary: '<p>Flat summary wins</p>',
        format: 3,
        files: [{ id: 3901, bytes: 4096, extension: '.epub', format: 3 }],
        writers: [{ name: 'Yoshiki Tanaka' }],
        lastReadingProgressUtc: '2026-09-10T12:00:00Z',
      },
      {
        id: 1902,
        volumeId: 2902,
        title: 'Book -100000',
        titleName: '',
        volumeTitle: 'Flat Explicit Volume II',
        pages: 260,
        pagesRead: 0,
        summary: '<p>Second flat summary</p>',
        format: 3,
        files: [{ id: 3902, bytes: 8192, extension: '.epub', format: 3 }],
        writers: [{ name: 'Yoshiki Tanaka' }],
        lastReadingProgressUtc: '0001-01-01T00:00:00Z',
      },
    ],
    storylineChapters: [
      {
        id: 1903,
        volumeId: 2903,
        title: 'Book Legend of the Galactic Heroes',
        titleName: 'Legend of the Galactic Heroes',
        pages: 280,
        pagesRead: 10,
        summary: '<p>Storyline flat summary</p>',
        format: 3,
        files: [{ id: 3903, bytes: 6144, extension: '.epub', format: 3 }],
        writers: [{ name: 'Yoshiki Tanaka' }],
        lastReadingProgressUtc: '2026-09-11T12:00:00Z',
      },
    ],
    volumes: [
      {
        id: 2901,
        name: '1',
        minNumber: 1,
        chapters: [
          {
            id: 1901,
            volumeId: 9999,
            title: 'Nested Title Ignored',
            titleName: 'Nested TitleName Ignored',
            volumeTitle: 'Dawn (Volume 1)',
            pages: 999,
            pagesRead: 0,
            summary: '<p>Nested summary ignored</p>',
            format: 3,
            files: [{ id: 9901, bytes: 1024, extension: '.epub', format: 3 }],
            writers: [{ name: 'Nested Writer Ignored' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00Z',
          },
        ],
      },
      {
        id: 2902,
        name: '2',
        minNumber: 2,
        chapters: [
          {
            id: 1902,
            volumeId: 2902,
            title: 'Book -100000',
            titleName: '',
            volumeTitle: 'Nested Volume II Ignored',
            pages: 260,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 3902, bytes: 8192, extension: '.epub', format: 3 }],
            writers: [{ name: 'Yoshiki Tanaka' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00Z',
          },
        ],
      },
      {
        id: 2903,
        chapters: [
          {
            id: 1903,
            volumeId: 2903,
            title: 'Book Legend of the Galactic Heroes',
            titleName: 'Legend of the Galactic Heroes',
            volumeTitle: 'Endurance (Volume 3)',
            pages: 280,
            pagesRead: 10,
            summary: '<p>Nested storyline summary</p>',
            format: 3,
            files: [{ id: 3903, bytes: 6144, extension: '.epub', format: 3 }],
            writers: [{ name: 'Yoshiki Tanaka' }],
            lastReadingProgressUtc: '2026-09-11T12:00:00Z',
          },
        ],
      },
    ],
  });

  const books = mapSeriesToBooks('primary', series, duplicateRepresentationFixture);
  expect(books).toHaveLength(3);
  expect(books[0]).toMatchObject({
    id: 'primary:19:1901',
    volumeId: 2901,
    chapterId: 1901,
    title: 'Dawn (Volume 1)',
    author: 'Yoshiki Tanaka',
    series: 'Legend of the Galactic Heroes',
    descriptionHtml: '<p>Flat summary wins</p>',
    pages: 240,
    pagesRead: 45,
    lastReadAt: '2026-09-10T12:00:00.000Z',
    fileSize: 4096,
  });
  expect(books[1]).toMatchObject({
    id: 'primary:19:1902',
    volumeId: 2902,
    chapterId: 1902,
    title: 'Flat Explicit Volume II',
    series: 'Legend of the Galactic Heroes',
    fileSize: 8192,
  });
  expect(books[2]).toMatchObject({
    id: 'primary:19:1903',
    volumeId: 2903,
    chapterId: 1903,
    title: 'Endurance (Volume 3)',
    series: 'Legend of the Galactic Heroes',
    descriptionHtml: '<p>Storyline flat summary</p>',
    pagesRead: 10,
    lastReadAt: '2026-09-11T12:00:00.000Z',
    fileSize: 6144,
  });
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
  expect(books.map((book) => book.id)).toEqual([
    'primary:82:1406:2114',
    'primary:82:1406:2115',
    'primary:82:1407',
    'primary:82:1409',
    'primary:82:1408',
  ]);
  expect(books.map((book) => book.chapterId)).toEqual([1406, 1406, 1407, 1409, 1408]);
  expect(books.map((book) => book.title)).toEqual([
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (pg16163-images-3)',
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (The-Seven-Great-Monarchies-Of-The-Ancient-Eastern-World-Vol-3-Media)',
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 5',
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6',
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 7',
  ]);
  expect(books.slice(0, 2)).toMatchObject([
    {
      id: 'primary:82:1406:2114',
      fileId: 2114,
      pages: 5,
      fileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    },
    {
      id: 'primary:82:1406:2115',
      fileId: 2115,
      pages: 4,
      fileSize: 2169759,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
    },
  ]);
  expect(books.map((book) => book.series)).toEqual(Array(5).fill(series.name));
  expect(distinctBookSeries(books[0]!)).toBe(series.name);
  expect(openBookLabel(books[0]!)).toBe(
    'Open The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (pg16163-images-3), by George Rawlinson, The Seven Great Monarchies Of The Ancient Eastern World',
  );
});

it('suppresses -100000 and bare Book placeholders and formats numeric volume labels as Volume N', () => {
  const series = {
    id: 21,
    name: 'Spice and Wolf',
    libraryId: 1,
    format: 3,
    pages: 500,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;

  const detail = normalizeSeriesDetail({
    volumes: [
      {
        id: 201,
        name: '1',
        minNumber: 1,
        chapters: [
          {
            id: 301,
            volumeId: 201,
            title: 'Book -100000',
            titleName: '',
            volumeTitle: '1',
            pages: 240,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 401, bytes: 1000, extension: '.epub', format: 3 }],
            writers: [{ name: 'Isuna Hasekura' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00',
          },
        ],
      },
      {
        id: 202,
        name: '2',
        minNumber: 2,
        chapters: [
          {
            id: 302,
            volumeId: 202,
            title: 'Book',
            titleName: '',
            pages: 260,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 402, bytes: 1000, extension: '.epub', format: 3 }],
            writers: [{ name: 'Isuna Hasekura' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00',
          },
        ],
      },
      {
        id: 203,
        name: '-100000',
        minNumber: 1.5,
        chapters: [
          {
            id: 303,
            volumeId: 203,
            title: 'Volume -100000',
            titleName: '',
            volumeTitle: '-100000',
            pages: 180,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 403, bytes: 1000, extension: '.epub', format: 3 }],
            writers: [{ name: 'Isuna Hasekura' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00',
          },
        ],
      },
    ],
  });

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books.map((book) => [book.id, book.title, book.series])).toEqual([
    ['primary:21:301', 'Volume 1', 'Spice and Wolf'],
    ['primary:21:302', 'Volume 2', 'Spice and Wolf'],
    ['primary:21:303', 'Volume 1.5', 'Spice and Wolf'],
  ]);
  expect(openBookLabel(books[0]!)).toBe('Open Volume 1, by Isuna Hasekura, Spice and Wolf');
  expect(bookActionsLabel(books[1]!)).toBe(
    'Book actions for Volume 2, by Isuna Hasekura, Spice and Wolf',
  );
});

it('falls back to series.name or Book <id> for standalone untitled loose-leaf EPUBs', () => {
  const namedSeries = {
    id: 22,
    name: 'Standalone Novel',
    libraryId: 1,
    format: 3,
    pages: 180,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: null,
  } satisfies KavitaSeries;
  const unnamedSeries = { ...namedSeries, id: 23, name: null } satisfies KavitaSeries;

  const looseLeafDetail = normalizeSeriesDetail({
    volumes: [
      {
        id: 220,
        name: '-100000',
        minNumber: -100000,
        chapters: [
          {
            id: 320,
            volumeId: 220,
            title: 'Book -100000',
            titleName: '',
            volumeTitle: '-100000',
            pages: 180,
            pagesRead: 90,
            summary: '',
            format: 3,
            files: [{ id: 420, bytes: 2048, extension: '.epub', format: 3 }],
            writers: [],
            lastReadingProgressUtc: '2026-09-05T12:00:00Z',
          },
        ],
      },
    ],
  });

  const [namedBook] = mapSeriesToBooks('primary', namedSeries, looseLeafDetail);
  expect(namedBook).toMatchObject({
    id: 'primary:22:320',
    title: 'Standalone Novel',
    series: null,
  });
  expect(distinctBookSeries(namedBook!)).toBeNull();
  expect(openBookLabel({ ...namedBook!, downloadPath: 'books/primary-22-320.epub' })).toBe(
    'Open Standalone Novel, downloaded for offline reading, 50% complete',
  );

  const [unnamedBook] = mapSeriesToBooks('primary', unnamedSeries, looseLeafDetail);
  expect(unnamedBook).toMatchObject({
    id: 'primary:23:320',
    title: 'Book 320',
    series: null,
  });
});

it('disambiguates multi-volume books when titleName repeats series.name and keeps book.series', () => {
  const series = {
    id: 24,
    name: 'Ascendance of a Bookworm',
    libraryId: 1,
    format: 3,
    pages: 600,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;

  const detail = normalizeSeriesDetail({
    specials: [
      {
        id: 340,
        volumeId: 240,
        title: 'Ascendance of a Bookworm',
        titleName: 'Ascendance of a Bookworm',
        volumeTitle: '-100000',
        pages: 100,
        pagesRead: 0,
        summary: '',
        format: 3,
        files: [{ id: 440, bytes: 1000, extension: '.epub', format: 3 }],
        writers: [{ name: 'Miya Kazuki' }],
        lastReadingProgressUtc: '0001-01-01T00:00:00',
      },
    ],
    volumes: [
      {
        id: 241,
        name: '1',
        minNumber: 1,
        chapters: [
          {
            id: 341,
            volumeId: 241,
            title: 'Book Ascendance of a Bookworm',
            titleName: 'Ascendance of a Bookworm',
            volumeTitle: '1',
            pages: 250,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 441, bytes: 1000, extension: '.epub', format: 3 }],
            writers: [{ name: 'Miya Kazuki' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00',
          },
        ],
      },
      {
        id: 242,
        // Kavita FormatBookVolumeName can copy TitleName into volume.name while minNumber stays 2.
        name: 'Ascendance of a Bookworm',
        minNumber: 2,
        chapters: [
          {
            id: 342,
            volumeId: 242,
            title: 'Book Ascendance of a Bookworm',
            titleName: 'Ascendance of a Bookworm',
            volumeTitle: 'Ascendance of a Bookworm',
            pages: 250,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [{ id: 442, bytes: 1000, extension: '.epub', format: 3 }],
            writers: [{ name: 'Miya Kazuki' }],
            lastReadingProgressUtc: '0001-01-01T00:00:00',
          },
        ],
      },
    ],
  });

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books.map((book) => [book.chapterId, book.title, book.series])).toEqual([
    [340, 'Ascendance of a Bookworm', 'Ascendance of a Bookworm'],
    [341, 'Volume 1', 'Ascendance of a Bookworm'],
    [342, 'Volume 2', 'Ascendance of a Bookworm'],
  ]);
  expect(distinctBookSeries(books[0]!)).toBeNull();
  expect(distinctBookSeries(books[1]!)).toBe('Ascendance of a Bookworm');
  expect(openBookLabel(books[0]!)).toBe('Open Ascendance of a Bookworm, by Miya Kazuki');
  expect(openBookLabel(books[1]!)).toBe('Open Volume 1, by Miya Kazuki, Ascendance of a Bookworm');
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
    { chapterId: 120, pagesRead: 12, lastReadAt: '2026-09-04T10:00:00.000Z' },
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

it('resolves volumeNumber from parent volumes even when chapters also appear in flat arrays and filters sentinels', () => {
  const series = {
    id: 50,
    name: 'Chronicles',
    libraryId: 1,
    format: 3,
    pages: 200,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const flatChapter = {
    id: 501,
    title: 'Second Volume',
    titleName: 'Second Volume',
    volumeId: 52,
    pages: 100,
    pagesRead: 0,
    summary: '',
    format: 3,
    sortOrder: 2,
    minNumber: -100_000,
    files: [{ id: 501, bytes: 2048, extension: '.epub', format: 3 }],
    writers: [{ name: 'Author' }],
  };
  const specialChapter = {
    id: 502,
    title: 'Side Story',
    titleName: 'Side Story',
    volumeId: 53,
    pages: 40,
    pagesRead: 0,
    summary: '',
    format: 3,
    sortOrder: 100_000,
    minNumber: 100_000,
    isSpecial: true,
    files: [{ id: 502, bytes: 1024, extension: '.epub', format: 3 }],
    writers: [{ name: 'Author' }],
  };
  const detail = {
    chapters: [flatChapter],
    specials: [specialChapter],
    volumes: [{ id: 52, minNumber: 2, number: 2, chapters: [flatChapter] }],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toMatchObject([
    {
      chapterId: 501,
      volumeNumber: 2,
      sortOrder: 2,
      minNumber: null,
    },
    {
      chapterId: 502,
      volumeNumber: null,
      sortOrder: null,
      minNumber: null,
    },
  ]);
});

it('computes distinct per-chapter coverKeys across volumes, shares keys across sibling EPUBs, and updates revisions only on cover metadata changes', () => {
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
  expect(keys).toHaveLength(5);
  expect(keys[0]).toBe(keys[1]);
  const distinctKeys = [...new Set(keys)];
  expect(distinctKeys).toHaveLength(4);
  expect(distinctKeys[0]).toMatch(/^s82-v188-c1406\.cvs--[a-z0-9]+$/);
  expect(distinctKeys[1]).toMatch(/^s82-v189-c1407\.cvs--[a-z0-9]+$/);
  expect(distinctKeys[2]).toMatch(/^s82-v191-c1409\.cvs--[a-z0-9]+$/);
  expect(distinctKeys[3]).toMatch(/^s82-v190-c1408\.cvs--[a-z0-9]+$/);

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
  expect(coverSlotKey(keys[0]!)).toBe('s82-v188-c1406');
  expect(coverSlotKey(chapterCoverUpdated)).toBe('s82-v188-c1406');
  expect(coverSlotKey(volumeCoverUpdated)).toBe('s82-v188-c1406');
  expect(distinctKeys.map((key) => coverSlotKey(key ?? ''))).toEqual([
    's82-v188-c1406',
    's82-v189-c1407',
    's82-v191-c1409',
    's82-v190-c1408',
  ]);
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

it('maps only EPUB files from mixed-format chapters and indexes EPUB siblings independently', () => {
  const series = {
    id: 15,
    name: 'Mixed Files',
    libraryId: 1,
    format: 3,
    pages: 30,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const detail = {
    chapters: [
      {
        id: 150,
        title: 'Collected Edition',
        titleName: 'Collected Edition',
        volumeId: 15,
        pages: 90,
        pagesRead: 12,
        summary: '',
        format: 3,
        sortOrder: 1,
        minNumber: 1,
        hasMultipleFiles: true,
        files: [
          {
            id: 900,
            fileName: 'Collected-Edition-Scan.pdf',
            bytes: 9999,
            pages: 60,
            extension: '.pdf',
            format: 4,
          },
          {
            id: 901,
            fileName: '/books/Collected Edition Main.epub',
            bytes: 3000,
            pages: 18,
            extension: '.epub',
            format: 3,
          },
          {
            id: 902,
            fileName: '/books/Collected Edition Appendix.epub',
            bytes: 1500,
            pages: 12,
            extension: '.epub',
            format: 3,
          },
        ],
        writers: [],
        lastReadingProgressUtc: '2026-09-05T10:00:00',
      },
    ],
    specials: [],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  expect(mapSeriesToBooks('primary', series, detail)).toMatchObject([
    {
      id: 'primary:15:150:901',
      fileId: 901,
      fileName: 'Collected Edition Main.epub',
      title: 'Collected Edition (Collected Edition Main)',
      pages: 18,
      pagesRead: 12,
      lastReadAt: '2026-09-05T10:00:00.000Z',
      fileSize: 3000,
      remoteFileSize: 3000,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
      sortOrder: 1,
      minNumber: 1,
    },
    {
      id: 'primary:15:150:902',
      fileId: 902,
      fileName: 'Collected Edition Appendix.epub',
      title: 'Collected Edition (Collected Edition Appendix)',
      pages: 12,
      pagesRead: 0,
      lastReadAt: null,
      fileSize: 1500,
      remoteFileSize: 1500,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
      sortOrder: 1,
      minNumber: 1,
    },
  ]);
});

it('assigns stable file-scoped IDs when Kavita reverses multi-file chapter file order', () => {
  const series = {
    id: 16,
    name: 'Order Check',
    libraryId: 1,
    format: 3,
    pages: 30,
    pagesRead: 8,
    created: '2026-09-05',
    latestReadDate: '2026-09-05T12:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const files = [
    {
      id: 1601,
      fileName: 'Order Check Main.epub',
      bytes: 2200,
      pages: 20,
      extension: '.epub',
      format: 3,
    },
    {
      id: 1602,
      fileName: 'Order Check Bonus.epub',
      bytes: 1100,
      pages: 10,
      extension: '.epub',
      format: 3,
    },
  ];
  const makeDetail = (orderedFiles: typeof files): KavitaSeriesDetail => ({
    chapters: [
      {
        id: 160,
        title: 'Order Check',
        titleName: 'Order Check',
        volumeId: 16,
        pages: 30,
        pagesRead: 8,
        summary: '',
        format: 3,
        hasMultipleFiles: true,
        files: orderedFiles,
        writers: [],
        lastReadingProgressUtc: '2026-09-05T12:00:00',
      },
    ],
    specials: [],
    volumes: [],
    storylineChapters: [],
  });

  const initial = mapSeriesToBooks('primary', series, makeDetail(files));
  const reversed = mapSeriesToBooks('primary', series, makeDetail([...files].reverse()));

  expect(initial.map((book) => ({ id: book.id, fileId: book.fileId }))).toEqual([
    { id: 'primary:16:160:1601', fileId: 1601 },
    { id: 'primary:16:160:1602', fileId: 1602 },
  ]);
  expect(
    reversed.map((book) => ({
      id: book.id,
      fileId: book.fileId,
      chapterEpubIndex: book.chapterEpubIndex,
      syncProgress: book.syncProgress,
      pagesRead: book.pagesRead,
    })),
  ).toEqual([
    {
      id: 'primary:16:160:1602',
      fileId: 1602,
      chapterEpubIndex: 1,
      syncProgress: false,
      pagesRead: 0,
    },
    {
      id: 'primary:16:160:1601',
      fileId: 1601,
      chapterEpubIndex: 0,
      syncProgress: true,
      pagesRead: 8,
    },
  ]);
});

it('disambiguates sibling EPUB titles across path, stem, prefix, suffix, and duplicate file names', () => {
  const series = {
    id: 17,
    name: 'Archive Permutations',
    libraryId: 1,
    format: 3,
    pages: 40,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const detail = {
    chapters: [
      {
        id: 170,
        title: 'Collected Story',
        titleName: 'Collected Story',
        volumeId: 17,
        pages: 20,
        pagesRead: 0,
        summary: '',
        format: 3,
        hasMultipleFiles: true,
        files: [
          {
            id: 1701,
            fileName: 'C:\\Library\\Collected Story\\Collected Story.epub',
            bytes: 1000,
            pages: 10,
            extension: '.epub',
            format: 3,
          },
          {
            id: 1702,
            fileName: '/library/Collected Story/Bonus_Notes — Collected Story.epub',
            bytes: 1200,
            pages: 10,
            extension: '.epub',
            format: 3,
          },
          {
            id: 1703,
            fileName: '   ',
            bytes: 900,
            pages: 0,
            extension: '.epub',
            format: 3,
          },
        ],
        writers: [],
      },
      {
        id: 171,
        title: 'Duplicate Basenames',
        titleName: 'Duplicate Basenames',
        volumeId: 17,
        pages: 20,
        pagesRead: 0,
        summary: '',
        format: 3,
        hasMultipleFiles: true,
        files: [
          {
            id: 1711,
            fileName: '/disc-1/Duplicate Basenames.epub',
            bytes: 1000,
            pages: 10,
            extension: '.epub',
            format: 3,
          },
          {
            id: 1712,
            fileName: '/disc-2/duplicate basenames.epub',
            bytes: 1000,
            pages: 10,
            extension: '.epub',
            format: 3,
          },
        ],
        writers: [],
      },
    ],
    specials: [],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books.map((book) => book.title)).toEqual([
    'Collected Story (Collected Story)',
    'Collected Story (Bonus_Notes — Collected Story)',
    'Collected Story (File 3)',
    'Duplicate Basenames (Duplicate Basenames)',
    'Duplicate Basenames (duplicate basenames)',
  ]);
  expect(books[2]).toMatchObject({
    id: 'primary:17:170:1703',
    fileName: null,
    pages: 0,
  });

  const duplicateSiblings = books.slice(3);
  expect(buildBookArchiveTarget(duplicateSiblings[0]!, books)).toEqual({
    multiEpub: true,
    epubIndex: 0,
    fileName: 'Duplicate Basenames.epub',
    expectedByteSize: 1000,
    ambiguous: true,
  });
});

it('normalizes 7-tick zoneless, leap-day, and offset chapter dates to canonical UTC while rejecting February 30 and preserving unread sentinels', () => {
  const series = normalizeSeriesPage([{ id: 15, libraryId: 1, format: 3, pages: 40 }])[0]!;
  const detail = normalizeSeriesDetail({
    chapters: [
      {
        id: 150,
        volumeId: 15,
        pages: 40,
        pagesRead: 10,
        lastReadingProgressUtc: '2026-09-04T10:00:00.9876543',
        files: [{ id: 150, format: 3, bytes: 1000 }],
      },
      {
        id: 151,
        volumeId: 15,
        pages: 40,
        pagesRead: 0,
        lastReadingProgressUtc: '0001-01-01T00:00:00.0000000',
        files: [{ id: 151, format: 3, bytes: 1000 }],
      },
      {
        id: 152,
        volumeId: 15,
        pages: 40,
        pagesRead: 14,
        lastReadingProgressUtc: '2024-02-29T16:30:00+02:00',
        files: [{ id: 152, format: 3, bytes: 1000 }],
      },
      {
        id: 153,
        volumeId: 15,
        pages: 40,
        pagesRead: 20,
        lastReadingProgressUtc: '2026-02-30T10:00:00Z',
        files: [{ id: 153, format: 3, bytes: 1000 }],
      },
    ],
  });

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books).toMatchObject([
    {
      chapterId: 150,
      pagesRead: 10,
      lastReadAt: '2026-09-04T10:00:00.987Z',
    },
    {
      chapterId: 151,
      pagesRead: 0,
      lastReadAt: null,
    },
    {
      chapterId: 152,
      pagesRead: 14,
      lastReadAt: '2024-02-29T14:30:00.000Z',
    },
    {
      chapterId: 153,
      pagesRead: 20,
      lastReadAt: null,
      remoteReadDateKnown: false,
    },
  ]);
  expect(books[0]?.remoteReadDateKnown).toBeUndefined();
  expect(books[1]?.remoteReadDateKnown).toBeUndefined();
  expect(books[2]?.remoteReadDateKnown).toBeUndefined();
});
