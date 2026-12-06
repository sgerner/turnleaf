import { describe, expect, it } from 'vitest';
import { createTestBook } from '../database/fixtures/test-records';
import { selectContinueBook } from './continue-reading';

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

  it('selects unread sibling EPUBs in the same chapter before advancing to later chapters while skipping other series', () => {
    const completed = createTestBook({
      id: 'server:82:1406:2114',
      seriesId: 82,
      chapterId: 1406,
      fileId: 2114,
      volumeNumber: 3,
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
});
