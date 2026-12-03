import { EpubCFI } from 'epubjs';
import { parseStoredArray } from './preferences';

export interface AnnotationLocationMetadata {
  href?: string | undefined;
  chapter?: string | undefined;
  percentage?: number | undefined;
  prefix?: string | undefined;
  suffix?: string | undefined;
}

export type AnnotationMetadata = AnnotationLocationMetadata;

export interface AnnotationRepair {
  id: string;
  cfi: string;
  href?: string | undefined;
}

export interface StoredAnnotation {
  id: string;
  cfi: string;
  excerpt: string;
  note: string;
  createdAt: string;
  href?: string;
  chapter?: string;
  percentage?: number;
  prefix?: string;
  suffix?: string;
}

const MAX_CONTEXT_LENGTH = 120;

function optionalText(value: string | undefined, maxLength?: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return maxLength !== undefined ? normalized.slice(0, maxLength) : normalized;
}

function optionalPrefix(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return normalized.slice(-MAX_CONTEXT_LENGTH);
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
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T\s]/;

function clampPercentage(value: number): number {
  return Math.max(0, Math.min(1, value));
}

type NormalizedAnnotationMetadata = Partial<
  Pick<StoredAnnotation, 'href' | 'chapter' | 'percentage' | 'prefix' | 'suffix'>
>;

function normalizeLocationMetadata(
  metadata?: AnnotationLocationMetadata | null,
): NormalizedAnnotationMetadata {
  if (!metadata || typeof metadata !== 'object') return {};
  const result: NormalizedAnnotationMetadata = {};
  if (typeof metadata.href === 'string') {
    const href = optionalText(metadata.href.split('#', 1)[0]);
    if (href) result.href = href;
  }
  if (typeof metadata.chapter === 'string') {
    const chapter = optionalText(metadata.chapter);
    if (chapter) result.chapter = chapter;
  }
  if (typeof metadata.percentage === 'number' && Number.isFinite(metadata.percentage)) {
    result.percentage = clampPercentage(metadata.percentage);
  }
  if (typeof metadata.prefix === 'string') {
    const prefix = optionalPrefix(metadata.prefix);
    if (prefix) result.prefix = prefix;
  }
  if (typeof metadata.suffix === 'string') {
    const suffix = optionalText(metadata.suffix, MAX_CONTEXT_LENGTH);
    if (suffix) result.suffix = suffix;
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
  prefix?: unknown;
  suffix?: unknown;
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
    ...normalizeLocationMetadata({
      ...(typeof candidate.href === 'string' ? { href: candidate.href } : {}),
      ...(typeof candidate.chapter === 'string' ? { chapter: candidate.chapter } : {}),
      ...(typeof candidate.percentage === 'number' ? { percentage: candidate.percentage } : {}),
    }),
    ...(typeof candidate.prefix === 'string' && candidate.prefix.length > 0
      ? { prefix: candidate.prefix }
      : {}),
    ...(typeof candidate.suffix === 'string' && candidate.suffix.length > 0
      ? { suffix: candidate.suffix }
      : {}),
  }));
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
  metadata: AnnotationLocationMetadata & { createdAt?: string | undefined },
): StoredAnnotation[];
export function addAnnotation(
  annotations: StoredAnnotation[],
  cfi: string,
  excerpt: string,
  note: string,
  createdAtOrMetadata:
    | string
    | (AnnotationLocationMetadata & { createdAt?: string | undefined }) = new Date().toISOString(),
  metadataArg?: AnnotationLocationMetadata,
): StoredAnnotation[] {
  const trimmedCfi = cfi.trim();
  const trimmedExcerpt = excerpt.trim();
  if (!trimmedCfi || !trimmedExcerpt) return annotations;

  const createdAt =
    typeof createdAtOrMetadata === 'string'
      ? createdAtOrMetadata
      : (createdAtOrMetadata?.createdAt ?? new Date().toISOString());
  const rawMetadata = typeof createdAtOrMetadata === 'string' ? metadataArg : createdAtOrMetadata;
  const normalizedMetadata = normalizeLocationMetadata(rawMetadata);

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

export function repairAnnotations(
  annotations: StoredAnnotation[],
  repairs: readonly AnnotationRepair[],
): StoredAnnotation[] {
  if (!repairs.length) return annotations;
  const byId = new Map(repairs.map((repair) => [repair.id, repair]));
  const occupiedAnchors: Array<{ id: string; cfi: string; href: string | undefined }> = [];
  for (const annotation of annotations) {
    if (!byId.has(annotation.id)) {
      occupiedAnchors.push({
        id: annotation.id,
        cfi: annotation.cfi.trim(),
        href: annotation.href,
      });
    }
  }
  const hasAnchorCollision = (id: string, cfi: string, href: string | undefined): boolean =>
    occupiedAnchors.some(
      (anchor) =>
        anchor.id !== id && anchor.cfi === cfi && (!href || !anchor.href || href === anchor.href),
    );

  let changed = false;
  const next = annotations.map((annotation) => {
    const repair = byId.get(annotation.id);
    if (!repair) return annotation;
    const trimmedCfi = repair.cfi.trim();
    if (!trimmedCfi) {
      occupiedAnchors.push({
        id: annotation.id,
        cfi: annotation.cfi.trim(),
        href: annotation.href,
      });
      return annotation;
    }
    const href = optionalText(repair.href?.split('#', 1)[0]) ?? annotation.href;
    if (trimmedCfi === annotation.cfi && href === annotation.href) {
      occupiedAnchors.push({ id: annotation.id, cfi: trimmedCfi, href });
      return annotation;
    }
    if (hasAnchorCollision(annotation.id, trimmedCfi, href)) {
      occupiedAnchors.push({
        id: annotation.id,
        cfi: annotation.cfi.trim(),
        href: annotation.href,
      });
      return annotation;
    }
    occupiedAnchors.push({ id: annotation.id, cfi: trimmedCfi, href });
    changed = true;
    return {
      ...annotation,
      cfi: trimmedCfi,
      ...(href ? { href } : {}),
    };
  });
  return changed ? next : annotations;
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

export function formatAnnotationPercentage(percentage?: number): string {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) return '';
  return `${Math.round(clampPercentage(percentage) * 100)}%`;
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
  const chapter = annotation.chapter?.replace(/\s+/g, ' ').trim();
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
