import { describe, expect, it } from 'vitest';
import { createTestBook } from '../database/fixtures/test-records';
import { selectContinueBook, selectContinueReading } from './continue-reading';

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
    expect(
      selectContinueReading([volumeTen, otherSeries, siblingEdition, completed, volumeTwo], false),
    ).toEqual({
      book: volumeTwo,
      nextInList: false,
    });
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
    expect(selectContinueReading(catalog, true, membership)).toEqual({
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
});
