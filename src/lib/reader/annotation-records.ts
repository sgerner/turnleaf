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
}

export const MAX_ANNOTATIONS = 200;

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
  return {
    id: candidate.id,
    cfi: candidate.cfi,
    excerpt: candidate.excerpt,
    note: candidate.note,
    createdAt: candidate.createdAt,
    ...normalizeAnnotationLocationMetadata(candidate as AnnotationLocationMetadata),
  };
}

export function parseStoredAnnotationItems(values: readonly unknown[]): StoredAnnotation[] {
  return values.filter(isRawAnnotation).map(toStoredAnnotation);
}

export function parseStoredAnnotations(raw: string | null): StoredAnnotation[] {
  return parseStoredArray(raw, isRawAnnotation).map(toStoredAnnotation);
}
