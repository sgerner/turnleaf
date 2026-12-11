import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { bookActionsLabel, distinctBookSeries, openBookLabel } from '../a11y/book-labels';
import { writersOfBook } from '../database/shelves';
import {
  buildBookArchiveTarget,
  EpubValidationError,
  prepareDownloadedEpub,
} from '../downloads/epub-validation';
import { createIssue51MutatedDetail, issue51SeriesSummary } from './fixtures/issue-51-catalog';
import { issue51VolumeDetail } from './fixtures/issue-51-volume-detail';
import {
  bookCoverKey,
  computeCoverKey,
  coverSlotKey,
  formatMappedBookId,
  hasCompleteSeriesSummary,
  indexCoverKeysBySlot,
  mapSeriesToBooks,
  matchesSeriesFingerprint,
  mergeBooksBatch,
  parseCoverKey,
  partitionSeriesDelta,
  remapCatalogBooksToServer,
  seriesDetailNeedsMetadata,
  toSeriesFingerprint,
} from './mapper';
import { normalizeSeriesPage, normalizeSeriesDetail } from './normalization';
import type { KavitaSeries, KavitaSeriesDetail, KavitaSeriesMetadata } from './types';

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

it('maps normalized Kavita sequence metadata and removes loose-leaf/special sentinels', () => {
  const series = {
    id: 82,
    name: 'A Series',
    libraryId: 1,
    format: 3,
    pages: 20,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
  } satisfies KavitaSeries;
  const chapter = (id: number, volumeId: number, sequence: Record<string, unknown> = {}) => ({
    id,
    volumeId,
    title: `Chapter ${id}`,
    titleName: `Chapter ${id}`,
    pages: 10,
    pagesRead: 0,
    summary: '',
    format: 3,
    files: [{ id, format: 3, bytes: 1000, extension: '.epub' }],
    writers: [],
    lastReadingProgressUtc: null,
    ...sequence,
  });
  const detail = normalizeSeriesDetail({
    chapters: [],
    specials: [chapter(4, 104, { sortOrder: 100_000, minNumber: 100_000 })],
    volumes: [
      {
        id: 101,
        minNumber: 2.5,
        chapters: [chapter(1, 101, { sortOrder: 2.75, minNumber: 2 })],
      },
      {
        id: 102,
        minNumber: 100_000,
        number: 3.5,
        chapters: [chapter(2, 102)],
      },
      {
        id: 103,
        minNumber: -100_000,
        chapters: [chapter(3, 103, { sortOrder: -100_000, minNumber: 100_000 })],
      },
    ],
    storylineChapters: [],
  });

  const books = mapSeriesToBooks('primary', series, detail);
  const byChapter = new Map(books.map((book) => [book.chapterId, book]));
  expect(byChapter.get(1)).toMatchObject({ sortOrder: 2.75, minNumber: 2, volumeNumber: 2.5 });
  expect(byChapter.get(2)?.volumeNumber).toBe(3.5);
  expect(byChapter.get(3)).toMatchObject({ sortOrder: null, minNumber: null, volumeNumber: null });
  expect(byChapter.get(4)).toMatchObject({ sortOrder: null, minNumber: null, volumeNumber: null });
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
  expect(books).toHaveLength(5);
  expect(books.map((book) => book.chapterId)).toEqual([1406, 1406, 1407, 1409, 1408]);
  expect(books.map((book) => book.fileId)).toEqual([2114, 2115, 2116, 2118, 2117]);
  expect(books.map((book) => book.id)).toEqual([
    'primary:82:1406:2114',
    'primary:82:1406:2115',
    'primary:82:1407',
    'primary:82:1409',
    'primary:82:1408',
  ]);
  expect(books.map((book) => book.pages)).toEqual([5, 4, 16, 8, 11]);
  expect(books.map((book) => book.fileSize)).toEqual([
    1955734, 2169759, 10039970, 2902733, 6659250,
  ]);
  expect(books[0]).toMatchObject({
    id: 'primary:82:1406:2114',
    fileId: 2114,
    fileName: 'pg16163-images-3.epub',
    title: 'The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (pg16163-images-3)',
    pages: 5,
    fileSize: 1955734,
    remoteFileSize: 1955734,
    chapterEpubIndex: 0,
    multiFileChapter: true,
    syncProgress: false,
  });
  expect(books[1]).toMatchObject({
    id: 'primary:82:1406:2115',
    fileId: 2115,
    fileName: 'The-Seven-Great-Monarchies-Of-The-Ancient-Eastern-World-Vol-3-Media.epub',
    title:
      'The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (The-Seven-Great-Monarchies-Of-The-Ancient-Eastern-World-Vol-3-Media)',
    pages: 4,
    pagesRead: 0,
    lastReadAt: null,
    fileSize: 2169759,
    remoteFileSize: 2169759,
    chapterEpubIndex: 1,
    multiFileChapter: true,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });
  expect(books[2]?.title).toBe('The Seven Great Monarchies Of The Ancient Eastern World, Vol 5');
  expect(books.map((book) => book.series)).toEqual(Array(5).fill(series.name));
  expect(distinctBookSeries(books[0]!)).toBe(series.name);
  expect(openBookLabel(books[0]!)).toBe(
    'Open The Seven Great Monarchies Of The Ancient Eastern World, Vol 3 (pg16163-images-3), by George Rawlinson, The Seven Great Monarchies Of The Ancient Eastern World, 1.9 MB',
  );
  expect(openBookLabel(books[2]!)).toBe(
    'Open The Seven Great Monarchies Of The Ancient Eastern World, Vol 5, by George Rawlinson, The Seven Great Monarchies Of The Ancient Eastern World, 9.6 MB',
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
  expect(openBookLabel(books[0]!)).toBe('Open Volume 1, by Isuna Hasekura, Spice and Wolf, 1 KB');
  expect(bookActionsLabel(books[1]!)).toBe(
    'Book actions for Volume 2, by Isuna Hasekura, Spice and Wolf, 1 KB',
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
    'Open Standalone Novel, downloaded for offline reading, 50% complete, 2 KB',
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
  expect(openBookLabel(books[0]!)).toBe('Open Ascendance of a Bookworm, by Miya Kazuki, 1 KB');
  expect(openBookLabel(books[1]!)).toBe(
    'Open Volume 1, by Miya Kazuki, Ascendance of a Bookworm, 1 KB',
  );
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
  expect(mapSeriesToBooks('primary', series, detail)[0]?.writers).toBeUndefined();
});

it('populates deduplicated credited writers while preserving joined author display text', () => {
  const series = {
    id: 21,
    name: 'Expanse',
    libraryId: 1,
    format: 3,
    pages: 500,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'cover.png',
  } satisfies KavitaSeries;
  const detail = {
    chapters: [
      {
        id: 210,
        title: 'Leviathan Wakes',
        titleName: 'Leviathan Wakes',
        volumeId: 21,
        pages: 500,
        pagesRead: 0,
        summary: '',
        format: 3,
        files: [{ id: 210, bytes: 2048, extension: '.epub', format: 3 }],
        writers: [
          { name: '  Daniel Abraham  ' },
          { name: 'Ty Franck' },
          { name: 'Daniel Abraham' },
          { name: '   ' },
        ],
      },
    ],
    specials: [],
    volumes: [],
    storylineChapters: [],
  } satisfies KavitaSeriesDetail;

  const [book] = mapSeriesToBooks('primary', series, detail);
  expect(book?.author).toBe('Daniel Abraham, Ty Franck');
  expect(book?.writers).toEqual(['Daniel Abraham', 'Ty Franck']);
});

it('detects series summary changes across pages, pagesRead, latestReadDate, lastChapterAddedUtc, and cover metadata', () => {
  const baseline: KavitaSeries = {
    id: 21,
    name: 'Foundation',
    libraryId: 1,
    format: 3,
    pages: 320,
    pagesRead: 40,
    created: '2026-01-01T00:00:00Z',
    latestReadDate: '2026-02-01T00:00:00Z',
    lastChapterAddedUtc: '2026-01-15T00:00:00Z',
    coverImage: 'cover.png',
  };
  const saved = toSeriesFingerprint(baseline);
  expect(matchesSeriesFingerprint(saved, toSeriesFingerprint({ ...baseline }))).toBe(true);
  expect(matchesSeriesFingerprint(saved, toSeriesFingerprint({ ...baseline, pages: 321 }))).toBe(
    false,
  );
  expect(matchesSeriesFingerprint(saved, toSeriesFingerprint({ ...baseline, pagesRead: 41 }))).toBe(
    false,
  );
  expect(
    matchesSeriesFingerprint(
      saved,
      toSeriesFingerprint({ ...baseline, latestReadDate: '2026-02-02T00:00:00Z' }),
    ),
  ).toBe(false);
  expect(
    matchesSeriesFingerprint(
      saved,
      toSeriesFingerprint({ ...baseline, lastChapterAddedUtc: '2026-02-10T00:00:00Z' }),
    ),
  ).toBe(false);
  expect(
    matchesSeriesFingerprint(
      saved,
      toSeriesFingerprint({ ...baseline, coverImage: 'cover-v2.png' }),
    ),
  ).toBe(false);
  expect(
    matchesSeriesFingerprint(saved, toSeriesFingerprint({ ...baseline, hasCoverImage: false })),
  ).toBe(false);
  expect(
    matchesSeriesFingerprint(
      saved,
      toSeriesFingerprint({ ...baseline, lastFolderScanned: '2026-02-12T00:00:00Z' }),
    ),
  ).toBe(false);

  const withoutLocalBooks = partitionSeriesDelta([baseline], {
    fingerprints: new Map([[baseline.id, saved]]),
    seriesIdsWithBooks: new Set(),
  });
  expect(withoutLocalBooks.seriesToFetch).toEqual([baseline]);
  expect(withoutLocalBooks.unchangedSeriesIds.size).toBe(0);

  const withLocalBooks = partitionSeriesDelta([baseline], {
    fingerprints: new Map([[baseline.id, saved]]),
    seriesIdsWithBooks: new Set([baseline.id]),
  });
  expect(withLocalBooks.seriesToFetch).toEqual([]);
  expect(withLocalBooks.unchangedSeriesIds).toEqual(new Set([baseline.id]));
  expect(withLocalBooks.allLocalSeriesUnchanged).toBe(true);

  expect(hasCompleteSeriesSummary(baseline)).toBe(true);
  const missingCreated: KavitaSeries = { ...baseline, created: '' };
  expect(hasCompleteSeriesSummary(missingCreated)).toBe(false);
  expect(
    matchesSeriesFingerprint(
      toSeriesFingerprint(missingCreated),
      toSeriesFingerprint(missingCreated),
    ),
  ).toBe(false);
  const missingPagesRead: KavitaSeries = {
    id: baseline.id,
    name: 'Foundation',
    libraryId: baseline.libraryId,
    format: 3,
    pages: baseline.pages,
    created: baseline.created,
    latestReadDate: baseline.latestReadDate,
    coverImage: 'cover.png',
  };
  expect(hasCompleteSeriesSummary(missingPagesRead)).toBe(false);
  expect(hasCompleteSeriesSummary({ ...baseline, format: -1 })).toBe(false);
});

it('merges progressive book batches by book ID without duplicating entries', () => {
  const bookA = mapSeriesToBooks(
    'server',
    {
      id: 1,
      name: 'Alpha',
      libraryId: 1,
      format: 3,
      pages: 50,
      pagesRead: 0,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '',
      coverImage: null,
    },
    {
      chapters: [
        {
          id: 10,
          title: 'Alpha',
          titleName: 'Alpha',
          volumeId: 1,
          pages: 50,
          pagesRead: 0,
          summary: '',
          format: 3,
          files: [{ id: 10, bytes: 500, extension: '.epub', format: 3 }],
          writers: [],
        },
      ],
      specials: [],
      volumes: [],
      storylineChapters: [],
    },
  )[0]!;
  const bookB = { ...bookA, id: 'server:2:20', seriesId: 2, chapterId: 20, title: 'Beta' };
  const merged = mergeBooksBatch(
    [bookA],
    [{ ...bookA, pagesRead: 25, title: 'Alpha Revised' }, bookB],
  );
  expect(merged).toHaveLength(2);
  expect(merged.find((book) => book.id === bookA.id)).toMatchObject({
    pagesRead: 25,
    title: 'Alpha Revised',
  });
  expect(merged.find((book) => book.id === bookB.id)).toMatchObject({ title: 'Beta' });
});

it('propagates known hasCoverImage flags from SeriesDto, honors sub-covers, and leaves omitted values undefined', () => {
  const detail = normalizeSeriesDetail({
    volumes: [
      {
        id: 1,
        chapters: [
          { id: 101, files: [{ id: 101, format: 3, bytes: 512, extension: '.epub' }] },
          { id: 102, files: [{ id: 102, format: 3, bytes: 512, extension: '.epub' }] },
        ],
      },
    ],
  });
  const [withCover, withoutCover, unknownCover] = normalizeSeriesPage([
    { id: 1, libraryId: 1, format: 3, hasCoverImage: true },
    { id: 2, libraryId: 1, format: 3, hasCoverImage: false },
    { id: 3, libraryId: 1, format: 3 },
  ]);

  expect(mapSeriesToBooks('primary', withCover!, detail).map((book) => book.hasCoverImage)).toEqual(
    [true, true],
  );
  const coverlessBooks = mapSeriesToBooks('primary', withoutCover!, detail);
  expect(coverlessBooks.map((book) => book.hasCoverImage)).toEqual([false, false]);
  expect(coverlessBooks.map((book) => bookCoverKey(book))).toEqual([null, null]);
  expect(
    bookCoverKey({ seriesId: 2, volumeId: 1, chapterId: 101, hasCoverImage: false }),
  ).toBeNull();

  const subCoverDetail = normalizeSeriesDetail({
    volumes: [
      {
        id: 1,
        chapters: [
          {
            id: 101,
            hasCoverImage: true,
            files: [{ id: 101, format: 3, bytes: 512, extension: '.epub' }],
          },
          { id: 102, files: [{ id: 102, format: 3, bytes: 512, extension: '.epub' }] },
        ],
      },
    ],
  });
  const mixedBooks = mapSeriesToBooks('primary', withoutCover!, subCoverDetail);
  expect(mixedBooks.map((book) => book.hasCoverImage)).toEqual([true, false]);
  expect(bookCoverKey(mixedBooks[0]!)).toMatch(/^s2-v1-c101\.cv--/);
  expect(bookCoverKey(mixedBooks[1]!)).toBeNull();

  const unknownBooks = mapSeriesToBooks('primary', unknownCover!, detail);
  expect(unknownBooks.map((book) => book.hasCoverImage)).toEqual([undefined, undefined]);
  expect(unknownBooks.every((book) => !('hasCoverImage' in book))).toBe(true);
});

it('maps mixed EPUB-plus-PDF chapters using per-file pages and keeps chapter.pages > file.pages and sibling EPUB progress local', () => {
  const series = normalizeSeriesPage([
    {
      id: 55,
      libraryId: 1,
      format: 3,
      pages: 400,
      pagesRead: 9,
      name: 'Collected Editions',
      created: '2026-09-05T00:00:00Z',
      latestReadDate: '2026-09-06T10:00:00Z',
    },
  ])[0]!;
  const detail = normalizeSeriesDetail({
    volumes: [
      {
        id: 500,
        chapters: [
          {
            id: 5001,
            volumeId: 500,
            title: 'Volume One',
            titleName: 'Volume One',
            pages: 320,
            pagesRead: 18,
            summary: '',
            format: 3,
            lastReadingProgressUtc: '2026-09-06T10:00:00Z',
            writers: [{ name: 'Editor' }],
            files: [
              {
                id: 9001,
                format: 3,
                bytes: 512000,
                pages: 12,
                extension: '.epub',
                filePath: '/books/Collected/Volume-One-Text.epub',
              },
              {
                id: 9002,
                format: 4,
                bytes: 8400000,
                pages: 308,
                extension: '.pdf',
                filePath: '/books/Collected/Volume-One-Scan.pdf',
              },
            ],
          },
          {
            id: 5002,
            volumeId: 500,
            title: 'Volume Two',
            titleName: 'Volume Two',
            pages: 25,
            pagesRead: 9,
            summary: '',
            format: 3,
            lastReadingProgressUtc: '2026-09-06T12:00:00Z',
            writers: [{ name: 'Editor' }],
            files: [
              { id: 9003, format: 3, bytes: 300000, pages: 10, extension: '.epub' },
              { id: 9004, format: 3, bytes: 450000, pages: 15, extension: '.epub' },
            ],
          },
        ],
      },
    ],
  });

  const books = mapSeriesToBooks('primary', series, detail);
  expect(books).toHaveLength(3);
  expect(books[0]).toMatchObject({
    id: 'primary:55:5001',
    fileId: 9001,
    fileName: 'Volume-One-Text.epub',
    title: 'Volume One',
    pages: 12,
    pagesRead: 0,
    lastReadAt: null,
    fileSize: 512000,
    multiFileChapter: true,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });

  // Mixed-format chapters with chapter.pages > file.pages stay local-only regardless of remote pagesRead
  const epubInProgressDetail = structuredClone(detail);
  epubInProgressDetail.volumes![0]!.chapters[0]!.pagesRead = 5;
  const epubInProgressBooks = mapSeriesToBooks('primary', series, epubInProgressDetail);
  expect(epubInProgressBooks[0]).toMatchObject({
    pages: 12,
    pagesRead: 0,
    lastReadAt: null,
    multiFileChapter: true,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });

  const completedDetail = structuredClone(detail);
  completedDetail.volumes![0]!.chapters[0]!.pagesRead = 320;
  const completedBooks = mapSeriesToBooks('primary', series, completedDetail);
  expect(completedBooks[0]).toMatchObject({
    pages: 12,
    pagesRead: 0,
    lastReadAt: null,
    multiFileChapter: true,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });

  // Multi-file chapters where chapter.pages <= file.pages keep syncProgress enabled
  const equalPagesDetail = structuredClone(detail);
  equalPagesDetail.volumes![0]!.chapters[0]!.pages = 12;
  equalPagesDetail.volumes![0]!.chapters[0]!.pagesRead = 5;
  const equalPagesBooks = mapSeriesToBooks('primary', series, equalPagesDetail);
  expect(equalPagesBooks[0]).toMatchObject({
    pages: 12,
    pagesRead: 5,
    lastReadAt: '2026-09-06T10:00:00.000Z',
    multiFileChapter: true,
    syncProgress: true,
  });
  expect(books[1]).toMatchObject({
    id: 'primary:55:5002:9003',
    fileId: 9003,
    title: 'Volume Two (File 1)',
    pages: 10,
    pagesRead: 0,
    lastReadAt: null,
    syncProgress: false,
  });
  expect(books[2]).toMatchObject({
    id: 'primary:55:5002:9004',
    fileId: 9004,
    title: 'Volume Two (File 2)',
    pages: 15,
    pagesRead: 0,
    lastReadAt: null,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  });

  const reversedDetail = structuredClone(detail);
  reversedDetail.volumes![0]!.chapters[1]!.files.reverse();
  const reversedBooks = mapSeriesToBooks('primary', series, reversedDetail);
  expect(reversedBooks[1]).toMatchObject({
    id: 'primary:55:5002:9004',
    fileId: 9004,
    title: 'Volume Two (File 2)',
    pages: 15,
    pagesRead: 0,
    lastReadAt: null,
    chapterEpubIndex: 1,
    syncProgress: false,
  });
  expect(reversedBooks[2]).toMatchObject({
    id: 'primary:55:5002:9003',
    fileId: 9003,
    title: 'Volume Two (File 1)',
    pages: 10,
    pagesRead: 0,
    lastReadAt: null,
    chapterEpubIndex: 0,
    syncProgress: false,
  });
});

it('associates each stable fileId with its exact EPUB bytes across reversed chapter.files and ZIP entries, and rejects ambiguous metadata', async () => {
  const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
  const appendComment = (epub: Uint8Array, text: string): Uint8Array => {
    const comment = new TextEncoder().encode(text);
    const out = new Uint8Array(epub.length + comment.length);
    out.set(epub);
    out[epub.length - 2] = comment.length & 0xff;
    out[epub.length - 1] = (comment.length >>> 8) & 0xff;
    out.set(comment, epub.length);
    return out;
  };
  const makeCbz = (entries: Array<{ name: string; data: Uint8Array }>): Uint8Array => {
    const write16 = (buf: Uint8Array, pos: number, val: number) => {
      buf[pos] = val & 0xff;
      buf[pos + 1] = (val >>> 8) & 0xff;
    };
    const write32 = (buf: Uint8Array, pos: number, val: number) => {
      write16(buf, pos, val);
      write16(buf, pos + 2, val >>> 16);
    };
    const items = entries.map((entry) => ({
      name: new TextEncoder().encode(entry.name),
      compressed: new Uint8Array(deflateRawSync(entry.data)),
      size: entry.data.length,
      crc: crc32(entry.data),
    }));
    const localLen = items.reduce((sum, i) => sum + 30 + i.name.length + i.compressed.length, 0);
    const centralLen = items.reduce((sum, i) => sum + 46 + i.name.length, 0);
    const zip = new Uint8Array(localLen + centralLen + 22);
    let offset = 0;
    const offsets: number[] = [];
    for (const item of items) {
      offsets.push(offset);
      write32(zip, offset, 0x04034b50);
      write16(zip, offset + 4, 20);
      write16(zip, offset + 6, 0x800);
      write16(zip, offset + 8, 8);
      write32(zip, offset + 14, item.crc);
      write32(zip, offset + 18, item.compressed.length);
      write32(zip, offset + 22, item.size);
      write16(zip, offset + 26, item.name.length);
      offset += 30;
      zip.set(item.name, offset);
      offset += item.name.length;
      zip.set(item.compressed, offset);
      offset += item.compressed.length;
    }
    const centralOffset = offset;
    items.forEach((item, index) => {
      write32(zip, offset, 0x02014b50);
      write16(zip, offset + 4, 20);
      write16(zip, offset + 6, 20);
      write16(zip, offset + 8, 0x800);
      write16(zip, offset + 10, 8);
      write32(zip, offset + 16, item.crc);
      write32(zip, offset + 20, item.compressed.length);
      write32(zip, offset + 24, item.size);
      write16(zip, offset + 28, item.name.length);
      write32(zip, offset + 42, offsets[index]!);
      offset += 46;
      zip.set(item.name, offset);
      offset += item.name.length;
    });
    write32(zip, offset, 0x06054b50);
    write16(zip, offset + 8, items.length);
    write16(zip, offset + 10, items.length);
    write32(zip, offset + 12, centralLen);
    write32(zip, offset + 16, centralOffset);
    return zip;
  };

  const epub2114 = appendComment(baseEpub, 'edition-A');
  const epub2115SameSize = appendComment(baseEpub, 'edition-B');
  expect(epub2114.length).toBe(epub2115SameSize.length);

  const series = normalizeSeriesPage([{ id: 82, libraryId: 1, format: 3, name: 'Monarchies' }])[0]!;

  // 1. Equal byte sizes with distinct fileNames succeed across all 4 (API order x ZIP order) permutations.
  const namedForwardDetail = normalizeSeriesDetail({
    volumes: [
      {
        id: 188,
        chapters: [
          {
            id: 1406,
            volumeId: 188,
            titleName: 'Vol 3',
            format: 3,
            files: [
              {
                id: 2114,
                format: 3,
                bytes: epub2114.length,
                extension: '.epub',
                filePath: '/books/edition-a.epub',
              },
              {
                id: 2115,
                format: 3,
                bytes: epub2115SameSize.length,
                extension: '.epub',
                filePath: '/books/edition-b.epub',
              },
            ],
          },
        ],
      },
    ],
  });
  const namedReversedDetail = structuredClone(namedForwardDetail);
  namedReversedDetail.volumes![0]!.chapters[0]!.files.reverse();

  const forwardZip = makeCbz([
    { name: 'a/edition-a.epub', data: epub2114 },
    { name: 'b/edition-b.epub', data: epub2115SameSize },
  ]);
  const reversedZip = makeCbz([
    { name: 'b/edition-b.epub', data: epub2115SameSize },
    { name: 'a/edition-a.epub', data: epub2114 },
  ]);

  for (const mappedDetail of [namedForwardDetail, namedReversedDetail]) {
    const mappedBooks = mapSeriesToBooks('primary', series, mappedDetail);
    const book2114 = mappedBooks.find((book) => book.fileId === 2114)!;
    const book2115 = mappedBooks.find((book) => book.fileId === 2115)!;
    for (const archive of [forwardZip, reversedZip]) {
      const reader = async (offset: number, length: number) =>
        archive.slice(offset, offset + length);
      await expect(
        prepareDownloadedEpub(
          archive.length,
          reader,
          buildBookArchiveTarget(book2114, mappedBooks),
        ),
      ).resolves.toEqual(epub2114);
      await expect(
        prepareDownloadedEpub(
          archive.length,
          reader,
          buildBookArchiveTarget(book2115, mappedBooks),
        ),
      ).resolves.toEqual(epub2115SameSize);
    }

    // Direct top-level EPUB responses for known multi-EPUB chapters reject even when byte size matches.
    await expect(
      prepareDownloadedEpub(
        epub2114.length,
        async (offset, length) => epub2114.slice(offset, offset + length),
        buildBookArchiveTarget(book2114, mappedBooks),
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    await expect(
      prepareDownloadedEpub(
        epub2115SameSize.length,
        async (offset, length) => epub2115SameSize.slice(offset, offset + length),
        buildBookArchiveTarget(book2115, mappedBooks),
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
  }

  // Case-variant siblings Book.epub and book.epub with distinct sizes reject partial responses containing only the other sibling.
  const epub2115Larger = appendComment(baseEpub, 'vol3-secondary-larger-edition');
  const caseVariantDetail = normalizeSeriesDetail({
    volumes: [
      {
        id: 188,
        chapters: [
          {
            id: 1406,
            volumeId: 188,
            titleName: 'Vol 3',
            format: 3,
            files: [
              {
                id: 2114,
                format: 3,
                bytes: epub2114.length,
                extension: '.epub',
                filePath: '/books/ed1/Book.epub',
              },
              {
                id: 2115,
                format: 3,
                bytes: epub2115Larger.length,
                extension: '.epub',
                filePath: '/books/ed2/book.epub',
              },
            ],
          },
        ],
      },
    ],
  });
  const caseVariantBooks = mapSeriesToBooks('primary', series, caseVariantDetail);
  const upperBook = caseVariantBooks.find((book) => book.fileId === 2114)!;
  const lowerBook = caseVariantBooks.find((book) => book.fileId === 2115)!;
  const onlyLowerZip = makeCbz([{ name: 'ed2/book.epub', data: epub2115Larger }]);
  await expect(
    prepareDownloadedEpub(
      onlyLowerZip.length,
      async (offset, length) => onlyLowerZip.slice(offset, offset + length),
      buildBookArchiveTarget(upperBook, caseVariantBooks),
    ),
  ).rejects.toBeInstanceOf(EpubValidationError);
  await expect(
    prepareDownloadedEpub(
      onlyLowerZip.length,
      async (offset, length) => onlyLowerZip.slice(offset, offset + length),
      buildBookArchiveTarget(lowerBook, caseVariantBooks),
    ),
  ).resolves.toEqual(epub2115Larger);

  // 2. Ambiguous metadata (missing fileName + identical byte sizes) rejects instead of swapping bytes on reorder.
  const ambiguousDetail = normalizeSeriesDetail({
    volumes: [
      {
        id: 188,
        chapters: [
          {
            id: 1406,
            volumeId: 188,
            titleName: 'Vol 3',
            format: 3,
            files: [
              { id: 2115, format: 3, bytes: epub2115SameSize.length, extension: '.epub' },
              { id: 2114, format: 3, bytes: epub2114.length, extension: '.epub' },
            ],
          },
        ],
      },
    ],
  });
  const ambiguousBooks = mapSeriesToBooks('primary', series, ambiguousDetail);
  for (const book of ambiguousBooks) {
    for (const archive of [forwardZip, reversedZip]) {
      await expect(
        prepareDownloadedEpub(
          archive.length,
          async (offset, length) => archive.slice(offset, offset + length),
          buildBookArchiveTarget(book, ambiguousBooks),
        ),
      ).rejects.toBeInstanceOf(EpubValidationError);
    }
  }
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
  expect(keys).toHaveLength(5);
  expect(new Set(keys).size).toBe(4);
  expect(keys[0]).toMatch(/^s82-v188-c1406\.cvs--[a-z0-9]+$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toMatch(/^s82-v189-c1407\.cvs--[a-z0-9]+$/);
  expect(keys[3]).toMatch(/^s82-v191-c1409\.cvs--[a-z0-9]+$/);
  expect(keys[4]).toMatch(/^s82-v190-c1408\.cvs--[a-z0-9]+$/);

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
  expect(keys.map((key) => coverSlotKey(key ?? ''))).toEqual([
    's82-v188-c1406',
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

it('indexes active cover keys by slot in a single parse pass while preserving exclusions and first-match precedence', () => {
  const series = {
    id: 82,
    name: 'Monarchies',
    libraryId: 1,
    format: 3,
    pages: 44,
    pagesRead: 0,
    created: '2026-09-05',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: 'series.webp',
  } satisfies KavitaSeries;
  const mappedBooks = mapSeriesToBooks('primary', series, issue51VolumeDetail);
  const firstChapter = issue51VolumeDetail.volumes[0]!.chapters[0]!;
  const noneKey = computeCoverKey(
    { ...series, hasCoverImage: false },
    { ...firstChapter, volumeId: 0, hasCoverImage: false },
  );

  let coverKeyReads = 0;
  const withTrackedCoverKey = <
    T extends {
      seriesId: number;
      volumeId: number;
      chapterId: number;
      coverKey?: string | null;
      hasCoverImage?: boolean;
    },
  >(
    entry: T,
  ): T => {
    const value = entry.coverKey;
    const clone = { ...entry };
    Object.defineProperty(clone, 'coverKey', {
      enumerable: true,
      get() {
        coverKeyReads += 1;
        return value;
      },
    });
    return clone;
  };

  const catalog = [
    // Excluded coverless entries before valid entries in the same slot must not shadow valid keys
    withTrackedCoverKey({
      seriesId: 82,
      volumeId: 188,
      chapterId: 1406,
      coverKey: 's82-v188-c1406.cvs--shadowed',
      hasCoverImage: false,
    }),
    withTrackedCoverKey({
      seriesId: 82,
      volumeId: 0,
      chapterId: 1406,
      coverKey: noneKey,
    }),
    withTrackedCoverKey({
      seriesId: 82,
      volumeId: 0,
      chapterId: 1406,
      coverKey: 's82-v0-c1406.s--live',
    }),
    // Mapped multi-file chapter books (books[0] and books[1] share s82-v188-c1406)
    ...mappedBooks.map((book) => withTrackedCoverKey(book)),
    // Retained offline row appended after live books must not overwrite first valid slot key
    withTrackedCoverKey({
      seriesId: 82,
      volumeId: 188,
      chapterId: 1406,
      coverKey: 's82-v188-c1406.cvs--retained0',
    }),
    // Coverless and zero-ID exclusions
    withTrackedCoverKey({
      seriesId: 90,
      volumeId: 1,
      chapterId: 900,
      hasCoverImage: false,
    }),
    withTrackedCoverKey({
      seriesId: 0,
      volumeId: 0,
      chapterId: 0,
    }),
    // Synthesized key (no coverKey string) + duplicate synthesized slot
    withTrackedCoverKey({
      seriesId: 91,
      volumeId: 2,
      chapterId: 910,
    }),
    withTrackedCoverKey({
      seriesId: 91,
      volumeId: 2,
      chapterId: 910,
      coverKey: 's91-v2-c910.cvs--later',
    }),
    // Legacy separator keys
    withTrackedCoverKey({
      seriesId: 92,
      volumeId: 1,
      chapterId: 920,
      coverKey: 's92-v1-c920--legacy1',
    }),
    withTrackedCoverKey({
      seriesId: 93,
      volumeId: 1,
      chapterId: 930,
      coverKey: 'custom-slot:rev2',
    }),
  ];

  // Warm module export before spying on RegExp.prototype.exec
  indexCoverKeysBySlot([]);

  const mappedExecSpy = vi.spyOn(RegExp.prototype, 'exec');
  try {
    const mappedIndexed = indexCoverKeysBySlot(mappedBooks);
    expect(mappedExecSpy).toHaveBeenCalledTimes(mappedBooks.length);
    expect(mappedIndexed.size).toBe(4);
  } finally {
    mappedExecSpy.mockRestore();
  }

  const execSpy = vi.spyOn(RegExp.prototype, 'exec');
  let indexed: ReadonlyMap<string, string>;
  try {
    indexed = indexCoverKeysBySlot(catalog);
    // 9 canonical keys (noneKey + live + 5 mapped + retained0 + later) each run COVER_KEY_PATTERN once = 9;
    // 2 legacy keys each try COVER_KEY_PATTERN once + separator pattern once = 4;
    // hasCoverImage: false and synthesized keys without coverKey run 0 regexes.
    expect(execSpy).toHaveBeenCalledTimes(13);
  } finally {
    execSpy.mockRestore();
  }

  // Two entries have hasCoverImage: false and exit before reading coverKey; remaining 13 read once.
  expect(coverKeyReads).toBe(catalog.length - 2);
  expect(indexed.get('s82-v188-c1406')).toBe(mappedBooks[0]!.coverKey);
  expect(indexed.get('s82-v0-c1406')).toBe('s82-v0-c1406.s--live');
  expect(indexed.get('s82-v189-c1407')).toBe(mappedBooks[2]!.coverKey);
  expect(indexed.get('s82-v191-c1409')).toBe(mappedBooks[3]!.coverKey);
  expect(indexed.get('s82-v190-c1408')).toBe(mappedBooks[4]!.coverKey);
  expect(indexed.get('s91-v2-c910')).toBe('s91-v2-c910.cvs');
  expect(indexed.get('s92-v1-c920')).toBe('s92-v1-c920--legacy1');
  expect(indexed.get('custom-slot')).toBe('custom-slot:rev2');
  expect(indexed.has('s90-v1-c900')).toBe(false);
  expect(indexed.has('s0-v0-c0')).toBe(false);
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

it('preserves multi-file sibling EPUB IDs and single-file chapter IDs when remapping to a rotated server', () => {
  const series = normalizeSeriesPage([
    {
      id: 7,
      name: 'Collected Editions',
      libraryId: 1,
      format: 3,
      pages: 600,
      pagesRead: 0,
      created: '2026-09-01T00:00:00Z',
    },
  ])[0]!;
  const detail = normalizeSeriesDetail({
    volumes: [
      {
        id: 70,
        minNumber: 1,
        chapters: [
          {
            id: 700,
            volumeId: 70,
            title: 'Omnibus',
            pages: 600,
            pagesRead: 0,
            format: 3,
            files: [
              { id: 101, format: 3, extension: '.epub', bytes: 2048, filePath: '/books/ed-a.epub' },
              { id: 102, format: 3, extension: '.epub', bytes: 2048, filePath: '/books/ed-b.epub' },
              { id: 103, format: 3, extension: '.epub', bytes: 2048, filePath: '/books/ed-c.epub' },
            ],
          },
          {
            id: 701,
            volumeId: 70,
            title: 'Companion',
            pages: 120,
            pagesRead: 0,
            format: 3,
            files: [
              {
                id: 201,
                format: 3,
                extension: '.epub',
                bytes: 1024,
                filePath: '/books/companion.epub',
              },
            ],
          },
        ],
      },
    ],
  });

  const mapped = mapSeriesToBooks('primary', series, detail);
  expect(mapped.map((book) => book.id)).toEqual([
    'primary:7:700:101',
    'primary:7:700:102',
    'primary:7:700:103',
    'primary:7:701',
  ]);
  expect(formatMappedBookId('rotated-1', 7, 700, 101, true)).toBe('rotated-1:7:700:101');
  expect(formatMappedBookId('rotated-1', 7, 701, 201, false)).toBe('rotated-1:7:701');

  const remapped = remapCatalogBooksToServer(mapped, 'rotated-1');
  expect(remapped.map((book) => ({ id: book.id, serverId: book.serverId }))).toEqual([
    { id: 'rotated-1:7:700:101', serverId: 'rotated-1' },
    { id: 'rotated-1:7:700:102', serverId: 'rotated-1' },
    { id: 'rotated-1:7:700:103', serverId: 'rotated-1' },
    { id: 'rotated-1:7:701', serverId: 'rotated-1' },
  ]);
});
it('resolves 48 active cover slots in under 1ms across a 10,000-book catalog', () => {
  const tenThousandBooks = Array.from({ length: 10_000 }, (_, index) => {
    const id = index + 1;
    return {
      seriesId: id,
      volumeId: 1,
      chapterId: id,
      coverKey: `s${id}-v1-c${id}.cvs--r1`,
    };
  });
  const tenThousandSlotMap = indexCoverKeysBySlot(tenThousandBooks);
  expect(tenThousandSlotMap.size).toBe(10_000);

  const targetSlots = Array.from({ length: 48 }, (_, index) => {
    const id = 9_953 + index;
    return `s${id}-v1-c${id}`;
  });
  for (const slot of targetSlots) {
    expect(tenThousandSlotMap.get(slot)).toBe(`${slot}.cvs--r1`);
  }
  const start = performance.now();
  const resolved = targetSlots.map((slot) => tenThousandSlotMap.get(slot) ?? null);
  const elapsedMs = performance.now() - start;
  expect(resolved).toHaveLength(48);
  expect(elapsedMs).toBeLessThan(1);
});

it('maps Issue #51 multi-book catalog mutations while SeriesDto summary fingerprint stays unchanged', () => {
  const initialBooks = mapSeriesToBooks('primary', issue51SeriesSummary, issue51VolumeDetail);
  expect(initialBooks.map((book) => book.id)).toEqual([
    'primary:82:1406:2114',
    'primary:82:1406:2115',
    'primary:82:1407',
    'primary:82:1409',
    'primary:82:1408',
  ]);

  const savedFingerprint = toSeriesFingerprint(issue51SeriesSummary);
  expect(hasCompleteSeriesSummary(issue51SeriesSummary)).toBe(true);
  // Upstream Kavita SeriesDto has no lastModifiedUtc and keeps summary fields unchanged on chapter edits/deletes.
  expect(
    matchesSeriesFingerprint(savedFingerprint, toSeriesFingerprint({ ...issue51SeriesSummary })),
  ).toBe(true);

  const mutatedDetail = createIssue51MutatedDetail();
  const remappedBooks = mapSeriesToBooks('primary', issue51SeriesSummary, mutatedDetail);
  expect(remappedBooks.map((book) => book.id)).toEqual([
    'primary:82:1406:2114',
    'primary:82:1406:2115',
    'primary:82:1409',
    'primary:82:1408',
  ]);
  const initial1409 = initialBooks.find((book) => book.id === 'primary:82:1409')!;
  const updated1409 = remappedBooks.find((book) => book.id === 'primary:82:1409')!;
  expect(updated1409.title).toBe(
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
  );
  expect(updated1409.descriptionHtml).toBe('Revised sixth volume metadata.');
  expect(bookCoverKey(updated1409)).not.toBe(bookCoverKey(initial1409));
});

it('detects when EPUB chapters need SeriesMetadataDto and applies series fallback without overriding chapter fields', () => {
  const series: KavitaSeries = {
    id: 42,
    name: 'Earthsea Cycle',
    libraryId: 1,
    format: 3,
    pages: 600,
    pagesRead: 0,
    created: '2026-09-01T00:00:00Z',
    latestReadDate: '0001-01-01T00:00:00',
  };
  const completeDetail: KavitaSeriesDetail = {
    chapters: [],
    specials: [],
    storylineChapters: [
      // Non-EPUB chapter missing writers/summary must not trigger series metadata requests
      {
        id: 999,
        volumeId: 9,
        format: 1,
        files: [{ id: 999, format: 1, extension: '.cbz', bytes: 1024 }],
        writers: [],
        title: 'Comic Bonus',
        titleName: 'Comic Bonus',
        summary: '',
        pages: 20,
        lastReadingProgressUtc: null,
      },
    ],
    volumes: [
      {
        id: 10,
        number: 1,
        minNumber: 1,
        chapters: [
          {
            id: 101,
            volumeId: 10,
            format: 3,
            files: [{ id: 1001, format: 3, extension: '.epub', bytes: 4096 }],
            writers: [{ name: 'Ursula K. Le Guin' }],
            title: 'A Wizard of Earthsea',
            titleName: 'A Wizard of Earthsea',
            summary: '<p>Chapter OPF summary.</p>',
            pages: 200,
            lastReadingProgressUtc: null,
          },
        ],
      },
    ],
  };

  expect(seriesDetailNeedsMetadata(completeDetail)).toBe(true);
  expect(
    seriesDetailNeedsMetadata({
      chapters: [],
      specials: [],
      storylineChapters: [],
      volumes: [
        {
          id: 20,
          number: 1,
          minNumber: 1,
          chapters: [
            {
              id: 201,
              volumeId: 20,
              format: 1,
              files: [{ id: 2001, format: 1, extension: '.cbz', bytes: 4096 }],
              writers: [],
              title: 'Archive Issue',
              titleName: 'Archive Issue',
              summary: '',
              pages: 24,
              lastReadingProgressUtc: null,
            },
          ],
        },
      ],
    }),
  ).toBe(false);
  expect(
    seriesDetailNeedsMetadata({
      chapters: [],
      specials: [],
      storylineChapters: [],
      volumes: [],
    }),
  ).toBe(false);

  const mixedDetail: KavitaSeriesDetail = {
    chapters: [],
    specials: [],
    storylineChapters: [],
    volumes: [
      {
        id: 10,
        number: 1,
        minNumber: 1,
        chapters: [
          // Volume 1: OPF-sparse (both writers and summary empty/whitespace)
          {
            id: 101,
            volumeId: 10,
            format: 3,
            files: [{ id: 1001, format: 3, extension: '.epub', bytes: 4096 }],
            writers: [{ name: '   ' }],
            title: 'A Wizard of Earthsea',
            titleName: 'A Wizard of Earthsea',
            summary: '   ',
            pages: 200,
            lastReadingProgressUtc: null,
          },
        ],
      },
      {
        id: 11,
        number: 2,
        minNumber: 2,
        chapters: [
          // Volume 2: chapter writers present, summary missing
          {
            id: 102,
            volumeId: 11,
            format: 3,
            files: [{ id: 1002, format: 3, extension: '.epub', bytes: 4096 }],
            writers: [{ name: 'Chapter Co-Author' }],
            title: 'The Tombs of Atuan',
            titleName: 'The Tombs of Atuan',
            summary: '',
            pages: 200,
            lastReadingProgressUtc: null,
          },
        ],
      },
      {
        id: 12,
        number: 3,
        minNumber: 3,
        chapters: [
          // Volume 3: chapter writers missing, chapter summary present
          {
            id: 103,
            volumeId: 12,
            format: 3,
            files: [{ id: 1003, format: 3, extension: '.epub', bytes: 4096 }],
            writers: [],
            title: 'The Farthest Shore',
            titleName: 'The Farthest Shore',
            summary: '<p>Third book chapter-specific synopsis.</p>',
            pages: 200,
            lastReadingProgressUtc: null,
          },
        ],
      },
    ],
  };

  expect(seriesDetailNeedsMetadata(mixedDetail)).toBe(true);

  const seriesMetadata: KavitaSeriesMetadata = {
    summary: '<p>Series-wide curated Earthsea synopsis.</p>',
    writers: [
      { name: '  Le Guin, Ursula K. ' },
      { name: 'Le Guin, Ursula K.' },
      { name: 'Margaret Atwood' },
    ],
    genres: ['Fantasy', 'Coming of Age'],
    tags: ['Archipelago', 'Magic'],
  };

  const mapped = mapSeriesToBooks('primary', series, mixedDetail, seriesMetadata);
  expect(mapped).toHaveLength(3);

  // Volume 1 inherits both writers and summary from SeriesMetadataDto
  expect(mapped[0]).toMatchObject({
    id: 'primary:42:101',
    author: 'Le Guin, Ursula K., Margaret Atwood',
    writers: ['Le Guin, Ursula K.', 'Margaret Atwood'],
    genres: ['Fantasy', 'Coming of Age'],
    tags: ['Archipelago', 'Magic'],
    taxonomySynced: true,
    descriptionHtml: '<p>Series-wide curated Earthsea synopsis.</p>',
  });
  expect(writersOfBook(mapped[0]!)).toEqual(['Le Guin, Ursula K.', 'Margaret Atwood']);

  // OPF-complete series also receives genres, tags, and taxonomySynced without overwriting chapter fields
  const mappedComplete = mapSeriesToBooks('primary', series, completeDetail, seriesMetadata);
  expect(mappedComplete[0]).toMatchObject({
    author: 'Ursula K. Le Guin',
    descriptionHtml: '<p>Chapter OPF summary.</p>',
    genres: ['Fantasy', 'Coming of Age'],
    tags: ['Archipelago', 'Magic'],
    taxonomySynced: true,
  });

  // Volume 2 keeps chapter writers and inherits series summary
  expect(mapped[1]).toMatchObject({
    id: 'primary:42:102',
    author: 'Chapter Co-Author',
    writers: ['Chapter Co-Author'],
    descriptionHtml: '<p>Series-wide curated Earthsea synopsis.</p>',
  });
  expect(writersOfBook(mapped[1]!)).toEqual(['Chapter Co-Author']);

  // Volume 3 inherits series writers and keeps chapter summary
  expect(mapped[2]).toMatchObject({
    id: 'primary:42:103',
    author: 'Le Guin, Ursula K., Margaret Atwood',
    writers: ['Le Guin, Ursula K.', 'Margaret Atwood'],
    descriptionHtml: '<p>Third book chapter-specific synopsis.</p>',
  });
});
