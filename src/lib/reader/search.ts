import EpubCFI from 'epubjs/src/epubcfi';
import {
  MAX_READER_SEARCH_RESULTS,
  buildBlockExcerptSegments,
  clipReaderSearchExcerpt,
  createSearchCfiHelpers,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  searchSectionMatches,
  type ChapterSearchMatchIndex,
  type ChapterSearchStepSelection,
  type ReaderSearchCursor,
  type ReaderSearchExcerptSegment,
  type ReaderSearchResult,
  type ReaderSearchStepDirection,
  type ReaderSectionSearchBatch,
  type ReaderSectionSearchCursor,
  type ReaderSectionSearchMatch,
  type ReaderSectionSearchOptions,
} from './search-index';

export {
  MAX_READER_SEARCH_RESULTS,
  buildBlockExcerptSegments,
  clipReaderSearchExcerpt,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  searchSectionMatches,
  type ChapterSearchMatchIndex,
  type ChapterSearchStepSelection,
  type ReaderSearchCursor,
  type ReaderSearchExcerptSegment,
  type ReaderSearchResult,
  type ReaderSearchStepDirection,
  type ReaderSectionSearchBatch,
  type ReaderSectionSearchCursor,
  type ReaderSectionSearchMatch,
  type ReaderSectionSearchOptions,
};

const epubCfiComparator = new EpubCFI();

function parseSearchCfi(trimmed: string): EpubCFI | null {
  if (!trimmed || !trimmed.startsWith('epubcfi(')) {
    return null;
  }
  try {
    return new EpubCFI(trimmed);
  } catch {
    return null;
  }
}

function compareParsedSearchCfis(
  parsedA: EpubCFI | null,
  parsedB: EpubCFI | null,
  trimmedA: string,
  trimmedB: string,
): number | null {
  if (!trimmedA || !trimmedB) return null;
  if (trimmedA === trimmedB) return 0;
  if (!parsedA || !parsedB) return null;
  try {
    const result = epubCfiComparator.compare(parsedA, parsedB);
    return typeof result === 'number' && Number.isFinite(result) ? Math.sign(result) : null;
  } catch {
    return null;
  }
}

const {
  compareSearchCfis,
  sortChapterSearchMatches,
  selectChapterStepMatch,
  createChapterSearchMatchIndex,
} = createSearchCfiHelpers(parseSearchCfi, compareParsedSearchCfis);

export {
  compareSearchCfis,
  createChapterSearchMatchIndex,
  selectChapterStepMatch,
  sortChapterSearchMatches,
};
