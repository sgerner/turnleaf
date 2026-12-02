import { parseStoredArray } from './preferences';

export type StudySyncState = 'synced' | 'pending_create' | 'pending_update' | 'pending_delete';

export interface AnnotationLocationMetadata {
  href?: string;
  chapter?: string;
  percentage?: number;
}

export interface StoredAnnotation extends AnnotationLocationMetadata {
  id: string;
  cfi: string;
  excerpt: string;
  note: string;
  createdAt: string;
  updatedAt?: string;
  remoteId?: number | null;
  xpath?: string | null;
  endingXPath?: string | null;
  pageNumber?: number;
  context?: string | null;
  chapterTitle?: string | null;
  slotIndex?: number;
  containsSpoiler?: boolean;
  syncState?: StudySyncState;
}

export type AnnotationSortOrder = 'reading' | 'newest';
export type AnnotationNoteFilter = 'all' | 'with-notes' | 'without-notes';

export interface AnnotationFilterOptions {
  query?: string;
  chapter?: string;
  noteFilter?: AnnotationNoteFilter;
  sortOrder?: AnnotationSortOrder;
}

export interface AnnotationsMarkdownOptions {
  locale?: string;
  defaultChapter?: string;
  heading?: string;
}

export const MAX_ANNOTATIONS = 200;

interface ComparableCfiComponent {
  steps: number[];
  offset: number | null;
}

interface ComparableCfi {
  spinePos: number;
  steps: number[];
  offset: number | null;
}

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T\s]/;

function clampPercentage(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function normalizeLocationMetadata(
  metadata?: AnnotationLocationMetadata | null,
): AnnotationLocationMetadata {
  if (!metadata || typeof metadata !== 'object') return {};
  const result: AnnotationLocationMetadata = {};
  if (typeof metadata.href === 'string') {
    const href = metadata.href.trim();
    if (href) result.href = href;
  }
  if (typeof metadata.chapter === 'string') {
    const chapter = metadata.chapter.replace(/\s+/g, ' ').trim();
    if (chapter) result.chapter = chapter;
  }
  if (typeof metadata.percentage === 'number' && Number.isFinite(metadata.percentage)) {
    result.percentage = clampPercentage(metadata.percentage);
  }
  return result;
}

interface RawAnnotationRecord {
  id: string;
  cfi: string;
  excerpt: string;
  note: string;
  createdAt: string;
  href?: unknown;
  chapter?: unknown;
  percentage?: unknown;
}

function isRawAnnotation(value: unknown): value is RawAnnotationRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<RawAnnotationRecord>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.cfi === 'string' &&
    typeof candidate.excerpt === 'string' &&
    typeof candidate.note === 'string' &&
    typeof candidate.createdAt === 'string'
  );
}

export function isStoredAnnotation(value: unknown): value is StoredAnnotation {
  return isRawAnnotation(value);
}

export function serializeAnnotations(annotations: readonly StoredAnnotation[]): string {
  return JSON.stringify(annotations);
}

export function parseAnnotations(raw: string | null): StoredAnnotation[] {
  return parseStoredArray(raw, isRawAnnotation).map((candidate) => ({
    id: candidate.id,
    cfi: candidate.cfi,
    excerpt: candidate.excerpt,
    note: candidate.note,
    createdAt: candidate.createdAt,
    ...normalizeLocationMetadata(candidate as AnnotationLocationMetadata),
  }));
}

type AddAnnotationStudyMetadata = Partial<
  Pick<
    StoredAnnotation,
    | 'xpath'
    | 'endingXPath'
    | 'pageNumber'
    | 'context'
    | 'chapterTitle'
    | 'slotIndex'
    | 'containsSpoiler'
    | 'syncState'
  >
>;

export type AddAnnotationMetadata = AnnotationLocationMetadata & AddAnnotationStudyMetadata;

function pickStudyMetadata(
  metadata?: AddAnnotationStudyMetadata | null,
): AddAnnotationStudyMetadata {
  if (!metadata || typeof metadata !== 'object') return {};
  const result: AddAnnotationStudyMetadata = {};
  if (metadata.xpath !== undefined) result.xpath = metadata.xpath;
  if (metadata.endingXPath !== undefined) result.endingXPath = metadata.endingXPath;
  if (metadata.pageNumber !== undefined) result.pageNumber = metadata.pageNumber;
  if (metadata.context !== undefined) result.context = metadata.context;
  if (metadata.chapterTitle !== undefined) result.chapterTitle = metadata.chapterTitle;
  if (metadata.slotIndex !== undefined) result.slotIndex = metadata.slotIndex;
  if (metadata.containsSpoiler !== undefined) result.containsSpoiler = metadata.containsSpoiler;
  if (metadata.syncState !== undefined) result.syncState = metadata.syncState;
  return result;
}

