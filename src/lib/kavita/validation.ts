import type { KavitaAccountIdentity, KavitaProgress } from './types';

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

export function readHealthVersion(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  if (value.version === undefined || value.version === null) return null;
  return isString(value.version) ? value.version : null;
}

export function readAccountIdentity(value: unknown): KavitaAccountIdentity | null {
  if (!isRecord(value) || !isString(value.username)) return null;
  if (value.id !== undefined && value.id !== null && !isInteger(value.id, 1)) return null;
  const username = value.username.trim();
  if (!username) return null;
  const userId = isInteger(value.id, 1) ? value.id : null;
  const oidcId = isString(value.oidcId) && value.oidcId.trim() ? value.oidcId.trim() : null;
  return {
    userId,
    username,
    oidcId,
  };
}
