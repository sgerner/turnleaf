import { EpubCFI } from 'epubjs';
import {
  formatAnnotationDate,
  formatAnnotationPercentage,
  MAX_ANNOTATIONS,
  normalizeAnnotationLocationMetadata as normalizeLocationMetadata,
  parseStoredAnnotations,
  type AnnotationLocationMetadata,
  type StoredAnnotation,
} from './annotation-records';
import {
  hasCustomBookmarkLabel,
  locationLabel,
  normalizeBookmarkChapter,
  normalizeBookmarkExcerpt,
  type StoredReaderLocation,
} from './bookmarks';

export { formatAnnotationDate, formatAnnotationPercentage, MAX_ANNOTATIONS };
export type { AnnotationLocationMetadata, StoredAnnotation } from './annotation-records';

export const MAX_ANNOTATION_EXCERPT_CODE_POINTS = 4000;
export const MAX_ANNOTATION_NOTE_CODE_POINTS = 2000;
export const MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS = 80;

export type AnnotationSortOrder = 'reading' | 'newest';
export type AnnotationNoteFilter = 'all' | 'with-notes' | 'without-notes';

export interface AnnotationFilterOptions {
  query?: string | undefined;
  chapter?: string | undefined;
  noteFilter?: AnnotationNoteFilter | undefined;
  sortOrder?: AnnotationSortOrder | undefined;
}

export interface BookmarkFilterOptions {
  query?: string | undefined;
  chapter?: string | undefined;
  sortOrder?: AnnotationSortOrder | undefined;
}

export interface AnnotationsMarkdownOptions {
  locale?: string | undefined;
  defaultChapter?: string | undefined;
  heading?: string | undefined;
  author?: string | null | undefined;
  writers?: readonly string[] | undefined;
  series?: string | null | undefined;
  authorLine?: string | undefined;
  seriesLine?: string | undefined;
  sortOrder?: AnnotationSortOrder | undefined;
  bookmarks?: readonly StoredReaderLocation[] | undefined;
  bookmarksHeading?: string | undefined;
  highlightsHeading?: string | undefined;
  resolveBookmarkChapter?: ((bookmark: StoredReaderLocation) => string | undefined) | undefined;
}

export interface BookmarksMarkdownOptions {
  locale?: string | undefined;
  heading?: string | undefined;
  author?: string | null | undefined;
  writers?: readonly string[] | undefined;
  series?: string | null | undefined;
  authorLine?: string | undefined;
  seriesLine?: string | undefined;
  sortOrder?: AnnotationSortOrder | undefined;
  bookmarksHeading?: string | undefined;
  resolveBookmarkChapter?: ((bookmark: StoredReaderLocation) => string | undefined) | undefined;
}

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

interface MarkdownHeaderTemplates {
  readonly author: string;
  readonly series: string;
  readonly bookmarksHeading: string;
  readonly bookmarksForTitle: string;
}

const MARKDOWN_HEADER_TEMPLATES: Readonly<Record<string, MarkdownHeaderTemplates>> = {
  en: {
    author: 'Author: {author}',
    series: 'Series: {series}',
    bookmarksHeading: 'Bookmarks',
    bookmarksForTitle: 'Bookmarks for {title}',
  },
  'zh-Hans': {
    author: '作者：{author}',
    series: '系列：{series}',
    bookmarksHeading: '书签',
    bookmarksForTitle: '《{title}》的书签',
  },
  es: {
    author: 'Autor: {author}',
    series: 'Serie: {series}',
    bookmarksHeading: 'Marcadores',
    bookmarksForTitle: 'Marcadores de {title}',
  },
  fr: {
    author: 'Auteur : {author}',
    series: 'Série : {series}',
    bookmarksHeading: 'Marque-pages',
    bookmarksForTitle: 'Marque-pages pour {title}',
  },
  hi: {
    author: 'लेखक: {author}',
    series: 'श्रृंखला: {series}',
    bookmarksHeading: 'बुकमार्क',
    bookmarksForTitle: '{title} के बुकमार्क',
  },
  pt: {
    author: 'Autor: {author}',
    series: 'Série: {series}',
    bookmarksHeading: 'Marcadores',
    bookmarksForTitle: 'Marcadores de {title}',
  },
  de: {
    author: 'Autor: {author}',
    series: 'Reihe: {series}',
    bookmarksHeading: 'Lesezeichen',
    bookmarksForTitle: 'Lesezeichen zu {title}',
  },
  ja: {
    author: '著者: {author}',
    series: 'シリーズ: {series}',
    bookmarksHeading: 'しおり',
    bookmarksForTitle: '{title} のしおり',
  },
};