export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  createdAt?: string,
  metadata?: AddAnnotationMetadata,
): StoredAnnotation[];
export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  metadata: AddAnnotationMetadata & { createdAt?: string },
): StoredAnnotation[];
export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  createdAtOrMetadata:
    string | (AddAnnotationMetadata & { createdAt?: string }) = new Date().toISOString(),
  metadataArg?: AddAnnotationMetadata,
): StoredAnnotation[] {
  const trimmedCfi = cfi.trim();
  const trimmedExcerpt = excerpt.trim();
  if (!trimmedCfi || !trimmedExcerpt) return annotations;

  const createdAt =
    typeof createdAtOrMetadata === 'string'
      ? createdAtOrMetadata
      : (createdAtOrMetadata?.createdAt ?? new Date().toISOString());
  const rawMetadata = typeof createdAtOrMetadata === 'string' ? metadataArg : createdAtOrMetadata;
  const normalizedMetadata = {
    ...pickStudyMetadata(rawMetadata),
    ...normalizeLocationMetadata(rawMetadata),
  };

  const trimmedNote = note.trim().slice(0, 2000);
  const existing = annotations.find((annotation) => annotation.cfi === trimmedCfi);
  if (existing) {
    return annotations.map((annotation) =>
      annotation.id === existing.id
        ? {
            ...annotation,
            ...normalizedMetadata,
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
      excerpt: trimmedExcerpt.slice(0, 500),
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
    annotation.id === id ? { ...annotation, note: note.trim().slice(0, 2000) } : annotation,
  );
}

export function removeAnnotation(annotations: StoredAnnotation[], id: string): StoredAnnotation[] {
  return annotations.filter((annotation) => annotation.id !== id);
}

function parseCfiComponent(componentStr: string): ComparableCfiComponent | null {
  const parts = componentStr.split(':');
  const rawSteps = (parts[0] ?? '').split('/');
  if (rawSteps[0] === '') {
    rawSteps.shift();
  }
  const steps: number[] = [];
  for (const stepStr of rawSteps) {
    const num = Number.parseInt(stepStr, 10);
    if (Number.isNaN(num)) return null;
    const index = num % 2 === 0 ? num / 2 - 1 : (num - 1) / 2;
    if (!Number.isFinite(index)) return null;
    steps.push(index);
  }
  let offset: number | null = null;
  if (parts.length > 1) {
    const terminalStr = parts[1] ?? '';
    const parsedOffset = Number.parseInt(terminalStr.split('[')[0] ?? '', 10);
    if (Number.isFinite(parsedOffset)) {
      offset = parsedOffset;
    }
  }
  return { steps, offset };
}

function parseComparableCfi(rawCfi: string): ComparableCfi | null {
  const trimmed = rawCfi.trim();
  if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')') || !trimmed.includes('!')) {
    return null;
  }
  const inner = trimmed.slice(8, -1);
  const indirection = inner.split('!');
  if (!indirection[0] || !indirection[1]) return null;

  const base = parseCfiComponent(indirection[0]);
  if (!base || base.steps.length < 2) return null;
  const spinePos = base.steps[1];
  if (spinePos === undefined || !Number.isFinite(spinePos) || spinePos < 0) return null;

  const allRanges = inner.split(',');
  if (allRanges.length !== 1 && allRanges.length !== 3) return null;

  const pathRanges = indirection[1].split(',');
  const path = parseCfiComponent(pathRanges[0] ?? '');
  if (!path) return null;

  if (allRanges.length === 3) {
    const start = parseCfiComponent(allRanges[1] ?? '');
    const end = parseCfiComponent(allRanges[2] ?? '');
    if (!start || !end) return null;
    if (path.steps.length + start.steps.length === 0) return null;
    return {
      spinePos,
      steps: [...path.steps, ...start.steps],
      offset: start.offset,
    };
  }

  if (path.steps.length === 0) return null;
  return {
    spinePos,
    steps: path.steps,
    offset: path.offset,
  };
}

