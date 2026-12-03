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
});
