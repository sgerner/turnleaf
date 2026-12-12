import EpubCFI from 'epubjs/src/epubcfi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BOOKMARK_EXCERPT_CODE_POINTS,
  MAX_BOOKMARKS,
  MAX_RETURN_STACK,
  findBookmark,
  hasCustomBookmarkLabel,
  locationLabel,
  mergeReaderPreferenceValue,
  normalizeBookmarkExcerpt,
  parseBookmarks,
  parseLocationHistory,
  parseReturnStack,
  popReturnLocation,
  pushReturnLocation,
  reconcileRestoredReturnStack,
  recordLocation,
  removeBookmark,
  renameBookmark,
  returnStackPreferenceKey,
  serializeLocations,
  toggleBookmark,
} from './bookmarks';
import {
  findBookmarksInRange,
  isBookmarkInRange,
  isValidEpubCfi,
  togglePageBookmark,
} from './bookmark-range';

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

  it('keeps a clamped book percentage on return locations for the Back to label', () => {
    const stack = pushReturnLocation([], { cfi: 'cfi-1', href: 'ch1.xhtml', percentage: 0.42 });
    expect(stack).toEqual([{ cfi: 'cfi-1', href: 'ch1.xhtml', percentage: 0.42 }]);
    expect(
      parseReturnStack(
        JSON.stringify([
          { cfi: 'cfi-2', href: 'ch2.xhtml', percentage: 1.7 },
          { cfi: 'cfi-3', href: 'ch3.xhtml', percentage: 'half' },
          { cfi: 'cfi-4', href: 'ch4.xhtml', percentage: Number.NaN },
        ]),
      ),
    ).toEqual([
      { cfi: 'cfi-2', href: 'ch2.xhtml', percentage: 1 },
      { cfi: 'cfi-3', href: 'ch3.xhtml' },
      { cfi: 'cfi-4', href: 'ch4.xhtml' },
    ]);
  });

  it('maintains a bounded 12-entry LIFO return stack and reconciles restored targets', () => {
    expect(returnStackPreferenceKey('book-1')).toBe('readerReturnStack:book-1');
    expect(parseReturnStack('invalid')).toEqual([]);
    expect(parseReturnStack(JSON.stringify([{ cfi: '', href: 'ch.xhtml' }]))).toEqual([]);

    let stack = pushReturnLocation([], { cfi: 'cfi-1', href: 'ch1.xhtml' });
    // Consecutive duplicate CFI is ignored
    stack = pushReturnLocation(stack, { cfi: 'cfi-1', href: 'ch1.xhtml' });
    expect(stack).toEqual([{ cfi: 'cfi-1', href: 'ch1.xhtml' }]);

    for (let i = 2; i <= 14; i += 1) {
      stack = pushReturnLocation(stack, { cfi: `cfi-${i}`, href: `ch${i}.xhtml` });
    }
    expect(stack).toHaveLength(MAX_RETURN_STACK);
    expect(stack[0]?.cfi).toBe('cfi-14');
    expect(stack.at(-1)?.cfi).toBe('cfi-3');

    const parsed = parseReturnStack(JSON.stringify(stack));
    expect(parsed).toEqual(stack);

    const popped = popReturnLocation(parsed);
    expect(popped.target).toEqual({ cfi: 'cfi-14', href: 'ch14.xhtml' });
    expect(popped.remaining).toHaveLength(MAX_RETURN_STACK - 1);

    // Reconciling at an unrelated excursion CFI keeps stack intact
    expect(reconcileRestoredReturnStack(popped.remaining, 'cfi-excursion')).toEqual(
      popped.remaining,
    );
    // Reconciling at the bottom origin CFI clears satisfied entries
    expect(reconcileRestoredReturnStack(popped.remaining, 'cfi-3')).toEqual([]);
    // Reconciling at an intermediate entry unwinds down through that entry
    expect(
      reconcileRestoredReturnStack(
        [
          { cfi: 'cfi-note-2', href: 'notes.xhtml' },
          { cfi: 'cfi-note-1', href: 'notes.xhtml' },
          { cfi: 'cfi-chapter', href: 'chapter.xhtml' },
        ],
        'cfi-note-1',
      ),
    ).toEqual([{ cfi: 'cfi-chapter', href: 'chapter.xhtml' }]);
  });

  it('reconciles restored return stacks by spine href and CFI prefix when font reflow shifts columns', () => {
    const stack = [
      { cfi: 'epubcfi(/6/6[endnotes]!/4/8/1:0)', href: 'text/endnotes.xhtml#fn-2' },
      { cfi: 'epubcfi(/6/4[chapter2]!/4/4/1:18)', href: 'text/chapter2.xhtml' },
    ];

    // Shifted character offset inside the same block element clears satisfied stack entries
    expect(
      reconcileRestoredReturnStack(
        stack,
        'epubcfi(/6/4[chapter2]!/4/4/1:0)',
        'OEBPS/text/chapter2.xhtml',
      ),
    ).toEqual([]);

    // 34px column reflow shifting to an adjacent paragraph in the same spine clears stale stack
    expect(
      reconcileRestoredReturnStack(stack, 'epubcfi(/6/4!/4/6/1:24)', 'text/chapter2.xhtml'),
    ).toEqual([]);

    // Reopening at the intermediate endnotes spine unwinds the inner entry while keeping chapter2
    expect(
      reconcileRestoredReturnStack(stack, 'epubcfi(/6/6!/4/10/1:12)', 'text/endnotes.xhtml'),
    ).toEqual([{ cfi: 'epubcfi(/6/4[chapter2]!/4/4/1:18)', href: 'text/chapter2.xhtml' }]);

    // Mismatched spine href or unrelated excursion spine leaves the stack intact
    expect(
      reconcileRestoredReturnStack(stack, 'epubcfi(/6/8!/4/2/1:0)', 'text/glossary.xhtml'),
    ).toEqual(stack);
    expect(
      reconcileRestoredReturnStack(stack, 'epubcfi(/6/4!/4/6/1:24)', 'text/other-chapter.xhtml'),
    ).toEqual(stack);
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
    const afterRemoval = togglePageBookmark(
      bookmarks,
      reflowedFirstPage,
      '2026-01-01T00:05:00.000Z',
    );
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
      togglePageBookmark(malformedBookmarks, {
        cfi: 'epubcfi(/6/2)',
        endCfi: 'not-a-valid-cfi',
        href: 'chapter.xhtml',
        percentage: 0.1,
      }),
    ).toEqual([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caches parsed EpubCFI objects across MAX_BOOKMARKS turns, passes objects to compare, and evicts oldest entries past 256 keys', () => {
    const parseSpy = vi.spyOn(
      EpubCFI.prototype as unknown as { parse: (cfi: string) => unknown },
      'parse',
    );
    const compareSpy = vi.spyOn(
      EpubCFI.prototype as unknown as { compare: (a: unknown, b: unknown) => number },
      'compare',
    );

    let bookmarks: ReturnType<typeof toggleBookmark> = [];
    for (let idx = 0; idx < MAX_BOOKMARKS; idx += 1) {
      const step = (idx + 1) * 2;
      bookmarks = toggleBookmark(
        bookmarks,
        {
          cfi: `epubcfi(/6/12!/4/${step}/1:${idx})`,
          href: 'chapter-cache.xhtml#sec',
          percentage: idx / MAX_BOOKMARKS,
        },
        `2026-01-01T00:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}.000Z`,
      );
    }
    expect(bookmarks).toHaveLength(MAX_BOOKMARKS);

    parseSpy.mockClear();
    compareSpy.mockClear();

    const turnOneMatches = findBookmarksInRange(bookmarks, {
      cfi: 'epubcfi(/6/12!/4/10/1:0)',
      endCfi: 'epubcfi(/6/12!/4/14/1:99)',
      href: 'chapter-cache.xhtml',
    });
    expect(turnOneMatches.map((b) => b.cfi)).toEqual([
      'epubcfi(/6/12!/4/14/1:6)',
      'epubcfi(/6/12!/4/12/1:5)',
      'epubcfi(/6/12!/4/10/1:4)',
    ]);
    // 100 distinct bookmark CFIs + 2 distinct page bound CFIs = 102 parses total (down from 600).
    expect(parseSpy).toHaveBeenCalledTimes(MAX_BOOKMARKS + 2);
    expect(compareSpy).toHaveBeenCalled();
    for (const [argA, argB] of compareSpy.mock.calls) {
      expect(typeof argA).toBe('object');
      expect(typeof argB).toBe('object');
    }

    // Second turn in the same chapter reuses all 100 cached bookmark CFIs and parses only the 2 new page bounds.
    parseSpy.mockClear();
    const turnTwoMatches = findBookmarksInRange(bookmarks, {
      cfi: 'epubcfi(/6/12!/4/20/1:0)',
      endCfi: 'epubcfi(/6/12!/4/22/1:99)',
      href: 'chapter-cache.xhtml',
    });
    expect(turnTwoMatches.map((b) => b.cfi)).toEqual([
      'epubcfi(/6/12!/4/22/1:10)',
      'epubcfi(/6/12!/4/20/1:9)',
    ]);
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // Reverse-ordered bounds (endCfi earlier than cfi) still normalize once per call.
    parseSpy.mockClear();
    const reversedMatches = findBookmarksInRange(bookmarks, {
      cfi: 'epubcfi(/6/12!/4/22/1:99)',
      endCfi: 'epubcfi(/6/12!/4/20/1:0)',
      href: 'chapter-cache.xhtml',
    });
    expect(reversedMatches.map((b) => b.cfi)).toEqual([
      'epubcfi(/6/12!/4/22/1:10)',
      'epubcfi(/6/12!/4/20/1:9)',
    ]);
    expect(parseSpy).toHaveBeenCalledTimes(0);

    // Populate > 256 unique keys to verify oldest-entry eviction past 256 keys.
    const rangeStartCfi = 'epubcfi(/6/98!/4/2/1:0)';
    const anchorCfi = 'epubcfi(/6/98!/4/998/1:0)';
    const oldestCfi = 'epubcfi(/6/98!/4/4/1:1)';
    expect(
      isBookmarkInRange(
        { id: `${oldestCfi}|evict.xhtml`, cfi: oldestCfi, href: 'evict.xhtml' },
        { cfi: rangeStartCfi, endCfi: anchorCfi, href: 'evict.xhtml' },
      ),
    ).toBe(true);

    for (let i = 1; i <= 260; i += 1) {
      const candidateCfi = `epubcfi(/6/98!/4/${(i + 2) * 2}/1:${i})`;
      expect(
        isBookmarkInRange(
          { id: `${candidateCfi}|evict.xhtml`, cfi: candidateCfi, href: 'evict.xhtml' },
          { cfi: rangeStartCfi, endCfi: anchorCfi, href: 'evict.xhtml' },
        ),
      ).toBe(true);
    }

    // Recent key (260) remains cached (0 parses), while oldestCfi past 256 keys was evicted and reparses once.
    const recentCfi = 'epubcfi(/6/98!/4/524/1:260)';
    parseSpy.mockClear();
    expect(
      isBookmarkInRange(
        { id: `${recentCfi}|evict.xhtml`, cfi: recentCfi, href: 'evict.xhtml' },
        { cfi: rangeStartCfi, endCfi: anchorCfi, href: 'evict.xhtml' },
      ),
    ).toBe(true);
    expect(parseSpy).toHaveBeenCalledTimes(0);

    parseSpy.mockClear();
    expect(
      isBookmarkInRange(
        { id: `${oldestCfi}|evict.xhtml`, cfi: oldestCfi, href: 'evict.xhtml' },
        { cfi: rangeStartCfi, endCfi: anchorCfi, href: 'evict.xhtml' },
      ),
    ).toBe(true);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('stores resolved chapter and normalized excerpt clipped to 280 Unicode code points without splitting surrogate pairs', () => {
    const exact280 = '📖'.repeat(MAX_BOOKMARK_EXCERPT_CODE_POINTS);
    expect(normalizeBookmarkExcerpt(exact280)).toBe(exact280);

    const overLimit = `${'🌟'.repeat(MAX_BOOKMARK_EXCERPT_CODE_POINTS - 2)}  extra\n\twords  🚀`;
    const clipped = normalizeBookmarkExcerpt(overLimit);
    expect(clipped).toBeDefined();
    expect(Array.from(clipped!).length).toBe(MAX_BOOKMARK_EXCERPT_CODE_POINTS);
    // Ensure no lone UTF-16 surrogates
    expect(clipped!).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );

    const added = toggleBookmark(
      [],
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'OEBPS/Text/ch02.xhtml',
        percentage: 0.42,
        chapter: '  Chapter 2: The Lanterns  ',
        excerpt: '  A quiet breeze   moved across\n the harbor.  ',
      },
      '2026-06-01T10:00:00.000Z',
    );
    expect(added[0]).toMatchObject({
      chapter: 'Chapter 2: The Lanterns',
      excerpt: 'A quiet breeze moved across the harbor.',
      label: '42% · Chapter 2: The Lanterns',
    });
    expect(
      locationLabel(0.42, 'OEBPS/Text/ch02.xhtml', 'current page', 'Chapter 2: The Lanterns'),
    ).toBe('42% · Chapter 2: The Lanterns');
    expect(hasCustomBookmarkLabel(added[0]!)).toBe(false);

    // Legacy href-based default label is still recognized as non-custom even after chapter is backfilled
    const backfilledLegacy = {
      ...added[0]!,
      label: '42% · ch02.xhtml',
    };
    expect(hasCustomBookmarkLabel(backfilledLegacy)).toBe(false);

    const customNamed = renameBookmark(added, added[0]!.id, 'Harbor quote')[0]!;
    expect(hasCustomBookmarkLabel(customNamed)).toBe(true);

    // togglePageBookmark forwards chapter and excerpt when adding
    const pageAdded = togglePageBookmark(
      [],
      {
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        endCfi: 'epubcfi(/6/6!/4/6/1:0)',
        href: 'OEBPS/Text/ch03.xhtml',
        percentage: 0.65,
        chapter: 'Chapter 3: Departure',
        excerpt: 'The fog lifted before dawn.',
      },
      '2026-06-02T10:00:00.000Z',
    );
    expect(pageAdded[0]).toMatchObject({
      chapter: 'Chapter 3: Departure',
      excerpt: 'The fog lifted before dawn.',
      label: '65% · Chapter 3: Departure',
    });

    // mergeReaderPreferenceValue preserves chapter and excerpt across reloads
    const legacyEntry = {
      id: added[0]!.id,
      cfi: added[0]!.cfi,
      href: added[0]!.href,
      percentage: added[0]!.percentage,
      label: '42% · ch02.xhtml',
      savedAt: added[0]!.savedAt,
    };
    const legacyRaw = serializeLocations([legacyEntry]);
    const enrichedRaw = serializeLocations(added);
    const merged = parseBookmarks(
      mergeReaderPreferenceValue('readerBookmarks:', legacyRaw, enrichedRaw) ?? null,
    );
    expect(merged[0]).toMatchObject({
      chapter: 'Chapter 2: The Lanterns',
      excerpt: 'A quiet breeze moved across the harbor.',
    });
  });

  it('matches bookmarks across stacked chapter seams when endCfi spans a later spine section', () => {
    const ch1Before = 'epubcfi(/6/2!/4/2/1:0)';
    const ch1Start = 'epubcfi(/6/2!/4/6/1:0)';
    const ch1Mid = 'epubcfi(/6/2!/4/8/1:12)';
    const ch2Top = 'epubcfi(/6/4!/4/2/1:0)';
    const ch2End = 'epubcfi(/6/4!/4/4/1:40)';
    const ch2After = 'epubcfi(/6/4!/4/8/1:0)';
    const ch3 = 'epubcfi(/6/6!/4/2/1:0)';

    let bookmarks = toggleBookmark([], { cfi: ch1Before, href: 'ch1.xhtml', percentage: 0.1 });
    bookmarks = toggleBookmark(bookmarks, { cfi: ch1Mid, href: 'ch1.xhtml', percentage: 0.3 });
    bookmarks = toggleBookmark(bookmarks, { cfi: ch2Top, href: 'ch2.xhtml', percentage: 0.45 });
    bookmarks = toggleBookmark(bookmarks, { cfi: ch2End, href: 'ch2.xhtml', percentage: 0.5 });
    bookmarks = toggleBookmark(bookmarks, { cfi: ch2After, href: 'ch2.xhtml', percentage: 0.6 });
    bookmarks = toggleBookmark(bookmarks, { cfi: ch3, href: 'ch3.xhtml', percentage: 0.8 });

    const seamRange = {
      cfi: ch1Start,
      endCfi: ch2End,
      href: 'ch1.xhtml',
    };

    expect(
      isBookmarkInRange(
        { id: `${ch1Before}|ch1.xhtml`, cfi: ch1Before, href: 'ch1.xhtml' },
        seamRange,
      ),
    ).toBe(false);
    expect(
      isBookmarkInRange({ id: `${ch1Mid}|ch1.xhtml`, cfi: ch1Mid, href: 'ch1.xhtml' }, seamRange),
    ).toBe(true);
    expect(
      isBookmarkInRange({ id: `${ch2Top}|ch2.xhtml`, cfi: ch2Top, href: 'ch2.xhtml' }, seamRange),
    ).toBe(true);
    expect(
      isBookmarkInRange({ id: `${ch2End}|ch2.xhtml`, cfi: ch2End, href: 'ch2.xhtml' }, seamRange),
    ).toBe(true);
    expect(
      isBookmarkInRange(
        { id: `${ch2After}|ch2.xhtml`, cfi: ch2After, href: 'ch2.xhtml' },
        seamRange,
      ),
    ).toBe(false);
    expect(
      isBookmarkInRange({ id: `${ch3}|ch3.xhtml`, cfi: ch3, href: 'ch3.xhtml' }, seamRange),
    ).toBe(false);

    const matched = findBookmarksInRange(bookmarks, seamRange);
    expect(matched.map((item) => item.cfi)).toEqual([ch2End, ch2Top, ch1Mid]);
  });
});
