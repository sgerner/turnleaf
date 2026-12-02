import { afterEach, describe, expect, it } from 'vitest';
import { setLocalePreference } from '../i18n/index.svelte';
import {
  MAX_BOOKMARKS,
  findBookmark,
  formatStoredLocationLabel,
  hasCustomBookmarkLabel,
  parseBookmarks,
  parseLocationHistory,
  recordLocation,
  removeBookmark,
  renameBookmark,
  serializeLocations,
  toggleBookmark,
} from './bookmarks';

const location = { cfi: 'epubcfi(/6/2!/4/2)', href: 'chapter.xhtml', percentage: 0.25 };

describe('reader bookmarks and history', () => {
  it('toggles a CFI bookmark and preserves a custom name', () => {
    const added = toggleBookmark([], location, '2026-01-01T00:00:00.000Z');
    expect(added).toHaveLength(1);
    expect(hasCustomBookmarkLabel(added[0]!)).toBe(false);
    const renamed = renameBookmark(added, added[0]!.id, 'Chapter one');
    expect(renamed[0]?.label).toBe('Chapter one');
    expect(hasCustomBookmarkLabel(renamed[0]!)).toBe(true);
    expect(toggleBookmark(renamed, location)).toEqual([]);
  });

  it('stops evicting custom-named bookmarks at MAX_BOOKMARKS and keeps removal active', () => {
    let bookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/2!/4/1)', href: 'chapter-1.xhtml', percentage: 0.01 },
      '2026-01-01T00:00:00.000Z',
    );
    bookmarks = renameBookmark(bookmarks, bookmarks[0]!.id, 'Favorite opening scene');

    for (let index = 2; index <= MAX_BOOKMARKS; index += 1) {
      bookmarks = toggleBookmark(
        bookmarks,
        {
          cfi: `epubcfi(/6/2!/4/${index})`,
          href: `chapter-${index}.xhtml`,
          percentage: index / 200,
        },
        `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      );
    }

    expect(bookmarks).toHaveLength(MAX_BOOKMARKS);
    expect(bookmarks.at(-1)?.label).toBe('Favorite opening scene');

    const overflowLocation = {
      cfi: 'epubcfi(/6/2!/4/999)',
      href: 'overflow.xhtml',
      percentage: 0.99,
    };
    const blocked = toggleBookmark(bookmarks, overflowLocation, '2026-01-02T00:00:00.000Z');
    expect(blocked).not.toBe(bookmarks);
    expect(blocked).toEqual(bookmarks);
    expect(blocked.at(-1)?.label).toBe('Favorite opening scene');

    const afterToggleRemove = toggleBookmark(bookmarks, {
      cfi: 'epubcfi(/6/2!/4/2)',
      href: 'chapter-2.xhtml',
      percentage: 0.01,
    });
    expect(afterToggleRemove).toHaveLength(MAX_BOOKMARKS - 1);
    expect(afterToggleRemove.at(-1)?.label).toBe('Favorite opening scene');

    const addedAfterFreeingSlot = toggleBookmark(
      afterToggleRemove,
      overflowLocation,
      '2026-01-02T00:00:00.000Z',
    );
    expect(addedAfterFreeingSlot).toHaveLength(MAX_BOOKMARKS);
    expect(addedAfterFreeingSlot[0]?.href).toBe('overflow.xhtml');
    expect(addedAfterFreeingSlot.at(-1)?.label).toBe('Favorite opening scene');
  });

  it('loads all valid stored bookmarks while keeping recent location history capped at 12', () => {
    const stored = Array.from({ length: MAX_BOOKMARKS + 4 }, (_, index) => ({
      id: `epubcfi(/6/${index + 1})|chapter.xhtml`,
      cfi: `epubcfi(/6/${index + 1})`,
      href: 'chapter.xhtml',
      percentage: 0.1,
      label: `Custom ${index + 1}`,
      savedAt: '2026-01-01T00:00:00.000Z',
    }));

    expect(parseBookmarks(JSON.stringify(stored))).toHaveLength(MAX_BOOKMARKS + 4);
    expect(parseLocationHistory(JSON.stringify(stored))).toHaveLength(12);
  });

  it('records newest locations first and removes a bookmark by id', () => {
    const first = recordLocation([], location, '2026-01-01T00:00:00.000Z');
    const second = recordLocation(
      first,
      { ...location, cfi: 'epubcfi(/6/4!/4/2)', percentage: 0.5 },
      '2026-01-02T00:00:00.000Z',
    );
    expect(second.map((item) => item.percentage)).toEqual([0.5, 0.25]);
    expect(removeBookmark(second, second[0]!.id)).toHaveLength(1);
  });

  it('matches saved bookmarks with findBookmark even after renaming', () => {
    const added = toggleBookmark([], location, '2026-01-01T00:00:00.000Z');
    const renamed = renameBookmark(added, added[0]!.id, 'Key passage');

    expect(findBookmark(renamed, { cfi: location.cfi, href: location.href })).toEqual(renamed[0]);
    expect(findBookmark(renamed, { cfi: location.cfi, href: 'other.xhtml' })).toBeNull();
    expect(findBookmark(renamed, { cfi: 'epubcfi(/6/9)', href: location.href })).toBeNull();
  });

  it('round-trips locations through serializeLocations and ignores malformed persisted values', () => {
    const saved = toggleBookmark([], location, '2026-01-01T00:00:00.000Z');
    const serialized = serializeLocations(saved);

    expect(parseBookmarks(serialized)).toEqual(saved);
    expect(parseLocationHistory(serialized)).toEqual(saved);
    expect(parseBookmarks(null)).toEqual([]);
    expect(parseBookmarks('')).toEqual([]);
    expect(parseBookmarks('{bad')).toEqual([]);
    expect(parseBookmarks('{"bad":true}')).toEqual([]);
    expect(parseBookmarks(JSON.stringify([{ ...location, id: 'x' }]))).toEqual([]);
    expect(parseLocationHistory(null)).toEqual([]);
    expect(parseLocationHistory('')).toEqual([]);
  });

  afterEach(async () => {
    await setLocalePreference('system');
  });

  it('localizes untitled bookmark and history fallbacks while preserving custom names', async () => {
    const untitled = { cfi: 'epubcfi(/6/2!/4/2)', href: '#frag', percentage: 0.42 };

    await setLocalePreference('en');
    const createdInEnglish = toggleBookmark([], untitled, '2026-01-01T00:00:00.000Z');
    expect(createdInEnglish[0]?.label).toBe('42% · current page');

    await setLocalePreference('es');
    expect(formatStoredLocationLabel(createdInEnglish[0]!)).toBe('42% · página actual');
    expect(hasCustomBookmarkLabel(createdInEnglish[0]!)).toBe(false);

    const historyInSpanish = recordLocation([], untitled, '2026-01-01T00:00:00.000Z');
    expect(historyInSpanish[0]?.label).toBe('42% · página actual');

    await setLocalePreference('ja');
    expect(formatStoredLocationLabel(historyInSpanish[0]!)).toBe('42% · 現在のページ');
    expect(hasCustomBookmarkLabel(historyInSpanish[0]!)).toBe(false);

    const customRenamed = renameBookmark(createdInEnglish, createdInEnglish[0]!.id, 'Key passage');
    expect(formatStoredLocationLabel(customRenamed[0]!)).toBe('Key passage');
    expect(hasCustomBookmarkLabel(customRenamed[0]!)).toBe(true);
  });
});
