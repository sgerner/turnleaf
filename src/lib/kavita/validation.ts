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

const KAVITA_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-](\d{2}):?(\d{2}))?)?$/i;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function normalizeKavitaUtcTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || trimmed.startsWith('0001-01-01')) return null;
  const match = KAVITA_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }

  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const millisecond = match[7] !== undefined ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;

  let offsetMinutes = 0;
  const offsetToken = match[8];
  if (offsetToken && offsetToken.toUpperCase() !== 'Z') {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return null;
    }
    const sign = offsetToken.startsWith('-') ? -1 : 1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }

  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(hour, minute, second, millisecond);
  const utcDate = new Date(parsed.getTime() - offsetMinutes * 60_000);
  const utcYear = utcDate.getUTCFullYear();
  if (!Number.isFinite(utcDate.getTime()) || utcYear < 1 || utcYear > 9999) {
    return null;
  }
  const iso = utcDate.toISOString();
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
  if (!isRecord(value)) return null;
  return isString(value.version) && value.version.trim() ? value.version.trim() : null;
}

export function readAccountIdentity(value: unknown): KavitaAccountIdentity | null {
  if (!isRecord(value) || !isString(value.username)) return null;
  if (value.id !== undefined && value.id !== null && !isInteger(value.id, 1)) return null;
  const username = value.username.trim();
  if (!username) return null;
  const userId = isInteger(value.id, 1) ? value.id : null;
  const oidcId = isString(value.oidcId) && value.oidcId.trim() ? value.oidcId.trim() : null;
  const kavitaVersion =
    isString(value.kavitaVersion) && value.kavitaVersion.trim() ? value.kavitaVersion.trim() : null;
  return {
    userId,
    username,
    oidcId,
    ...(kavitaVersion !== null ? { kavitaVersion } : {}),
  };
}