const DEFAULT_MARKDOWN_TEMPLATES: MarkdownHeaderTemplates = MARKDOWN_HEADER_TEMPLATES.en!;

const sharedEpubCfi = new EpubCFI();

export function sanitizeWellFormedUnicode(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(index, index + 2);
        index += 1;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += value[index]!;
    }
  }
  return out;
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(sanitizeWellFormedUnicode(value)).length;
}

export function sliceUnicodeCodePoints(value: string, maxCodePoints: number): string {
  const sanitized = sanitizeWellFormedUnicode(value);
  const limit = Math.max(0, Math.floor(Number.isFinite(maxCodePoints) ? maxCodePoints : 0));
  if (limit === 0) return '';
  const codePoints = Array.from(sanitized);
  return codePoints.length <= limit ? sanitized : codePoints.slice(0, limit).join('');
}

export function exceedsAnnotationExcerptLimit(
  excerpt: string,
  limit = MAX_ANNOTATION_EXCERPT_CODE_POINTS,
): boolean {
  return countUnicodeCodePoints(excerpt.trim()) > limit;
}

export function clipAnnotationExcerpt(
  excerpt: string,
  limit = MAX_ANNOTATION_EXCERPT_CODE_POINTS,
): string {
  const sanitized = sanitizeWellFormedUnicode(excerpt.trim());
  if (!sanitized) return '';
  const maxCodePoints = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1));
  const codePoints = Array.from(sanitized);
  if (codePoints.length <= maxCodePoints) return sanitized;
  if (maxCodePoints === 1) return '…';
  return `${codePoints
    .slice(0, maxCodePoints - 1)
    .join('')
    .trimEnd()}…`;
}

