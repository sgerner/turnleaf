import { parseStoredArray } from './preferences';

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
}

export const MAX_ANNOTATIONS = 200;

interface RawAnnotationRecord {
  id: string;
  cfi: string;
  excerpt: string;
  note: string;
  createdAt: string;
  updatedAt?: unknown;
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

export function normalizeAnnotationLocationMetadata(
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
    result.percentage = Math.max(0, Math.min(1, metadata.percentage));
  }
  return result;
}

function toStoredAnnotation(candidate: RawAnnotationRecord): StoredAnnotation {
  const updatedAt =
    typeof candidate.updatedAt === 'string' && candidate.updatedAt.trim()
      ? candidate.updatedAt.trim()
      : undefined;
  return {
    id: candidate.id,
    cfi: candidate.cfi,
    excerpt: candidate.excerpt,
    note: candidate.note,
    createdAt: candidate.createdAt,
    ...(updatedAt ? { updatedAt } : {}),
    ...normalizeAnnotationLocationMetadata(candidate as AnnotationLocationMetadata),
  };
}

export function parseStoredAnnotationItems(values: readonly unknown[]): StoredAnnotation[] {
  return values.filter(isRawAnnotation).map(toStoredAnnotation);
}

export function parseStoredAnnotations(raw: string | null): StoredAnnotation[] {
  return parseStoredArray(raw, isRawAnnotation).map(toStoredAnnotation);
}

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T\s]/;

export function formatAnnotationPercentage(percentage?: number): string {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) return '';
  const clamped = Math.max(0, Math.min(1, percentage));
  return `${Math.round(clamped * 100)}%`;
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
    if (
      !Number.isNaN(candidate.getTime()) &&
      candidate.getFullYear() === year &&
      candidate.getMonth() === month - 1 &&
      candidate.getDate() === day
    ) {
      parsedDate = candidate;
    }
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

function parseSimpleCfiNumbers(cfi: string): number[] | null {
  const match = /^epubcfi\((.+)\)$/i.exec(cfi.trim());
  if (!match) return null;
  const body = match[1]!;
  const prefix = body.split(',')[0] ?? body;
  const steps: number[] = [];
  for (const token of prefix.split(/[!/]/)) {
    if (!token) continue;
    const stepMatch = /^(\d+)(?:[^:]*)?(?::(\d+))?/.exec(token);
    if (!stepMatch) return null;
    steps.push(Number(stepMatch[1]));
    if (stepMatch[2] !== undefined) {
      steps.push(Number(stepMatch[2]));
    }
  }
  return steps.length > 0 ? steps : null;
}

function compareSimpleCfi(left: number[] | null, right: number[] | null): number {
  if (left && right) {
    const limit = Math.min(left.length, right.length);
    for (let index = 0; index < limit; index += 1) {
      const diff = left[index]! - right[index]!;
      if (diff !== 0) return diff;
    }
    return left.length - right.length;
  }
  if (left && !right) return -1;
  if (!left && right) return 1;
  return 0;
}

export function sortAnnotationsForExport(
  annotations: readonly StoredAnnotation[],
): StoredAnnotation[] {
  if (annotations.length <= 1) return [...annotations];
  return annotations
    .map((item, index) => ({
      item,
      index,
      cfiSteps: parseSimpleCfiNumbers(item.cfi),
    }))
    .sort((a, b) => {
      const byCfi = compareSimpleCfi(a.cfiSteps, b.cfiSteps);
      if (byCfi !== 0) return byCfi;
      if (
        typeof a.item.percentage === 'number' &&
        typeof b.item.percentage === 'number' &&
        a.item.percentage !== b.item.percentage
      ) {
        return a.item.percentage - b.item.percentage;
      }
      if (a.item.createdAt !== b.item.createdAt) {
        return a.item.createdAt.localeCompare(b.item.createdAt);
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}
