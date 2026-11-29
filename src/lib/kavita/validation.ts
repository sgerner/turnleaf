import type { KavitaProgress } from './types';

export const EMPTY_DATE = '0001-01-01T00:00:00';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isInteger(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function normalizeKavitaUtcTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('0001-01-01')) return null;
  let candidate = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/i, '$1T$2')
    .replace(/(T\d{2}:\d{2}:\d{2}\.\d{3})\d+/, '$1');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(candidate)) {
    candidate = `${candidate}Z`;
  }
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.startsWith('0001-01-01') ? null : iso;
}

export function isKavitaProgress(value: unknown): value is KavitaProgress {
  return (
    isRecord(value) &&
    isInteger(value.libraryId) &&
    isInteger(value.seriesId) &&
    isInteger(value.volumeId) &&
    isInteger(value.chapterId) &&
    isInteger(value.pageNum) &&
    (value.bookScrollId === undefined ||
      value.bookScrollId === null ||
      isString(value.bookScrollId)) &&
    (value.lastModifiedUtc === undefined || isString(value.lastModifiedUtc))
  );
}

export function normalizeKavitaProgress(value: unknown): KavitaProgress | null {
  if (
    !isRecord(value) ||
    !isInteger(value.libraryId) ||
    !isInteger(value.seriesId) ||
    !isInteger(value.volumeId) ||
    !isInteger(value.chapterId) ||
    !isInteger(value.pageNum) ||
    (value.bookScrollId !== undefined &&
      value.bookScrollId !== null &&
      !isString(value.bookScrollId)) ||
    (value.lastModifiedUtc !== undefined &&
      value.lastModifiedUtc !== null &&
      !isString(value.lastModifiedUtc))
  ) {
    return null;
  }
  const lastModifiedUtc = isString(value.lastModifiedUtc)
    ? normalizeKavitaUtcTimestamp(value.lastModifiedUtc)
    : null;
  const progress: KavitaProgress = {
    libraryId: value.libraryId,
    seriesId: value.seriesId,
    volumeId: value.volumeId,
    chapterId: value.chapterId,
    pageNum: value.pageNum,
  };
  if (value.bookScrollId !== undefined) progress.bookScrollId = value.bookScrollId;
  if (lastModifiedUtc !== null) progress.lastModifiedUtc = lastModifiedUtc;
  return progress;
}

export function readHealthVersion(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  if (value.version === undefined || value.version === null) return null;
  return isString(value.version) ? value.version : null;
}
