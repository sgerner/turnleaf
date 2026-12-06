import { EpubCFI } from 'epubjs';
import {
  MAX_ANNOTATIONS,
  normalizeAnnotationLocationMetadata as normalizeLocationMetadata,
  parseStoredAnnotations,
  type AnnotationLocationMetadata,
  type StoredAnnotation,
} from './annotation-records';
import {
  MAX_ANNOTATION_EXCERPT_CODE_POINTS,
  MAX_ANNOTATION_NOTE_CODE_POINTS,
  MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS,
  clipAnnotationExcerpt,
  countUnicodeCodePoints,
  exceedsAnnotationExcerptLimit,
  formatAnnotationDate,
  formatAnnotationPercentage,
  formatAnnotationsMarkdown,
  formatBookmarksMarkdown,
  markdownExportFileStem,
  sanitizeWellFormedUnicode,
  sliceUnicodeCodePoints,
  type AnnotationFilterOptions,
  type AnnotationNoteFilter,
  type AnnotationSortOrder,
  type AnnotationsMarkdownOptions,
  type BookmarksMarkdownOptions,
} from './annotations-markdown';
import type { StoredReaderLocation } from './bookmarks';

export {
  MAX_ANNOTATIONS,
  MAX_ANNOTATION_EXCERPT_CODE_POINTS,
  MAX_ANNOTATION_NOTE_CODE_POINTS,
  MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS,
  clipAnnotationExcerpt,
  countUnicodeCodePoints,
  exceedsAnnotationExcerptLimit,
  formatAnnotationDate,
  formatAnnotationPercentage,
  markdownExportFileStem,
  sanitizeWellFormedUnicode,
  sliceUnicodeCodePoints,
  type AnnotationFilterOptions,
  type AnnotationLocationMetadata,
  type AnnotationNoteFilter,
  type AnnotationSortOrder,
  type AnnotationsMarkdownOptions,
  type BookmarksMarkdownOptions,
  type StoredAnnotation,
};

interface InternalCfiStep {
  index?: unknown;
}

interface InternalCfiComponent {
  steps?: InternalCfiStep[];
  terminal?: {
    offset?: number | null;
  } | null;
}

type InternalEpubCfi = EpubCFI & {
  base?: InternalCfiComponent;
  path?: InternalCfiComponent;
  start?: InternalCfiComponent | null;
  end?: InternalCfiComponent | null;
};

const sharedEpubCfi = new EpubCFI();

export function serializeAnnotations(annotations: readonly StoredAnnotation[]): string {
  return JSON.stringify(annotations);
}

export function parseAnnotations(raw: string | null): StoredAnnotation[] {
  return parseStoredAnnotations(raw);
}

export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  createdAt?: string,
  metadata?: AnnotationLocationMetadata,
): StoredAnnotation[];
export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  metadata: AnnotationLocationMetadata & { createdAt?: string },
): StoredAnnotation[];
export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  createdAtOrMetadata:
    string | (AnnotationLocationMetadata & { createdAt?: string }) = new Date().toISOString(),
  metadataArg?: AnnotationLocationMetadata,
): StoredAnnotation[] {
  const trimmedCfi = cfi.trim();
  const clippedExcerpt = clipAnnotationExcerpt(excerpt);
  if (!trimmedCfi || !clippedExcerpt) return annotations;

  const createdAt =
    typeof createdAtOrMetadata === 'string'
      ? createdAtOrMetadata
      : (createdAtOrMetadata?.createdAt ?? new Date().toISOString());
  const rawMetadata = typeof createdAtOrMetadata === 'string' ? metadataArg : createdAtOrMetadata;
  const normalizedMetadata = normalizeLocationMetadata(rawMetadata);

  const trimmedNote = sliceUnicodeCodePoints(note.trim(), MAX_ANNOTATION_NOTE_CODE_POINTS);
  const existing = annotations.find((annotation) => annotation.cfi === trimmedCfi);
  if (existing) {
    return annotations.map((annotation) =>
      annotation.id === existing.id
        ? {
            ...annotation,
            ...normalizedMetadata,
            excerpt:
              countUnicodeCodePoints(clippedExcerpt) > countUnicodeCodePoints(annotation.excerpt)
                ? clippedExcerpt
                : annotation.excerpt,
            note: trimmedNote || annotation.note,
          }
        : annotation,
    );
  }
  if (annotations.length >= MAX_ANNOTATIONS) return annotations;
  return [
    ...annotations,
    {
      id: `${createdAt}:${trimmedCfi}`,
      cfi: trimmedCfi,
      excerpt: clippedExcerpt,
      note: trimmedNote,
      createdAt,
      ...normalizedMetadata,
    },
  ];
}