function compareComparableCfi(left: ComparableCfi, right: ComparableCfi): number {
  if (left.spinePos !== right.spinePos) {
    return left.spinePos > right.spinePos ? 1 : -1;
  }
  for (let i = 0; i < left.steps.length; i += 1) {
    const stepA = left.steps[i]!;
    const stepB = right.steps[i];
    if (stepB === undefined) return 1;
    if (stepA !== stepB) return stepA > stepB ? 1 : -1;
  }
  if (left.steps.length < right.steps.length) {
    return -1;
  }
  const offsetA = left.offset ?? 0;
  const offsetB = right.offset ?? 0;
  if (offsetA !== offsetB) {
    return offsetA > offsetB ? 1 : -1;
  }
  return 0;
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
        const cmp = compareComparableCfi(a.parsedCfi, b.parsedCfi);
        if (cmp !== 0) return cmp;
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

export function formatAnnotationPercentage(percentage?: number): string {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) return '';
  return `${Math.round(clampPercentage(percentage) * 100)}%`;
}

export function annotationChapters(annotations: readonly StoredAnnotation[]): string[] {
  const ordered = sortAnnotations(annotations, 'reading');
  const seen = new Set<string>();
  const chapters: string[] = [];
  for (const annotation of ordered) {
    const chapter = (annotation.chapter ?? annotation.chapterTitle ?? '').trim();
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
    const annotationChapter = (annotation.chapter ?? annotation.chapterTitle ?? '').trim();
    if (chapterFilter && annotationChapter !== chapterFilter) {
      return false;
    }
    const hasNote = annotation.note.trim().length > 0;
    if (noteFilter === 'with-notes' && !hasNote) return false;
    if (noteFilter === 'without-notes' && hasNote) return false;

    if (normalizedQuery) {
      const excerptMatch = annotation.excerpt.toLowerCase().includes(normalizedQuery);
      const noteMatch = annotation.note.toLowerCase().includes(normalizedQuery);
      const chapterMatch = annotationChapter.toLowerCase().includes(normalizedQuery);
      if (!excerptMatch && !noteMatch && !chapterMatch) return false;
    }
    return true;
  });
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

function resolveMarkdownChapterHeading(
  annotation: StoredAnnotation,
  defaultChapter: string,
): string {
  const chapter = (annotation.chapter ?? annotation.chapterTitle ?? '').replace(/\s+/g, ' ').trim();
  if (chapter) return chapter;
  const fallback = defaultChapter.replace(/\s+/g, ' ').trim();
  return fallback || 'Highlights';
}

export function annotationsMarkdown(
  title: string,
  annotations: readonly StoredAnnotation[],
  headingOrOptions: string | AnnotationsMarkdownOptions = {},
): string {
  const options: AnnotationsMarkdownOptions =
    typeof headingOrOptions === 'string' ? { heading: headingOrOptions } : headingOrOptions;
  const cleanTitle = title.replace(/\s+/g, ' ').trim() || 'Book';
  const heading = options.heading?.replace(/\s+/g, ' ').trim() || `Notes for ${cleanTitle}`;
  const lines = [`# ${heading}`, ''];
  const sorted = sortAnnotations(annotations, 'reading');
  const defaultChapter = options.defaultChapter ?? 'Highlights';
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

    lines.push(`> ${annotation.excerpt.replaceAll('\n', ' ')}`, '');
    if (annotation.note) lines.push(annotation.note, '');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function libraryAnnotationsMarkdown(
  books: ReadonlyArray<{
    title: string;
    author?: string | null;
    annotations: readonly StoredAnnotation[];
  }>,
): string {
  const nonEmpty = books.filter((entry) => entry.annotations.length > 0);
  if (nonEmpty.length === 1 && nonEmpty[0]) {
    return annotationsMarkdown(nonEmpty[0].title, [...nonEmpty[0].annotations]);
  }
  const lines = ['# Highlights and notes', ''];
  for (const entry of nonEmpty) {
    lines.push(`## ${entry.title}${entry.author ? ` — ${entry.author}` : ''}`, '');
    for (const annotation of entry.annotations) {
      lines.push(
        `### ${annotation.createdAt}`,
        '',
        `> ${annotation.excerpt.replaceAll('\n', ' ')}`,
        '',
      );
      if (annotation.note) lines.push(annotation.note, '');
    }
  }
  return `${lines.join('\n').trim()}\n`;
}
