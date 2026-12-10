import { describe, expect, it } from 'vitest';
import type { BookRecord } from '../database/database';
import {
  classifyReadingStatus,
  DEFAULT_READING_STATUS_FILTER,
  hasReadingProgress,
  hidesCompletedBooks,
  isBookCompleted,
  isReadingStatusFilter,
  matchesReadingStatusFilter,
  resolveReadingStatusPreference,
  type ReadingStatusFilter,
} from './reading-status';

function makeBook(overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: 'server:1:1',
    serverId: 'server',
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 1,
    title: 'Test Book',
    author: 'Test Author',
    series: null,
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

describe('reading-status helpers', () => {
  const unreadBook = makeBook({ id: 'unread', pages: 120, pagesRead: 0 });
  const zeroPageUnreadBook = makeBook({ id: 'zero-page', pages: 0, pagesRead: 0 });
  const inProgressPagesBook = makeBook({ id: 'in-progress-pages', pages: 100, pagesRead: 35 });
  const inProgressLocalPercentBook = makeBook({
    id: 'in-progress-percent',
    pages: 100,
    pagesRead: 0,
    localPercentage: 0.12,
  });
  const inProgressLocatorBook = makeBook({
    id: 'in-progress-locator',
    pages: 100,
    pagesRead: 0,
    hasActiveLocator: true,
  });
  const singlePageActiveLocatorBook = makeBook({
    id: 'single-page-active',
    pages: 1,
    pagesRead: 1,
    hasActiveLocator: true,
    localPercentage: 0.52,
  });
  const singlePageCompletedBook = makeBook({
    id: 'single-page-completed',
    pages: 1,
    pagesRead: 1,
    hasActiveLocator: false,
  });
  const completedBook = makeBook({ id: 'completed', pages: 90, pagesRead: 90 });
  const overshotCompletedBook = makeBook({ id: 'overshot', pages: 90, pagesRead: 95 });

  it('classifies unread, in-progress, and completed books accurately including single-page active locators', () => {
    expect(hasReadingProgress(unreadBook)).toBe(false);
    expect(isBookCompleted(unreadBook)).toBe(false);
    expect(classifyReadingStatus(unreadBook)).toBe('unread');

    expect(hasReadingProgress(zeroPageUnreadBook)).toBe(false);
    expect(isBookCompleted(zeroPageUnreadBook)).toBe(false);
    expect(classifyReadingStatus(zeroPageUnreadBook)).toBe('unread');

    expect(classifyReadingStatus(inProgressPagesBook)).toBe('in-progress');
    expect(classifyReadingStatus(inProgressLocalPercentBook)).toBe('in-progress');
    expect(classifyReadingStatus(inProgressLocatorBook)).toBe('in-progress');

    // Single-page book with active locator stays in-progress, not completed
    expect(hasReadingProgress(singlePageActiveLocatorBook)).toBe(true);
    expect(isBookCompleted(singlePageActiveLocatorBook)).toBe(false);
    expect(classifyReadingStatus(singlePageActiveLocatorBook)).toBe('in-progress');

    expect(isBookCompleted(singlePageCompletedBook)).toBe(true);
    expect(classifyReadingStatus(singlePageCompletedBook)).toBe('completed');

    expect(isBookCompleted(completedBook)).toBe(true);
    expect(classifyReadingStatus(completedBook)).toBe('completed');
    expect(classifyReadingStatus(overshotCompletedBook)).toBe('completed');
  });

  it('matches all five reading status filter values', () => {
    const catalog = [
      unreadBook,
      inProgressPagesBook,
      inProgressLocalPercentBook,
      singlePageActiveLocatorBook,
      singlePageCompletedBook,
      completedBook,
    ];

    const idsFor = (filter: ReadingStatusFilter): string[] =>
      catalog.filter((book) => matchesReadingStatusFilter(book, filter)).map((book) => book.id);

    expect(idsFor('all')).toEqual([
      'unread',
      'in-progress-pages',
      'in-progress-percent',
      'single-page-active',
      'single-page-completed',
      'completed',
    ]);
    expect(idsFor('not-completed')).toEqual([
      'unread',
      'in-progress-pages',
      'in-progress-percent',
      'single-page-active',
    ]);
    expect(idsFor('unread')).toEqual(['unread']);
    expect(idsFor('in-progress')).toEqual([
      'in-progress-pages',
      'in-progress-percent',
      'single-page-active',
    ]);
    expect(idsFor('completed')).toEqual(['single-page-completed', 'completed']);
  });

  it('identifies which status filters hide newly completed books', () => {
    expect(hidesCompletedBooks('not-completed')).toBe(true);
    expect(hidesCompletedBooks('unread')).toBe(true);
    expect(hidesCompletedBooks('in-progress')).toBe(true);
    expect(hidesCompletedBooks('all')).toBe(false);
    expect(hidesCompletedBooks('completed')).toBe(false);
  });

  it('validates reading status preferences and migrates legacy libraryHideCompleted values', () => {
    expect(isReadingStatusFilter('not-completed')).toBe(true);
    expect(isReadingStatusFilter('all')).toBe(true);
    expect(isReadingStatusFilter('unread')).toBe(true);
    expect(isReadingStatusFilter('in-progress')).toBe(true);
    expect(isReadingStatusFilter('completed')).toBe(true);
    expect(isReadingStatusFilter('invalid')).toBe(false);
    expect(isReadingStatusFilter(undefined)).toBe(false);

    // Defaults when missing
    expect(resolveReadingStatusPreference(undefined, undefined)).toEqual({
      filter: DEFAULT_READING_STATUS_FILTER,
      migrated: false,
    });

    // Migrates legacy libraryHideCompleted
    expect(resolveReadingStatusPreference(undefined, 'true')).toEqual({
      filter: 'not-completed',
      migrated: true,
    });
    expect(resolveReadingStatusPreference(undefined, 'false')).toEqual({
      filter: 'all',
      migrated: true,
    });
    expect(resolveReadingStatusPreference(undefined, 'unexpected')).toEqual({
      filter: 'not-completed',
      migrated: false,
    });

    // Saved libraryReadingStatus takes precedence over legacy key
    expect(resolveReadingStatusPreference('in-progress', 'false')).toEqual({
      filter: 'in-progress',
      migrated: false,
    });
    expect(resolveReadingStatusPreference('completed', 'true')).toEqual({
      filter: 'completed',
      migrated: false,
    });

    // Invalid libraryReadingStatus falls back safely to default without re-migrating
    expect(resolveReadingStatusPreference('unexpected', 'false')).toEqual({
      filter: 'not-completed',
      migrated: false,
    });
  });
});