export function updateAnnotation(
  annotations: StoredAnnotation[],
  id: string,
  note: string,
): StoredAnnotation[] {
  return annotations.map((annotation) =>
    annotation.id === id
      ? {
          ...annotation,
          note: sliceUnicodeCodePoints(note.trim(), MAX_ANNOTATION_NOTE_CODE_POINTS),
        }
      : annotation,
  );
}

export function removeAnnotation(annotations: StoredAnnotation[], id: string): StoredAnnotation[] {
  return annotations.filter((annotation) => annotation.id !== id);
}

function hasValidSteps(steps: InternalCfiStep[] | undefined): steps is InternalCfiStep[] {
  return (
    Array.isArray(steps) &&
    steps.every(
      (step) => Boolean(step) && typeof step.index === 'number' && Number.isFinite(step.index),
    )
  );
}

function parseComparableCfi(rawCfi: string): EpubCFI | null {
  const trimmed = rawCfi.trim();
  if (!trimmed || !trimmed.includes('!')) return null;
  try {
    if (!sharedEpubCfi.isCfiString(trimmed)) return null;
    const parsed = new EpubCFI(trimmed) as InternalEpubCfi;
    if (
      typeof parsed.spinePos !== 'number' ||
      !Number.isFinite(parsed.spinePos) ||
      parsed.spinePos < 0
    ) {
      return null;
    }
    if (!hasValidSteps(parsed.base?.steps) || parsed.base.steps.length < 2) return null;
    if (!hasValidSteps(parsed.path?.steps)) return null;
    if (parsed.range) {
      if (!hasValidSteps(parsed.start?.steps) || !hasValidSteps(parsed.end?.steps)) return null;
      if (parsed.path.steps.length + parsed.start.steps.length === 0) return null;
    } else if (parsed.path.steps.length === 0) {
      return null;
    }
    if (sharedEpubCfi.compare(parsed, parsed) !== 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function compareCreatedAtAscending(left: StoredAnnotation, right: StoredAnnotation): number {
  const leftTime = Date.parse(left.createdAt);
  const rightTime = Date.parse(right.createdAt);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return leftTime < rightTime ? -1 : 1;
  }
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  return 0;
}

export function sortAnnotations(
  annotations: readonly StoredAnnotation[],
  order: AnnotationSortOrder = 'reading',
): StoredAnnotation[] {
  if (annotations.length <= 1) return [...annotations];

  if (order === 'newest') {
    return annotations
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const byCreated = compareCreatedAtAscending(b.item, a.item);
        return byCreated !== 0 ? byCreated : b.index - a.index;
      })
      .map((entry) => entry.item);
  }

  return annotations
    .map((item, index) => ({
      item,
      index,
      parsedCfi: parseComparableCfi(item.cfi),
    }))
    .sort((a, b) => {
      if (a.parsedCfi && b.parsedCfi) {
        try {
          const cmp = sharedEpubCfi.compare(a.parsedCfi, b.parsedCfi);
          if (cmp !== 0) return cmp;
        } catch {
          // Fall back to createdAt ordering if EpubCFI comparison fails unexpectedly.
        }
      } else if (a.parsedCfi && !b.parsedCfi) {
        return -1;
      } else if (!a.parsedCfi && b.parsedCfi) {
        return 1;
      }

      const byCreated = compareCreatedAtAscending(a.item, b.item);
      return byCreated !== 0 ? byCreated : a.index - b.index;
    })
    .map((entry) => entry.item);
}

export function annotationChapters(annotations: readonly StoredAnnotation[]): string[] {
  const ordered = sortAnnotations(annotations, 'reading');
  const seen = new Set<string>();
  const chapters: string[] = [];
  for (const annotation of ordered) {
    const chapter = annotation.chapter?.trim();
    if (chapter && !seen.has(chapter)) {
      seen.add(chapter);
      chapters.push(chapter);
    }
  }
  return chapters;
}

