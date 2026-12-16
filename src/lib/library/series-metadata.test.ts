import { describe, expect, it } from 'vitest';
import type { BookRecord } from '../database/database';
import { sortLibraryBooks } from './series-metadata';

function book(id: string, overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id,
    serverId: 'server',
    libraryId: 1,
    seriesId: 10,
    volumeId: 100,
    chapterId: 1000,
    title: 'Book',
    author: 'Author',
    series: 'Series',
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    ...overrides,
  };
}

describe('sequence metadata library ordering', () => {
  it('orders same-series volumes by persisted Kavita sequence metadata', () => {
    const volume2 = book('server:10:2', {
      title: 'A Series Volume 2',
      volumeNumber: 2,
      sortOrder: 1,
    });
    const volume1 = book('server:10:1', {
      title: 'A Series Volume 10',
      volumeNumber: 1,
      sortOrder: 10,
    });

    expect(sortLibraryBooks([volume2, volume1], 'title', 'en').map(({ id }) => id)).toEqual([
      volume1.id,
      volume2.id,
    ]);
  });

  it('keeps same-chapter EPUB siblings in the #328 file rank order', () => {
    const secondFile = book('server:10:1:2', {
      chapterId: 1,
      fileId: 2,
      chapterEpubIndex: 1,
      title: 'Chapter 1',
    });
    const firstFile = book('server:10:1:1', {
      chapterId: 1,
      fileId: 1,
      chapterEpubIndex: 0,
      title: 'Chapter 1',
    });

    expect(sortLibraryBooks([secondFile, firstFile], 'title').map(({ id }) => id)).toEqual([
      firstFile.id,
      secondFile.id,
    ]);
  });

  it('ignores Kavita loose-leaf and special sequence sentinels', () => {
    const ordinary = book('server:10:1', { title: 'Book 2', volumeNumber: 2, sortOrder: 2 });
    const sentinel = book('server:10:2', {
      title: 'Book 10',
      volumeNumber: 100_000,
      sortOrder: 100_000,
      minNumber: -100_000,
    });

    expect(sortLibraryBooks([sentinel, ordinary], 'title').map(({ id }) => id)).toEqual([
      ordinary.id,
      sentinel.id,
    ]);
  });

  it('sorts books descending by persisted byte size with deterministic series tie-breaking', () => {
    const largest = book('server:20:1', {
      seriesId: 20,
      series: 'Heavy Omnibus',
      title: 'Heavy Omnibus',
      downloadPath: 'books/heavy.epub',
      downloadedBytes: 24_000_000,
      fileSize: 20_000_000,
    });
    const tiedSeriesVol2 = book('server:10:2', {
      seriesId: 10,
      series: 'Chronicles',
      title: 'Chronicles Vol 2',
      volumeNumber: 2,
      fileSize: 5_000_000,
    });
    const tiedSeriesVol1 = book('server:10:1', {
      seriesId: 10,
      series: 'Chronicles',
      title: 'Chronicles Vol 1',
      volumeNumber: 1,
      fileSize: 5_000_000,
    });
    const remoteSmall = book('server:30:1', {
      seriesId: 30,
      series: 'Novella',
      title: 'Novella',
      fileSize: null,
      remoteFileSize: 512_000,
    });
    const unknownSize = book('server:40:1', {
      seriesId: 40,
      series: 'Unsized',
      title: 'Unsized',
      fileSize: null,
      remoteFileSize: null,
      downloadedBytes: null,
    });

    expect(
      sortLibraryBooks(
        [unknownSize, remoteSmall, tiedSeriesVol2, largest, tiedSeriesVol1],
        'size',
        'en',
      ).map(({ id }) => id),
    ).toEqual([largest.id, tiedSeriesVol1.id, tiedSeriesVol2.id, remoteSmall.id, unknownSize.id]);
  });

  it('sorts added and recent ISO-8601 timestamps descending with null/empty last and deterministic tie-breaking', () => {
    const newest = book('server:1:1', {
      seriesId: 1,
      series: 'Zeta',
      title: 'Zeta',
      createdAt: '2026-06-15T12:00:00.000Z',
      lastReadAt: '2026-06-16T08:30:00.000Z',
    });
    const tiedB = book('server:2:2', {
      seriesId: 2,
      series: 'Chronicles',
      title: 'Chronicles Vol 2',
      volumeNumber: 2,
      createdAt: '2026-06-10T00:00:00.000Z',
      lastReadAt: '2026-06-10T00:00:00.000Z',
    });
    const tiedA = book('server:2:1', {
      seriesId: 2,
      series: 'Chronicles',
      title: 'Chronicles Vol 1',
      volumeNumber: 1,
      createdAt: '2026-06-10T00:00:00.000Z',
      lastReadAt: '2026-06-10T00:00:00.000Z',
    });
    const unread = book('server:3:1', {
      seriesId: 3,
      series: 'Alpha',
      title: 'Alpha',
      createdAt: '',
      lastReadAt: null,
    });

    expect(
      sortLibraryBooks([unread, tiedB, newest, tiedA], 'added', 'en').map(({ id }) => id),
    ).toEqual([newest.id, tiedA.id, tiedB.id, unread.id]);

    expect(
      sortLibraryBooks([unread, tiedB, newest, tiedA], 'recent', 'en').map(({ id }) => id),
    ).toEqual([newest.id, tiedA.id, tiedB.id, unread.id]);
  });

  it('sorts sequence order using readingListMembership with series tie-breaking', () => {
    const second = book('server:10:2', {
      seriesId: 10,
      series: 'Saga',
      title: 'Saga Vol 2',
      volumeNumber: 2,
    });
    const first = book('server:10:1', {
      seriesId: 10,
      series: 'Saga',
      title: 'Saga Vol 1',
      volumeNumber: 1,
    });
    const earlier = book('server:20:1', {
      seriesId: 20,
      series: 'Prequel',
      title: 'Prequel',
    });
    const membership = new Map<string, number>([
      [earlier.id, 0],
      [first.id, 1],
      [second.id, 1],
    ]);

    expect(
      sortLibraryBooks([second, first, earlier], 'sequence', 'en', membership).map(({ id }) => id),
    ).toEqual([earlier.id, first.id, second.id]);
  });

  it('sorts by the user rating, highest first, with unrated books last', () => {
    const low = book('server:1:1', { seriesId: 1, series: null, title: 'Low' });
    const highB = book('server:2:1', { seriesId: 2, series: null, title: 'High B' });
    const highA = book('server:3:1', { seriesId: 3, series: null, title: 'High A' });
    const unratedB = book('server:4:1', { seriesId: 4, series: null, title: 'Unrated B' });
    const unratedA = book('server:5:1', { seriesId: 5, series: null, title: 'Unrated A' });
    const ratings = new Map<number, number>([
      [1, 2.5],
      [2, 4.5],
      [3, 4.5],
    ]);

    expect(
      sortLibraryBooks([unratedB, low, highB, unratedA, highA], 'rating', 'en', null, ratings).map(
        ({ id }) => id,
      ),
    ).toEqual([highA.id, highB.id, low.id, unratedA.id, unratedB.id]);
    expect(
      sortLibraryBooks([low, highB], 'rating', 'en').map(({ id }) => id),
      'no ratings means title order',
    ).toEqual([highB.id, low.id]);
  });
});
