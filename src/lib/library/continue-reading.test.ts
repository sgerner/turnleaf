import { describe, expect, it } from 'vitest';
import { createTestBook } from '../database/fixtures/test-records';
import { computeReadingListBookOrder, type StoredReadingListShelf } from '../database/shelves';
import { resolveContinueReading, selectContinueBook } from './continue-reading';

describe('Continue reading', () => {
  it('resumes a remote book online and switches to the most recent local option offline', () => {
    const local = createTestBook({
      id: 'local',
      pages: 10,
      pagesRead: 3,
      downloadPath: 'books/local.epub',
      lastReadAt: '2026-01-01T00:00:00Z',
    });
    const remote = createTestBook({
      id: 'remote',
      pages: 10,
      pagesRead: 5,
      downloadPath: null,
      lastReadAt: '2026-01-02T00:00:00Z',
    });

    expect(selectContinueBook([local, remote], false)).toBe(remote);
    expect(selectContinueBook([local, remote], true)).toBe(local);
  });

  it('follows stored volume order and skips sibling editions and other series', () => {
    const completed = createTestBook({
      id: 'completed',
      seriesId: 2,
      chapterId: 1,
      volumeNumber: 1,
      pages: 10,
      pagesRead: 10,
      lastReadAt: '2026-01-02T00:00:00Z',
    });
    const volumeTwo = createTestBook({
      id: 'volume-two',
      seriesId: 2,
      chapterId: 2,
      volumeNumber: 2,
      pages: 10,
      pagesRead: 0,
    });
    const volumeTen = createTestBook({
      ...volumeTwo,
      id: 'volume-ten',
      chapterId: 3,
      volumeNumber: 10,
    });
    const siblingEdition = createTestBook({
      ...volumeTwo,
      id: 'edition',
      chapterId: 1,
      volumeNumber: 1,
    });
    const otherSeries = createTestBook({ ...volumeTwo, id: 'other-series', seriesId: 3 });

    expect(
      selectContinueBook([volumeTen, otherSeries, siblingEdition, completed, volumeTwo], false),
    ).toBe(volumeTwo);
  });

  it('advances to the next chapterEpubIndex file in a multi-file chapter before Volume 2 while ignoring single-file sibling editions', () => {
    const partOne = createTestBook({
      id: 'server:2:10:100',
      seriesId: 2,
      chapterId: 10,
      fileId: 100,
      volumeNumber: 1,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      title: 'Volume 1 (Part 1)',
      pages: 120,
      pagesRead: 120,
      lastReadAt: '2026-01-03T00:00:00Z',
    });
    const partTwo = createTestBook({
      id: 'server:2:10:101',
      seriesId: 2,
      chapterId: 10,
      fileId: 101,
      volumeNumber: 1,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      title: 'Volume 1 (Part 2)',
      pages: 130,
      pagesRead: 0,
    });
    const singleFileSibling = createTestBook({
      id: 'server:2:10:99',
      seriesId: 2,
      chapterId: 10,
      fileId: 99,
      volumeNumber: 1,
      chapterEpubIndex: 0,
      multiFileChapter: false,
      title: 'Volume 1 (Omnibus Duplicate)',
      pages: 250,
      pagesRead: 0,
    });
    const volumeTwo = createTestBook({
      id: 'server:2:11:200',
      seriesId: 2,
      chapterId: 11,
      fileId: 200,
      volumeNumber: 2,
      title: 'Volume 2',
      pages: 140,
      pagesRead: 0,
    });

    const selection = resolveContinueReading(
      [volumeTwo, singleFileSibling, partTwo, partOne],
      false,
    );
    expect(selection).toEqual({
      book: partTwo,
      source: 'next-part',
      available: true,
    });
    expect(selectContinueBook([volumeTwo, singleFileSibling, partTwo, partOne], false)).toBe(
      partTwo,
    );
  });

  it('resumes a previewed immediate successor at its saved progress instead of skipping to Volume 3', () => {
    const volumeOne = createTestBook({
      id: 'server:2:1',
      seriesId: 2,
      chapterId: 1,
      volumeNumber: 1,
      title: 'Volume 1',
      pages: 10,
      pagesRead: 10,
      lastReadAt: '2026-01-03T00:00:00Z',
    });
    const volumeTwoPreviewed = createTestBook({
      id: 'server:2:2',
      seriesId: 2,
      chapterId: 2,
      volumeNumber: 2,
      title: 'Volume 2',
      pages: 10,
      pagesRead: 1,
      lastReadAt: '2026-01-01T00:00:00Z',
    });
    const volumeThree = createTestBook({
      id: 'server:2:3',
      seriesId: 2,
      chapterId: 3,
      volumeNumber: 3,
      title: 'Volume 3',
      pages: 10,
      pagesRead: 0,
    });

    const selection = resolveContinueReading([volumeThree, volumeTwoPreviewed, volumeOne], false);
    expect(selection).toEqual({
      book: volumeTwoPreviewed,
      source: 'next-volume',
      available: true,
    });
    expect(selectContinueBook([volumeThree, volumeTwoPreviewed, volumeOne], false)).toBe(
      volumeTwoPreviewed,
    );
  });

  it('surfaces an offline-unavailable immediate successor instead of skipping ahead to a downloaded later volume', () => {
    const volumeOne = createTestBook({
      id: 'server:2:1',
      seriesId: 2,
      chapterId: 1,
      volumeNumber: 1,
      title: 'Volume 1',
      pages: 10,
      pagesRead: 10,
      downloadPath: 'books/vol-1.epub',
      lastReadAt: '2026-01-03T00:00:00Z',
    });
    const volumeTwoUndownloaded = createTestBook({
      id: 'server:2:2',
      seriesId: 2,
      chapterId: 2,
      volumeNumber: 2,
      title: 'Volume 2',
      pages: 10,
      pagesRead: 0,
      downloadPath: null,
    });
    const volumeThreeDownloaded = createTestBook({
      id: 'server:2:3',
      seriesId: 2,
      chapterId: 3,
      volumeNumber: 3,
      title: 'Volume 3',
      pages: 10,
      pagesRead: 0,
      downloadPath: 'books/vol-3.epub',
    });

    const selection = resolveContinueReading(
      [volumeThreeDownloaded, volumeTwoUndownloaded, volumeOne],
      true,
    );
    expect(selection).toEqual({
      book: volumeTwoUndownloaded,
      source: 'next-volume',
      available: false,
    });
    expect(
      selectContinueBook([volumeThreeDownloaded, volumeTwoUndownloaded, volumeOne], true),
    ).toBe(volumeTwoUndownloaded);
  });

  it('advances across series in computeReadingListBookOrder sequence and excludes books outside the Reading List', () => {
    const seriesAEntryOne = createTestBook({
      id: 'server:10:100',
      seriesId: 10,
      chapterId: 100,
      volumeNumber: 1,
      series: 'Series A',
      title: 'Series A Vol. 1',
      pages: 100,
      pagesRead: 100,
      lastReadAt: '2026-01-04T00:00:00Z',
    });
    const seriesAVolumeTwoNotNextInList = createTestBook({
      id: 'server:10:101',
      seriesId: 10,
      chapterId: 101,
      volumeNumber: 2,
      series: 'Series A',
      title: 'Series A Vol. 2',
      pages: 100,
      pagesRead: 0,
    });
    const seriesBNextInList = createTestBook({
      id: 'server:20:200',
      seriesId: 20,
      chapterId: 200,
      volumeNumber: 1,
      series: 'Series B',
      title: 'Series B Vol. 1',
      pages: 100,
      pagesRead: 0,
    });
    const outsideListRecentInProgress = createTestBook({
      id: 'server:30:300',
      seriesId: 30,
      chapterId: 300,
      volumeNumber: 1,
      series: 'Outside Series',
      title: 'Outside Book',
      pages: 100,
      pagesRead: 50,
      lastReadAt: '2026-01-05T00:00:00Z',
    });

    const readingList: StoredReadingListShelf = {
      id: 9,
      title: 'Crossover Reading Order',
      promoted: false,
      items: [
        { order: 0, seriesId: 10, chapterId: 100 },
        { order: 1, seriesId: 20, chapterId: 200 },
        { order: 2, seriesId: 10, chapterId: 101 },
      ],
    };
    const allBooks = [
      outsideListRecentInProgress,
      seriesAVolumeTwoNotNextInList,
      seriesBNextInList,
      seriesAEntryOne,
    ];
    const membership = computeReadingListBookOrder(readingList, allBooks);

    const selection = resolveContinueReading(allBooks, false, {
      readingListMembership: membership,
    });
    expect(selection).toEqual({
      book: seriesBNextInList,
      source: 'reading-list',
      available: true,
    });
    expect(selectContinueBook(allBooks, false, membership)).toBe(seriesBNextInList);
  });
});
