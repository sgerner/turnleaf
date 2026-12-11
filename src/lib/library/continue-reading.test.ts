// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  getBooks,
  getPendingSync,
  getReadingState,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
} from '../database/database';
import { createTestBook } from '../database/fixtures/test-records';
import { computeReadingListBookOrder, type StoredReadingListShelf } from '../database/shelves';
import {
  resolveContinueReading,
  selectContinueBook,
  selectContinueReading,
} from './continue-reading';

describe('Continue reading', () => {
  beforeEach(async () => {
    localStorage.clear();
    await resetLocalDatabase();
  });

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
    expect(
      selectContinueReading([volumeTen, otherSeries, siblingEdition, completed, volumeTwo], false),
    ).toEqual({
      book: volumeTwo,
      nextInList: false,
    });
  });

  it('selects unread sibling EPUBs in the same multi-file chapter before advancing to later chapters while skipping other series', () => {
    const completed = createTestBook({
      id: 'server:82:1406:2114',
      seriesId: 82,
      chapterId: 1406,
      fileId: 2114,
      volumeNumber: 3,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      pages: 5,
      pagesRead: 5,
      syncProgress: false,
      lastReadAt: '2026-01-02T00:00:00Z',
    });
    const siblingFile2115 = createTestBook({
      id: 'server:82:1406:2115',
      seriesId: 82,
      chapterId: 1406,
      fileId: 2115,
      volumeNumber: 3,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      pages: 4,
      pagesRead: 0,
      syncProgress: false,
    });
    const chapter1407 = createTestBook({
      id: 'server:82:1407',
      seriesId: 82,
      chapterId: 1407,
      fileId: 2116,
      volumeNumber: 5,
      pages: 16,
      pagesRead: 0,
    });
    const volumeTen = createTestBook({
      ...chapter1407,
      id: 'server:82:1410',
      chapterId: 1410,
      volumeNumber: 10,
    });
    const otherSeries = createTestBook({ ...chapter1407, id: 'other-series', seriesId: 3 });

    expect(
      selectContinueBook([volumeTen, otherSeries, chapter1407, completed, siblingFile2115], false),
    ).toBe(siblingFile2115);

    const completedSibling = {
      ...siblingFile2115,
      pagesRead: 4,
      lastReadAt: '2026-01-03T00:00:00Z',
    };
    expect(
      selectContinueBook([volumeTen, otherSeries, completedSibling, completed, chapter1407], false),
    ).toBe(chapter1407);
  });

  it('advances to item N + 1 across series boundaries in active Reading List order online and offline', () => {
    const finishedFirst = createTestBook({
      id: 'list-1',
      seriesId: 10,
      chapterId: 101,
      volumeNumber: 1,
      title: 'First Saga Book',
      pages: 200,
      pagesRead: 200,
      downloadPath: 'books/list-1.epub',
      lastReadAt: '2026-03-01T00:00:00Z',
    });
    const siblingEdition = createTestBook({
      id: 'list-1-alt',
      seriesId: 10,
      chapterId: 102,
      volumeNumber: 1,
      title: 'First Saga Book Deluxe',
      pages: 220,
      pagesRead: 0,
      downloadPath: 'books/list-1-alt.epub',
    });
    const remoteSecond = createTestBook({
      id: 'list-2',
      seriesId: 20,
      chapterId: 201,
      volumeNumber: 1,
      title: 'Crossover Standalone',
      pages: 300,
      pagesRead: 0,
      downloadPath: null,
    });
    const downloadedThird = createTestBook({
      id: 'list-3',
      seriesId: 30,
      chapterId: 301,
      volumeNumber: 1,
      title: 'Finale Novel',
      pages: 280,
      pagesRead: 0,
      downloadPath: 'books/list-3.epub',
    });
    const outsideList = createTestBook({
      id: 'outside',
      seriesId: 40,
      chapterId: 401,
      pages: 150,
      pagesRead: 50,
      downloadPath: 'books/outside.epub',
      lastReadAt: '2026-04-01T00:00:00Z',
    });

    const membership = new Map<string, number>([
      ['list-1', 0],
      ['list-1-alt', 1],
      ['list-2', 2],
      ['list-3', 3],
    ]);
    const catalog = [outsideList, downloadedThird, remoteSecond, siblingEdition, finishedFirst];

    expect(selectContinueReading(catalog, false, membership)).toEqual({
      book: remoteSecond,
      nextInList: true,
    });
    expect(resolveContinueReading(catalog, true, membership)).toEqual({
      book: remoteSecond,
      source: 'reading-list',
      available: false,
    });
    expect(
      selectContinueReading(
        [outsideList, downloadedThird, siblingEdition, finishedFirst],
        true,
        membership,
      ),
    ).toEqual({
      book: downloadedThird,
      nextInList: true,
    });
    expect(
      selectContinueBook([downloadedThird, remoteSecond, finishedFirst], false, null),
    ).toBeNull();
  });

  it('prefers resuming an in-progress book inside an active Reading List before advancing to unread items', () => {
    const finishedFirst = createTestBook({
      id: 'list-1',
      seriesId: 10,
      chapterId: 101,
      pages: 200,
      pagesRead: 200,
      lastReadAt: '2026-03-05T00:00:00Z',
    });
    const startedThird = createTestBook({
      id: 'list-3',
      seriesId: 30,
      chapterId: 301,
      pages: 250,
      pagesRead: 40,
      lastReadAt: '2026-03-06T00:00:00Z',
    });
    const unreadSecond = createTestBook({
      id: 'list-2',
      seriesId: 20,
      chapterId: 201,
      pages: 180,
      pagesRead: 0,
    });

    const membership = new Map<string, number>([
      ['list-1', 0],
      ['list-2', 1],
      ['list-3', 2],
    ]);

    expect(
      selectContinueReading([finishedFirst, unreadSecond, startedThird], false, membership),
    ).toEqual({
      book: startedThird,
      nextInList: false,
    });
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

  it('selects active single-spine and Chapter 1 EPUBs without treating them as completed or unread', () => {
    const activeSingleSpine = createTestBook({
      id: 'single-spine',
      seriesId: 5,
      chapterId: 1,
      volumeNumber: 1,
      pages: 1,
      pagesRead: 1,
      localPercentage: 0.52,
      hasActiveLocator: true,
      lastReadAt: '2026-01-03T00:00:00Z',
    });
    const nextVolume = createTestBook({
      id: 'single-spine-v2',
      seriesId: 5,
      chapterId: 2,
      volumeNumber: 2,
      pages: 1,
      pagesRead: 0,
    });
    expect(selectContinueBook([activeSingleSpine, nextVolume], false)).toBe(activeSingleSpine);

    // Once completed (hasActiveLocator cleared), advances to next unread volume
    const completedSingleSpine = createTestBook({
      ...activeSingleSpine,
      localPercentage: 1,
      hasActiveLocator: false,
    });
    expect(selectContinueBook([completedSingleSpine, nextVolume], false)).toBe(nextVolume);

    // Chapter 1 of a multi-spine book (pagesRead === 0 with localPercentage > 0) resumes in-progress
    const chapterOneBook = createTestBook({
      id: 'chapter-one',
      seriesId: 6,
      chapterId: 10,
      pages: 10,
      pagesRead: 0,
      localPercentage: 0.08,
      hasActiveLocator: true,
      lastReadAt: '2026-01-04T00:00:00Z',
    });
    expect(selectContinueBook([chapterOneBook], false)).toBe(chapterOneBook);
  });

  it('keeps Volume 1 in progress inside the final chapter, then marks pagesRead = pages on the final linear page while preserving cfi/xpath, hiding Volume 1, and selecting Volume 2', async () => {
    const serverId = 'server-continue';
    const volumeOne = createTestBook({
      id: `${serverId}:7:1`,
      serverId,
      seriesId: 7,
      volumeId: 1,
      chapterId: 1,
      volumeNumber: 1,
      title: 'Volume 1',
      series: 'Chronicles',
      pages: 8,
      pagesRead: 0,
      downloadPath: 'books/vol-1.epub',
      downloadStatus: 'available',
      downloadedPages: 8,
    });
    const volumeTwo = createTestBook({
      id: `${serverId}:7:2`,
      serverId,
      seriesId: 7,
      volumeId: 2,
      chapterId: 2,
      volumeNumber: 2,
      title: 'Volume 2',
      series: 'Chronicles',
      pages: 8,
      pagesRead: 0,
    });
    await reconcileBooks(serverId, [volumeOne, volumeTwo]);

    // Stopping on the first page of the final chapter keeps pagesRead = pages - 1
    await saveLocalProgress(
      volumeOne,
      'epubcfi(/6/16!/4/2/2:0)',
      '//body/DocFragment[8]/body/p[1]',
      7 / 8,
      7,
      'Chapter 8',
      false,
    );
    const midFinalBooks = await getBooks(serverId);
    const midVolumeOne = midFinalBooks.find((item) => item.id === volumeOne.id)!;
    expect(midVolumeOne.pagesRead).toBe(7);
    expect(
      midFinalBooks
        .filter((item) => !(item.pages > 0 && item.pagesRead >= item.pages))
        .map((item) => item.id),
    ).toEqual([volumeOne.id, volumeTwo.id]);
    expect(selectContinueBook(midFinalBooks, false)?.id).toBe(volumeOne.id);

    // Reaching the final linear page sets pagesRead = pages, preserves cfi & xpath, hides Volume 1, and advances to Volume 2
    const finalCfi = 'epubcfi(/6/16!/4/2/18:0)';
    const finalXPath = '//body/DocFragment[8]/body/p[9]';
    await saveLocalProgress(midVolumeOne, finalCfi, finalXPath, 1, 7, 'Chapter 8', true);

    const finishedBooks = await getBooks(serverId);
    const finishedVolumeOne = finishedBooks.find((item) => item.id === volumeOne.id)!;
    expect(finishedVolumeOne.pagesRead).toBe(8);

    const savedState = await getReadingState(volumeOne.id);
    expect(savedState).toMatchObject({
      cfi: finalCfi,
      xpath: finalXPath,
      percentage: 1,
      chapterLabel: 'Chapter 8',
      pendingSync: true,
    });

    const pending = await getPendingSync(serverId);
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0]!.payload)).toMatchObject({
      chapterId: 1,
      pageNum: 8,
      bookScrollId: '//body/p[9]',
    });

    const visibleUnderHideCompleted = finishedBooks.filter(
      (item) => !(item.pages > 0 && item.pagesRead >= item.pages),
    );
    expect(visibleUnderHideCompleted.map((item) => item.id)).toEqual([volumeTwo.id]);
    expect(selectContinueBook(finishedBooks, false)?.id).toBe(volumeTwo.id);
  });

  it('preserves same-series volume tie-breaking in reading lists when series name is absent and IDs are custom', () => {
    const vol1 = createTestBook({
      id: 'custom-vol-1',
      seriesId: 55,
      chapterId: 1,
      volumeNumber: 1,
      series: null,
      title: 'Zebra Title',
      pages: 100,
      pagesRead: 100,
      lastReadAt: '2026-04-01T00:00:00Z',
    });
    const vol2 = createTestBook({
      id: 'custom-vol-2',
      seriesId: 55,
      chapterId: 2,
      volumeNumber: 2,
      series: null,
      title: 'Alpha Title',
      pages: 100,
      pagesRead: 0,
    });
    const vol3 = createTestBook({
      id: 'custom-vol-3',
      seriesId: 55,
      chapterId: 3,
      volumeNumber: 3,
      series: null,
      title: 'Beta Title',
      pages: 100,
      pagesRead: 0,
    });

    const membership = new Map<string, number>([
      [vol1.id, 0],
      [vol2.id, 0],
      [vol3.id, 0],
    ]);

    expect(resolveContinueReading([vol3, vol2, vol1], false, membership)).toEqual({
      book: vol2,
      source: 'reading-list',
      available: true,
    });
  });
});