export function markdownExportFileStem(title: string, fallback = 'book'): string {
  const normalized = sanitizeWellFormedUnicode(title).normalize('NFC').trim();
  const rawStem = normalized.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^[\p{M}-]+|-+$/gu, '');
  if (!rawStem || !/[\p{L}\p{N}]/u.test(rawStem)) return fallback;

  const codePoints = Array.from(rawStem);
  if (codePoints.length <= MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS) {
    return rawStem;
  }

  let cut = MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS;
  if (/\p{M}/u.test(codePoints[cut] ?? '')) {
    while (cut > 0 && /\p{M}/u.test(codePoints[cut - 1] ?? '')) {
      cut -= 1;
    }
    if (cut > 0) cut -= 1;
  }
  const capped = codePoints
    .slice(0, cut > 0 ? cut : MAX_MARKDOWN_FILENAME_STEM_CODE_POINTS)
    .join('')
    .replace(/^[\p{M}-]+|-+$/gu, '');
  return capped && /[\p{L}\p{N}]/u.test(capped) ? capped : fallback;
}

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
    const nextNote = trimmedNote || existing.note;
    const noteChanged = nextNote !== existing.note;
    const updatedAt = noteChanged ? new Date().toISOString() : existing.updatedAt;
    return annotations.map((annotation) =>
      annotation.id === existing.id
        ? {
            ...annotation,
            ...normalizedMetadata,
            excerpt:
              countUnicodeCodePoints(clippedExcerpt) > countUnicodeCodePoints(annotation.excerpt)
                ? clippedExcerpt
                : annotation.excerpt,
            note: nextNote,
            ...(updatedAt ? { updatedAt } : {}),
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
  updatedAt = new Date().toISOString(),
): StoredAnnotation[] {
  const nextNote = sliceUnicodeCodePoints(note.trim(), MAX_ANNOTATION_NOTE_CODE_POINTS);
  const normalizedUpdatedAt = updatedAt.trim();
  return annotations.map((annotation) =>
    annotation.id === id
      ? {
          ...annotation,
          note: nextNote,
          ...(normalizedUpdatedAt ? { updatedAt: normalizedUpdatedAt } : {}),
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

function resolveHeaderTemplates(locale?: string): MarkdownHeaderTemplates {
  const trimmed = locale?.trim();
  if (!trimmed) return DEFAULT_MARKDOWN_TEMPLATES;
  const direct = MARKDOWN_HEADER_TEMPLATES[trimmed];
  if (direct) return direct;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('zh')) {
    return MARKDOWN_HEADER_TEMPLATES['zh-Hans'] ?? DEFAULT_MARKDOWN_TEMPLATES;
  }
  const base = lower.split('-')[0];
  if (base && MARKDOWN_HEADER_TEMPLATES[base]) {
    return MARKDOWN_HEADER_TEMPLATES[base]!;
  }
  return DEFAULT_MARKDOWN_TEMPLATES;
}

function resolveMarkdownAuthor(author?: string | null, writers?: readonly string[]): string {
  const primary = sanitizeWellFormedUnicode(author ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (primary) return primary;
  if (!writers || writers.length === 0) return '';
  return writers
    .map((writer) => sanitizeWellFormedUnicode(writer).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(', ');
}

function resolveMarkdownSeries(cleanTitle: string, series?: string | null): string {
  const trimmed = sanitizeWellFormedUnicode(series ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) return '';
  return trimmed.toLowerCase() !== cleanTitle.toLowerCase() ? trimmed : '';
}

function appendMarkdownMetadataHeader(
  lines: string[],
  cleanTitle: string,
  options: {
    locale?: string | undefined;
    author?: string | null | undefined;
    writers?: readonly string[] | undefined;
    series?: string | null | undefined;
    authorLine?: string | undefined;
    seriesLine?: string | undefined;
  },
): void {
  const templates = resolveHeaderTemplates(options.locale);
  const explicitAuthorLine = sanitizeWellFormedUnicode(options.authorLine ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const resolvedAuthor = resolveMarkdownAuthor(options.author, options.writers);
  const authorLine =
    explicitAuthorLine ||
    (resolvedAuthor ? templates.author.replace('{author}', resolvedAuthor) : '');

  const explicitSeriesLine = sanitizeWellFormedUnicode(options.seriesLine ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const resolvedSeries = resolveMarkdownSeries(cleanTitle, options.series);
  const seriesLine =
    explicitSeriesLine ||
    (resolvedSeries ? templates.series.replace('{series}', resolvedSeries) : '');

  if (authorLine) {
    lines.push(authorLine, '');
  }
  if (seriesLine) {
    lines.push(seriesLine, '');
  }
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

export function bookmarkChapters(bookmarks: readonly StoredReaderLocation[]): string[] {
  const ordered = sortBookmarksForExport(bookmarks, 'reading');
  const seen = new Set<string>();
  const chapters: string[] = [];
  for (const bookmark of ordered) {
    const chapter = normalizeBookmarkChapter(bookmark.chapter);
    if (chapter && !seen.has(chapter)) {
      seen.add(chapter);
      chapters.push(chapter);
    }
  }
  return chapters;
}

export function filterBookmarks(
  bookmarks: readonly StoredReaderLocation[],
  options: BookmarkFilterOptions = {},
): StoredReaderLocation[] {
  const sorted = sortBookmarksForExport(bookmarks, options.sortOrder ?? 'reading');
  const normalizedQuery = options.query?.replace(/\s+/g, ' ').trim().toLowerCase() ?? '';
  const chapterFilter = options.chapter?.trim() ?? '';

  if (!normalizedQuery && !chapterFilter) {
    return sorted;
  }

  return sorted.filter((bookmark) => {
    const chapter = normalizeBookmarkChapter(bookmark.chapter) ?? '';
    if (chapterFilter && chapter !== chapterFilter) {
      return false;
    }
    if (normalizedQuery) {
      const labelMatch = bookmark.label.toLowerCase().includes(normalizedQuery);
      const chapterMatch = chapter.toLowerCase().includes(normalizedQuery);
      const excerptMatch = (bookmark.excerpt ?? '').toLowerCase().includes(normalizedQuery);
      if (!labelMatch && !chapterMatch && !excerptMatch) return false;
    }
    return true;
  });
}

function formatBookmarkMarkdownItem(
  bookmark: StoredReaderLocation,
  locale?: string,
  resolveBookmarkChapter?: (bookmark: StoredReaderLocation) => string | undefined,
): string {
  const resolvedChapter = sanitizeWellFormedUnicode(
    normalizeBookmarkChapter(bookmark.chapter) ?? resolveBookmarkChapter?.(bookmark) ?? '',
  )
    .replace(/\s+/g, ' ')
    .trim();
  const isCustomLabel = hasCustomBookmarkLabel(bookmark);
  const rawLabel =
    !isCustomLabel && resolvedChapter
      ? locationLabel(bookmark.percentage, bookmark.href, 'current page', resolvedChapter)
      : bookmark.label;
  const cleanLabel = sanitizeWellFormedUnicode(rawLabel).replace(/\s+/g, ' ').trim() || 'Bookmark';
  const metaParts: string[] = [];
  if (resolvedChapter && !cleanLabel.toLowerCase().includes(resolvedChapter.toLowerCase())) {
    metaParts.push(resolvedChapter);
  }
  const progress = formatAnnotationPercentage(bookmark.percentage);
  if (progress && !cleanLabel.includes(progress)) {
    metaParts.push(progress);
  }
  const localDate = formatAnnotationDate(bookmark.savedAt, locale);
  if (localDate) {
    metaParts.push(localDate);
  }
  const line =
    metaParts.length > 0 ? `- ${cleanLabel} (*${metaParts.join(' · ')}*)` : `- ${cleanLabel}`;
  const cleanExcerpt = sanitizeWellFormedUnicode(normalizeBookmarkExcerpt(bookmark.excerpt) ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanExcerpt ? `${line}\n  > ${cleanExcerpt}` : line;
}

function appendBookmarksMarkdownSection(
  lines: string[],
  bookmarks: readonly StoredReaderLocation[],
  options: {
    locale?: string | undefined;
    sortOrder?: AnnotationSortOrder | undefined;
    bookmarksHeading?: string | undefined;
    resolveBookmarkChapter?: ((bookmark: StoredReaderLocation) => string | undefined) | undefined;
  },
): void {
  const sortedBookmarks = sortBookmarksForExport(bookmarks, options.sortOrder ?? 'reading');
  if (sortedBookmarks.length === 0) return;
  const templates = resolveHeaderTemplates(options.locale);
  const sectionHeading =
    sanitizeWellFormedUnicode(options.bookmarksHeading ?? '')
      .replace(/\s+/g, ' ')
      .trim() || templates.bookmarksHeading;
  lines.push(`## ${sectionHeading}`, '');
  for (const bookmark of sortedBookmarks) {
    lines.push(
      formatBookmarkMarkdownItem(bookmark, options.locale, options.resolveBookmarkChapter),
    );
  }
  lines.push('');
}

function resolveMarkdownChapterHeading(
  annotation: StoredAnnotation,
  defaultChapter: string,
): string {
  const chapter = sanitizeWellFormedUnicode(annotation.chapter ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (chapter) return chapter;
  const fallback = sanitizeWellFormedUnicode(defaultChapter).replace(/\s+/g, ' ').trim();
  return fallback || 'Highlights';
}

export function annotationsMarkdown(
  title: string,
  annotations: readonly StoredAnnotation[],
  headingOrOptions: string | AnnotationsMarkdownOptions = {},
): string {
  const options: AnnotationsMarkdownOptions =
    typeof headingOrOptions === 'string' ? { heading: headingOrOptions } : headingOrOptions;
  const cleanTitle = sanitizeWellFormedUnicode(title).replace(/\s+/g, ' ').trim() || 'Book';
  const heading =
    sanitizeWellFormedUnicode(options.heading ?? '')
      .replace(/\s+/g, ' ')
      .trim() || `Notes for ${cleanTitle}`;
  const lines = [`# ${heading}`, ''];
  appendMarkdownMetadataHeader(lines, cleanTitle, options);

  const sortOrder: AnnotationSortOrder = options.sortOrder ?? 'reading';
  const sorted = sortAnnotations(annotations, sortOrder);
  const defaultChapter = options.defaultChapter ?? 'Highlights';
  const bookmarks = options.bookmarks ?? [];

  if (sortOrder === 'newest') {
    if (sorted.length > 0 && bookmarks.length > 0) {
      const highlightsHeading =
        sanitizeWellFormedUnicode(options.highlightsHeading ?? '')
          .replace(/\s+/g, ' ')
          .trim() ||
        sanitizeWellFormedUnicode(defaultChapter).replace(/\s+/g, ' ').trim() ||
        'Highlights';
      lines.push(`## ${highlightsHeading}`, '');
    }
    for (const annotation of sorted) {
      const metaParts: string[] = [resolveMarkdownChapterHeading(annotation, defaultChapter)];
      const progress = formatAnnotationPercentage(annotation.percentage);
      if (progress) metaParts.push(progress);
      const localDate = formatAnnotationDate(annotation.createdAt, options.locale);
      if (localDate) metaParts.push(localDate);
      lines.push(`*${metaParts.join(' · ')}*`, '');
      lines.push(`> ${sanitizeWellFormedUnicode(annotation.excerpt).replaceAll('\n', ' ')}`, '');
      if (annotation.note) {
        lines.push(sanitizeWellFormedUnicode(annotation.note), '');
      }
    }
  } else {
    let activeChapter: string | null = null;
    for (const annotation of sorted) {
      const chapterHeading = resolveMarkdownChapterHeading(annotation, defaultChapter);
      if (chapterHeading !== activeChapter) {
        lines.push(`## ${chapterHeading}`, '');
        activeChapter = chapterHeading;
      }

      const metaParts: string[] = [];
      const progress = formatAnnotationPercentage(annotation.percentage);
      if (progress) metaParts.push(progress);
      const localDate = formatAnnotationDate(annotation.createdAt, options.locale);
      if (localDate) metaParts.push(localDate);
      if (metaParts.length > 0) {
        lines.push(`*${metaParts.join(' · ')}*`, '');
      }

      lines.push(`> ${sanitizeWellFormedUnicode(annotation.excerpt).replaceAll('\n', ' ')}`, '');
      if (annotation.note) {
        lines.push(sanitizeWellFormedUnicode(annotation.note), '');
      }
    }
  }

  if (bookmarks.length > 0) {
    appendBookmarksMarkdownSection(lines, bookmarks, options);
  }

  return `${lines.join('\n').trim()}\n`;
}

export function bookmarksMarkdown(
  title: string,
  bookmarks: readonly StoredReaderLocation[],
  headingOrOptions: string | BookmarksMarkdownOptions = {},
): string {
  const options: BookmarksMarkdownOptions =
    typeof headingOrOptions === 'string' ? { heading: headingOrOptions } : headingOrOptions;
  const cleanTitle = sanitizeWellFormedUnicode(title).replace(/\s+/g, ' ').trim() || 'Book';
  const templates = resolveHeaderTemplates(options.locale);
  const heading =
    sanitizeWellFormedUnicode(options.heading ?? '')
      .replace(/\s+/g, ' ')
      .trim() || templates.bookmarksForTitle.replace('{title}', cleanTitle);
  const lines = [`# ${heading}`, ''];
  appendMarkdownMetadataHeader(lines, cleanTitle, options);
  appendBookmarksMarkdownSection(lines, bookmarks, options);
  return `${lines.join('\n').trim()}\n`;
}
