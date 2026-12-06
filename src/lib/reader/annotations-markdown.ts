import type { StoredAnnotation } from './annotation-records';
import type { StoredReaderLocation } from './bookmarks';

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
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T\s]/;

function clampPercentage(value: number): number {
  return Math.max(0, Math.min(1, value));
}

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

export function formatAnnotationPercentage(percentage?: number): string {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) return '';
  return `${Math.round(clampPercentage(percentage) * 100)}%`;
}

export function formatAnnotationDate(createdAt: string, locale?: string): string {
  const trimmed = createdAt.trim();
  if (!trimmed) return '';

  let parsedDate: Date | null = null;
  const dateOnlyMatch = trimmed.match(ISO_DATE_ONLY_PATTERN);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const candidate = new Date(year, month - 1, day);
    if (!Number.isNaN(candidate.getTime())) parsedDate = candidate;
  } else if (ISO_DATE_TIME_PATTERN.test(trimmed)) {
    const candidate = new Date(trimmed);
    if (!Number.isNaN(candidate.getTime())) parsedDate = candidate;
  }

  if (parsedDate) {
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(parsedDate);
    } catch {
      return new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(parsedDate);
    }
  }

  return trimmed;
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

function formatBookmarkMarkdownItem(
  bookmark: StoredReaderLocation,
  locale?: string,
  resolveBookmarkChapter?: (bookmark: StoredReaderLocation) => string | undefined,
): string {
  const cleanLabel =
    sanitizeWellFormedUnicode(bookmark.label).replace(/\s+/g, ' ').trim() || 'Bookmark';
  const metaParts: string[] = [];
  const chapter = sanitizeWellFormedUnicode(resolveBookmarkChapter?.(bookmark) ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (chapter && !cleanLabel.toLowerCase().includes(chapter.toLowerCase())) {
    metaParts.push(chapter);
  }
  const progress = formatAnnotationPercentage(bookmark.percentage);
  if (progress && !cleanLabel.includes(progress)) {
    metaParts.push(progress);
  }
  const localDate = formatAnnotationDate(bookmark.savedAt, locale);
  if (localDate) {
    metaParts.push(localDate);
  }
  return metaParts.length > 0 ? `- ${cleanLabel} (*${metaParts.join(' · ')}*)` : `- ${cleanLabel}`;
}

function appendBookmarksMarkdownSection(
  lines: string[],
  sortedBookmarks: readonly StoredReaderLocation[],
  options: {
    locale?: string | undefined;
    bookmarksHeading?: string | undefined;
    resolveBookmarkChapter?: ((bookmark: StoredReaderLocation) => string | undefined) | undefined;
  },
): void {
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

export function formatAnnotationsMarkdown(
  title: string,
  sorted: readonly StoredAnnotation[],
  sortedBookmarks: readonly StoredReaderLocation[],
  options: AnnotationsMarkdownOptions,
): string {
  const cleanTitle = sanitizeWellFormedUnicode(title).replace(/\s+/g, ' ').trim() || 'Book';
  const heading =
    sanitizeWellFormedUnicode(options.heading ?? '')
      .replace(/\s+/g, ' ')
      .trim() || `Notes for ${cleanTitle}`;
  const lines = [`# ${heading}`, ''];
  appendMarkdownMetadataHeader(lines, cleanTitle, options);

  const sortOrder: AnnotationSortOrder = options.sortOrder ?? 'reading';
  const defaultChapter = options.defaultChapter ?? 'Highlights';

  if (sortOrder === 'newest') {
    if (sorted.length > 0 && sortedBookmarks.length > 0) {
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

  if (sortedBookmarks.length > 0) {
    appendBookmarksMarkdownSection(lines, sortedBookmarks, options);
  }

  return `${lines.join('\n').trim()}\n`;
}

export function formatBookmarksMarkdown(
  title: string,
  sortedBookmarks: readonly StoredReaderLocation[],
  options: BookmarksMarkdownOptions,
): string {
  const cleanTitle = sanitizeWellFormedUnicode(title).replace(/\s+/g, ' ').trim() || 'Book';
  const templates = resolveHeaderTemplates(options.locale);
  const heading =
    sanitizeWellFormedUnicode(options.heading ?? '')
      .replace(/\s+/g, ' ')
      .trim() || templates.bookmarksForTitle.replace('{title}', cleanTitle);
  const lines = [`# ${heading}`, ''];
  appendMarkdownMetadataHeader(lines, cleanTitle, options);
  appendBookmarksMarkdownSection(lines, sortedBookmarks, options);
  return `${lines.join('\n').trim()}\n`;
}
