import { describe, expect, it } from 'vitest';
import {
  MAX_BOOKMARKS,
  findBookmark,
  findBookmarksInRange,
  hasCustomBookmarkLabel,
  isBookmarkInRange,
  isValidEpubCfi,
  parseBookmarks,
  parseLocationHistory,
  recordJump,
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

  it('matches bookmarks anywhere inside a visible page CFI range across reflows', () => {
    let bookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter.xhtml', percentage: 0.1 },
      '2026-01-01T00:00:00.000Z',
    );
    bookmarks = toggleBookmark(
      bookmarks,
      { cfi: 'epubcfi(/6/2!/4/4/1:18)', href: 'chapter.xhtml', percentage: 0.14 },
      '2026-01-01T00:01:00.000Z',
    );
    bookmarks = toggleBookmark(
      bookmarks,
      { cfi: 'epubcfi(/6/2!/4/8/1:5)', href: 'chapter.xhtml', percentage: 0.22 },
      '2026-01-01T00:02:00.000Z',
    );
    expect(bookmarks).toHaveLength(3);

    const reflowedFirstPage = {
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      endCfi: 'epubcfi(/6/2!/4/6/1:40)',
      href: 'chapter.xhtml',
      percentage: 0.12,
    };
    const matched = findBookmarksInRange(bookmarks, reflowedFirstPage);
    expect(matched.map((item) => item.cfi)).toEqual([
      'epubcfi(/6/2!/4/4/1:18)',
      'epubcfi(/6/2!/4/2/1:0)',
    ]);

    // Toggling the reflowed page removes both visible bookmarks without adding a duplicate.
    const afterRemoval = toggleBookmark(bookmarks, reflowedFirstPage, '2026-01-01T00:05:00.000Z');
    expect(afterRemoval.map((item) => item.cfi)).toEqual(['epubcfi(/6/2!/4/8/1:5)']);

    // Element-level saved bookmark matches page starting at character offset 0 of that element,
    // but does not match a later page starting mid-paragraph.
    const elementBookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/2!/4/2)', href: 'chapter.xhtml', percentage: 0.1 },
      '2026-01-01T00:00:00.000Z',
    );
    expect(
      isBookmarkInRange(elementBookmarks[0]!, {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        endCfi: 'epubcfi(/6/2!/4/2/1:90)',
        href: 'chapter.xhtml',
      }),
    ).toBe(true);
    expect(
      isBookmarkInRange(elementBookmarks[0]!, {
        cfi: 'epubcfi(/6/2!/4/2/1:91)',
        endCfi: 'epubcfi(/6/2!/4/4/1:20)',
        href: 'chapter.xhtml',
      }),
    ).toBe(false);
  });

  it('validates CFIs before comparison and falls back to exact matching for malformed or synthetic strings', () => {
    expect(isValidEpubCfi('epubcfi(/6/2!/4/2/1:0)')).toBe(true);
    expect(isValidEpubCfi('epubcfi(/6/4[chap01]!/4[body]/10[p5],/2/1:1,/3:4)')).toBe(true);
    expect(isValidEpubCfi('epubcfi(/6/2)')).toBe(false);
    expect(isValidEpubCfi('epubcfi()')).toBe(false);
    expect(isValidEpubCfi('epubcfi(/6/2!/abc)')).toBe(false);
    expect(isValidEpubCfi('epubcfi(/6/2!/4/2:notanumber)')).toBe(false);
    expect(isValidEpubCfi('synthetic-page-token')).toBe(false);

    const malformedBookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/2)', href: 'chapter.xhtml', percentage: 0.1 },
      '2026-01-01T00:00:00.000Z',
    );
    expect(
      findBookmarksInRange(malformedBookmarks, {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        endCfi: 'epubcfi(/6/2!/4/6/1:20)',
        href: 'chapter.xhtml',
      }),
    ).toEqual([]);
    expect(
      findBookmarksInRange(malformedBookmarks, {
        cfi: 'epubcfi(/6/2)',
        endCfi: 'not-a-valid-cfi',
        href: 'chapter.xhtml',
      }),
    ).toHaveLength(1);
    expect(
      toggleBookmark(malformedBookmarks, {
        cfi: 'epubcfi(/6/2)',
        endCfi: 'not-a-valid-cfi',
        href: 'chapter.xhtml',
        percentage: 0.1,
      }),
    ).toEqual([]);
  });

  it('records both departure and destination on discontinuous jumps and caps jump history at 12', () => {
    const departure = {
      cfi: 'epubcfi(/6/2!/4/6/1:0)',
      endCfi: 'epubcfi(/6/2!/4/8/1:40)',
      href: 'chapter-1.xhtml',
      percentage: 0.12,
    };
    const destination = {
      cfi: 'epubcfi(/6/10!/4/2/1:0)',
      endCfi: 'epubcfi(/6/10!/4/4/1:35)',
      href: 'chapter-5.xhtml',
      percentage: 0.64,
    };

    const afterFirstJump = recordJump([], departure, destination, '2026-01-01T00:00:00.000Z');
    expect(afterFirstJump.map((entry) => entry.href)).toEqual([
      'chapter-5.xhtml',
      'chapter-1.xhtml',
    ]);
    expect('endCfi' in afterFirstJump[0]!).toBe(false);

    // Jumping back from a later page in chapter 5 promotes chapter-1 to top and keeps the new departure.
    const laterInChapterFive = {
      cfi: 'epubcfi(/6/10!/4/40/1:0)',
      href: 'chapter-5.xhtml',
      percentage: 0.72,
    };
    const afterReturnJump = recordJump(
      afterFirstJump,
      laterInChapterFive,
      departure,
      '2026-01-01T00:10:00.000Z',
    );
    expect(afterReturnJump.map((entry) => entry.cfi)).toEqual([
      'epubcfi(/6/2!/4/6/1:0)',
      'epubcfi(/6/10!/4/40/1:0)',
      'epubcfi(/6/10!/4/2/1:0)',
    ]);

    let capped = afterReturnJump;
    for (let index = 1; index <= 10; index += 1) {
      capped = recordJump(
        capped,
        { cfi: `epubcfi(/6/2!/4/${index * 2}/1:0)`, href: `dep-${index}.xhtml`, percentage: 0.2 },
        { cfi: `epubcfi(/6/4!/4/${index * 2}/1:0)`, href: `dst-${index}.xhtml`, percentage: 0.8 },
        `2026-01-02T00:${String(index).padStart(2, '0')}:00.000Z`,
      );
    }
    expect(capped).toHaveLength(12);
    expect(capped[0]?.href).toBe('dst-10.xhtml');
    expect(capped[1]?.href).toBe('dep-10.xhtml');
  });

  it('uses optional localized currentPageLabel when href has no chapter filename', () => {
    const emptyHref = { cfi: 'epubcfi(/6/2!/4/8)', href: '', percentage: 0.25 };
    const defaultAdded = toggleBookmark([], emptyHref, '2026-01-01T00:00:00.000Z');
    expect(defaultAdded[0]?.label).toBe('25% · current page');

    const localizedAdded = toggleBookmark(
      [],
      emptyHref,
      '2026-01-01T00:00:00.000Z',
      'aktuelle Seite',
    );
    expect(localizedAdded[0]?.label).toBe('25% · aktuelle Seite');
    expect(hasCustomBookmarkLabel(localizedAdded[0]!, 'aktuelle Seite')).toBe(false);
    expect(
      hasCustomBookmarkLabel(
        renameBookmark(localizedAdded, localizedAdded[0]!.id, 'Lieblingsstelle')[0]!,
        'aktuelle Seite',
      ),
    ).toBe(true);

    const recorded = recordLocation(
      [],
      { cfi: 'epubcfi(/6/2!/4/10)', href: '#top', percentage: 0.5 },
      '2026-01-01T00:00:00.000Z',
      'page actuelle',
    );
    expect(recorded[0]?.label).toBe('50% · page actuelle');

    const jumped = recordJump(
      [],
      emptyHref,
      { cfi: 'epubcfi(/6/2!/4/10)', href: '#top', percentage: 0.5 },
      '2026-01-01T00:00:00.000Z',
      'page actuelle',
    );
    expect(jumped.map((entry) => entry.label)).toEqual([
      '50% · page actuelle',
      '25% · page actuelle',
    ]);
  });
});
