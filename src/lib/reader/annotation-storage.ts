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

export function clampAnnotationPercentage(value: number): number {
  return Math.max(0, Math.min(1, value));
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
    result.percentage = clampAnnotationPercentage(metadata.percentage);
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
    ...normalizeAnnotationLocationMetadata(candidate as AnnotationLocationMetadata),
  }));
}
