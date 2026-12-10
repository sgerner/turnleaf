import { describe, expect, it } from 'vitest';
import {
  bookActionsLabel,
  continueReadingDescription,
  downloadProgressLabel,
  downloadProgressValueText,
  openBookLabel,
  type BookLabelTarget,
} from './book-labels';

function makeBook(overrides: Partial<BookLabelTarget> = {}): BookLabelTarget {
  return {
    id: 'primary:10:100',
    title: 'Vol 3',
    author: 'George Rawlinson',
    series: 'The Seven Great Monarchies',
    pages: 200,
    pagesRead: 0,
    downloadPath: null,
    remoteAvailable: true,
    ...overrides,
  };
}

describe('book accessibility labels', () => {
  it('starts labels with the visible control action and disambiguates by author and distinct series', () => {
    const book = makeBook();

    expect(openBookLabel(book)).toBe('Open Vol 3, by George Rawlinson, The Seven Great Monarchies');
    expect(bookActionsLabel(book)).toBe(
      'Book actions for Vol 3, by George Rawlinson, The Seven Great Monarchies',
    );
    expect(downloadProgressLabel(book)).toBe(
      'Download progress for Vol 3, by George Rawlinson, The Seven Great Monarchies',
    );
  });

  it('suppresses duplicate series names that match the book title', () => {
    const exactMatch = makeBook({
      title: 'Foundation',
      author: 'Isaac Asimov',
      series: 'Foundation',
    });
    const caseAndWhitespaceMatch = makeBook({
      title: 'Foundation',
      author: 'Isaac Asimov',
      series: '  foundation  ',
    });

    expect(openBookLabel(exactMatch)).toBe('Open Foundation, by Isaac Asimov');
    expect(bookActionsLabel(exactMatch)).toBe('Book actions for Foundation, by Isaac Asimov');
    expect(downloadProgressLabel(caseAndWhitespaceMatch)).toBe(
      'Download progress for Foundation, by Isaac Asimov',
    );
  });

  it('omits null or blank authors cleanly while preserving offline and reading progress text', () => {
    const nullAuthor = makeBook({
      title: 'Turnleaf CI EPUB',
      author: null,
      series: null,
      downloadPath: 'books/primary-1-1.epub',
      pages: 2,
      pagesRead: 1,
    });
    const blankAuthorWithSeries = makeBook({
      title: 'Book One',
      author: '   ',
      series: 'Archive Collection',
    });

    expect(openBookLabel(nullAuthor)).toBe(
      'Open Turnleaf CI EPUB, downloaded for offline reading, 50% complete',
    );
    expect(openBookLabel(nullAuthor, false)).toBe(
      'Open Turnleaf CI EPUB, downloaded for offline reading',
    );
    expect(openBookLabel(nullAuthor, { includeProgress: false })).toBe(
      'Open Turnleaf CI EPUB, downloaded for offline reading',
    );
    expect(openBookLabel(blankAuthorWithSeries)).toBe('Open Book One, Archive Collection');
    expect(bookActionsLabel(blankAuthorWithSeries)).toBe(
      'Book actions for Book One, Archive Collection',
    );
  });

  it('exposes server removal status on open and book actions labels', () => {
    const removedBook = makeBook({
      title: 'Seascraper',
      author: 'Benjamin Wood',
      series: null,
      downloadPath: 'books/seascraper.epub',
      pages: 100,
      pagesRead: 40,
      remoteAvailable: false,
    });

    expect(openBookLabel(removedBook)).toBe(
      'Open Seascraper, by Benjamin Wood, downloaded for offline reading, removed from server, 40% complete',
    );
    expect(bookActionsLabel(removedBook)).toBe(
      'Book actions for Seascraper, by Benjamin Wood, removed from server',
    );
  });

  it('exposes outdated download status on open and book actions labels when still available on server', () => {
    const outdatedBook = makeBook({
      title: 'Expanded Edition',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      downloadPath: 'books/expanded.epub',
      downloadOutdated: true,
      pages: 25,
      pagesRead: 4,
      remoteAvailable: true,
    });

    expect(openBookLabel(outdatedBook)).toBe(
      'Open Expanded Edition, by Ursula K. Le Guin, Hainish Cycle, downloaded for offline reading, update available, 16% complete',
    );
    expect(bookActionsLabel(outdatedBook)).toBe(
      'Book actions for Expanded Edition, by Ursula K. Le Guin, Hainish Cycle, update available',
    );
  });

  it('exposes indeterminate and percentage download progress states', () => {
    const book = makeBook({
      id: 'primary:7:7',
      title: 'Seascraper',
      author: 'Benjamin Wood',
      series: null,
    });

    expect(downloadProgressValueText(null)).toBe('Download in progress');
    expect(downloadProgressValueText(undefined)).toBe('Download in progress');
    expect(downloadProgressValueText(0)).toBe('0% downloaded');
    expect(downloadProgressValueText(64)).toBe('64% downloaded');

    expect(openBookLabel(book, { downloadingBookId: 'primary:7:7', downloadPercent: null })).toBe(
      'Open Seascraper, by Benjamin Wood, download in progress',
    );
    expect(openBookLabel(book, { downloadingBookId: 'primary:7:7', downloadPercent: 64 })).toBe(
      'Open Seascraper, by Benjamin Wood, 64% downloaded',
    );
    expect(
      bookActionsLabel(book, { downloadingBookId: 'primary:7:7', downloadPercent: null }),
    ).toBe('Book actions for Seascraper, by Benjamin Wood, download in progress');
    expect(bookActionsLabel(book, { downloadingBookId: 'primary:7:7', downloadPercent: 64 })).toBe(
      'Book actions for Seascraper, by Benjamin Wood, 64% downloaded',
    );
    expect(openBookLabel(book, { downloadingBookId: 'other:1:1', downloadPercent: 64 })).toBe(
      'Open Seascraper, by Benjamin Wood',
    );
  });

  it('projects single-spine and Chapter 1 local percentages while keeping multi-spine pagesRead > 0 deterministic', () => {
    const activeSingleSpine = makeBook({
      title: 'Single Spine Novella',
      author: null,
      series: null,
      pages: 1,
      pagesRead: 1,
      localPercentage: 0.52,
      hasActiveLocator: true,
    });
    const completedSingleSpine = makeBook({
      ...activeSingleSpine,
      localPercentage: 1,
      hasActiveLocator: false,
    });
    const chapterOneBook = makeBook({
      title: 'Ten Chapter Novel',
      author: null,
      series: null,
      pages: 10,
      pagesRead: 0,
      localPercentage: 0.08,
      hasActiveLocator: true,
    });
    const chapterTwoJourneyBook = makeBook({
      title: 'Turnleaf CI EPUB',
      author: null,
      series: null,
      downloadPath: 'books/primary-1-1.epub',
      pages: 2,
      pagesRead: 1,
      localPercentage: 0.58,
      hasActiveLocator: true,
    });

    expect(openBookLabel(activeSingleSpine)).toBe('Open Single Spine Novella, 52% complete');
    expect(openBookLabel(completedSingleSpine)).toBe('Open Single Spine Novella, 100% complete');
    expect(openBookLabel(chapterOneBook)).toBe('Open Ten Chapter Novel, 8% complete');
    expect(openBookLabel(chapterTwoJourneyBook)).toBe(
      'Open Turnleaf CI EPUB, downloaded for offline reading, 50% complete',
    );
  });

  it('formats supplemental continue-reading descriptions only for non-visible status cues', () => {
    const downloaded = makeBook({
      id: 'primary:10:101',
      title: 'Foundation',
      author: 'Isaac Asimov',
      series: 'Foundation',
      downloadPath: 'books/foundation.epub',
      pages: 100,
      pagesRead: 40,
    });
    const notDownloaded = makeBook({
      id: 'primary:10:102',
      title: 'Second Foundation',
      author: 'Isaac Asimov',
      series: 'Foundation',
      downloadPath: null,
      pages: 100,
      pagesRead: 0,
    });
    const removedDownloaded = makeBook({
      ...downloaded,
      id: 'primary:10:103',
      remoteAvailable: false,
    });
    const removedRemote = makeBook({
      ...notDownloaded,
      id: 'primary:10:104',
      remoteAvailable: false,
    });
    const outdatedDownload = makeBook({
      ...downloaded,
      id: 'primary:10:105',
      downloadOutdated: true,
    });

    expect(continueReadingDescription(downloaded)).toBe('downloaded for offline reading');
    expect(continueReadingDescription(notDownloaded)).toBeUndefined();
    expect(
      continueReadingDescription(notDownloaded, {
        downloadToResume: true,
      }),
    ).toBeUndefined();
    expect(
      continueReadingDescription(notDownloaded, {
        unavailableOffline: true,
      }),
    ).toBeUndefined();
    expect(
      continueReadingDescription(downloaded, {
        unavailableOffline: true,
      }),
    ).toBeUndefined();
    expect(
      continueReadingDescription(downloaded, {
        downloadToResume: true,
      }),
    ).toBeUndefined();

    expect(continueReadingDescription(removedDownloaded)).toBe(
      'downloaded for offline reading, removed from server',
    );
    expect(
      continueReadingDescription(removedRemote, {
        unavailableOffline: true,
      }),
    ).toBe('removed from server');
    expect(continueReadingDescription(outdatedDownload)).toBe(
      'downloaded for offline reading, update available',
    );

    expect(
      continueReadingDescription(notDownloaded, {
        downloadToResume: true,
        downloadingBookId: notDownloaded.id,
        downloadPercent: null,
      }),
    ).toBe('download in progress');
    expect(
      continueReadingDescription(notDownloaded, {
        downloadToResume: true,
        downloadingBookId: notDownloaded.id,
        downloadPercent: 64,
      }),
    ).toBe('64% downloaded');
    expect(
      continueReadingDescription(notDownloaded, {
        downloadToResume: true,
        downloadingBookId: 'other:1:1',
        downloadPercent: 64,
      }),
    ).toBeUndefined();
    expect(
      continueReadingDescription(outdatedDownload, {
        downloadingBookId: outdatedDownload.id,
        downloadPercent: 45,
      }),
    ).toBe('downloaded for offline reading, update available, 45% downloaded');
  });

  it('includes formatted megabyte and kilobyte file sizes in openBookLabel and bookActionsLabel', () => {
    const remoteBook = makeBook({
      title: 'Remote Novella',
      author: 'Becky Chambers',
      series: null,
      fileSize: null,
      remoteFileSize: 512 * 1024,
      downloadPath: null,
    });
    const downloadedBook = makeBook({
      title: 'Downloaded Tome',
      author: 'N. K. Jemisin',
      series: 'Broken Earth',
      downloadPath: 'books/tome.epub',
      downloadedBytes: Math.round(4.2 * 1_048_576),
      fileSize: Math.round(3.8 * 1_048_576),
      pages: 100,
      pagesRead: 25,
    });

    expect(openBookLabel(remoteBook)).toBe('Open Remote Novella, by Becky Chambers, 512 KB');
    expect(bookActionsLabel(remoteBook)).toBe(
      'Book actions for Remote Novella, by Becky Chambers, 512 KB',
    );
    expect(openBookLabel(downloadedBook)).toBe(
      'Open Downloaded Tome, by N. K. Jemisin, Broken Earth, downloaded for offline reading, 25% complete, 4.2 MB',
    );
    expect(bookActionsLabel(downloadedBook)).toBe(
      'Book actions for Downloaded Tome, by N. K. Jemisin, Broken Earth, 4.2 MB',
    );
  });
});
