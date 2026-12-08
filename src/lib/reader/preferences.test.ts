import { describe, expect, it } from 'vitest';
import { parseStoredArray, readerPreferenceKeys } from './preferences';

function isStringItem(value: unknown): value is string {
  return typeof value === 'string';
}

describe('reader preferences helpers', () => {
  it('builds per-book SQLite preference keys', () => {
    expect(readerPreferenceKeys('42')).toEqual({
      bookmarks: 'readerBookmarks:42',
      history: 'readerHistory:42',
      annotations: 'readerAnnotations:42',
      noteMeta: 'readerNoteMeta:42',
    });
  });

  it('returns an empty array for empty, invalid, or non-array payloads', () => {
    expect(parseStoredArray(null, isStringItem)).toEqual([]);
    expect(parseStoredArray('', isStringItem)).toEqual([]);
    expect(parseStoredArray('[invalid', isStringItem)).toEqual([]);
    expect(parseStoredArray('null', isStringItem)).toEqual([]);
    expect(parseStoredArray('42', isStringItem)).toEqual([]);
    expect(parseStoredArray('{"items":["a"]}', isStringItem)).toEqual([]);
  });

  it('filters entries with the type guard before applying an optional limit', () => {
    const payload = JSON.stringify([1, 'first', null, 'second', { bad: true }, 'third', 'fourth']);

    expect(parseStoredArray(payload, isStringItem)).toEqual(['first', 'second', 'third', 'fourth']);
    expect(parseStoredArray(payload, isStringItem, 2)).toEqual(['first', 'second']);
    expect(parseStoredArray(payload, isStringItem, 0)).toEqual([]);
    expect(parseStoredArray(payload, isStringItem, -3)).toEqual([]);
  });
});
