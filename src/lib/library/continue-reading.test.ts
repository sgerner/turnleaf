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
import { selectContinueBook } from './continue-reading';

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
      bookScrollId: finalXPath,
    });

    const visibleUnderHideCompleted = finishedBooks.filter(
      (item) => !(item.pages > 0 && item.pagesRead >= item.pages),
    );
    expect(visibleUnderHideCompleted.map((item) => item.id)).toEqual([volumeTwo.id]);
    expect(selectContinueBook(finishedBooks, false)?.id).toBe(volumeTwo.id);
  });
});