export function filterAnnotations(
  annotations: readonly StoredAnnotation[],
  options: AnnotationFilterOptions = {},
): StoredAnnotation[] {
  const sorted = sortAnnotations(annotations, options.sortOrder ?? 'reading');
  const normalizedQuery = options.query?.replace(/\s+/g, ' ').trim().toLowerCase() ?? '';
  const chapterFilter = options.chapter?.trim() ?? '';
  const noteFilter = options.noteFilter ?? 'all';

  if (!normalizedQuery && !chapterFilter && noteFilter === 'all') {
    return sorted;
  }

  return sorted.filter((annotation) => {
    if (chapterFilter && (annotation.chapter?.trim() ?? '') !== chapterFilter) {
      return false;
    }
    const hasNote = annotation.note.trim().length > 0;
    if (noteFilter === 'with-notes' && !hasNote) return false;
    if (noteFilter === 'without-notes' && hasNote) return false;

    if (normalizedQuery) {
      const excerptMatch = annotation.excerpt.toLowerCase().includes(normalizedQuery);
      const noteMatch = annotation.note.toLowerCase().includes(normalizedQuery);
      const chapterMatch = (annotation.chapter ?? '').toLowerCase().includes(normalizedQuery);
      if (!excerptMatch && !noteMatch && !chapterMatch) return false;
    }
    return true;
  });
}

function compareSavedAtAscending(left: StoredReaderLocation, right: StoredReaderLocation): number {
  const leftTime = Date.parse(left.savedAt);
  const rightTime = Date.parse(right.savedAt);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return leftTime < rightTime ? -1 : 1;
  }
  if (left.savedAt !== right.savedAt) {
    return left.savedAt < right.savedAt ? -1 : 1;
  }
  return 0;
}

export function sortBookmarksForExport(
  bookmarks: readonly StoredReaderLocation[],
  order: AnnotationSortOrder = 'reading',
): StoredReaderLocation[] {
  if (bookmarks.length <= 1) return [...bookmarks];

  if (order === 'newest') {
    return bookmarks
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const bySaved = compareSavedAtAscending(b.item, a.item);
        return bySaved !== 0 ? bySaved : b.index - a.index;
      })
      .map((entry) => entry.item);
  }

  return bookmarks
    .map((item, index) => ({
      item,
      index,
      parsedCfi: parseComparableCfi(item.cfi),
    }))
    .sort((a, b) => {
      if (a.parsedCfi && b.parsedCfi) {
        try {
          const cmp = sharedEpubCfi.compare(a.parsedCfi, b.parsedCfi);
          if (cmp !== 0) return cmp;
        } catch {
          // Fall back to percentage and savedAt ordering if EpubCFI comparison fails.
        }
      }
      if (
        Number.isFinite(a.item.percentage) &&
        Number.isFinite(b.item.percentage) &&
        a.item.percentage !== b.item.percentage
      ) {
        return a.item.percentage - b.item.percentage;
      }
      const bySaved = compareSavedAtAscending(a.item, b.item);
      return bySaved !== 0 ? bySaved : a.index - b.index;
    })
    .map((entry) => entry.item);
}

export function annotationsMarkdown(
  title: string,
  annotations: readonly StoredAnnotation[],
  headingOrOptions: string | AnnotationsMarkdownOptions = {},
): string {
  const options: AnnotationsMarkdownOptions =
    typeof headingOrOptions === 'string' ? { heading: headingOrOptions } : headingOrOptions;
  const sortOrder: AnnotationSortOrder = options.sortOrder ?? 'reading';
  const sorted = sortAnnotations(annotations, sortOrder);
  const sortedBookmarks = sortBookmarksForExport(options.bookmarks ?? [], sortOrder);
  return formatAnnotationsMarkdown(title, sorted, sortedBookmarks, options);
}

export function bookmarksMarkdown(
  title: string,
  bookmarks: readonly StoredReaderLocation[],
  headingOrOptions: string | BookmarksMarkdownOptions = {},
): string {
  const options: BookmarksMarkdownOptions =
    typeof headingOrOptions === 'string' ? { heading: headingOrOptions } : headingOrOptions;
  const sortedBookmarks = sortBookmarksForExport(bookmarks, options.sortOrder ?? 'reading');
  return formatBookmarksMarkdown(title, sortedBookmarks, options);
}
