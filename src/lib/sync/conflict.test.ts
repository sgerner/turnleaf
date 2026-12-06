import { describe, expect, it } from 'vitest';
import {
  chooseOpenProgress,
  chooseFurthestProgress,
  compareKavitaLocations,
  shouldPreferFurthest,
  toKavitaPageNumber,
} from './conflict';

describe('furthest progress selection', () => {
  it('prefers the greater percentage and keeps ties local', () => {
    expect(chooseFurthestProgress(0.2, 0.8)).toBe('remote');
    expect(chooseFurthestProgress(0.8, 0.2)).toBe('local');
    expect(chooseFurthestProgress(0.4, 0.4)).toBe('local');
  });

  it('keeps automatic furthest selection authoritative for every open', () => {
    expect(shouldPreferFurthest(true, false)).toBe(true);
    expect(shouldPreferFurthest(true)).toBe(true);
  });

  it('supports a one-time manual request when automatic selection is disabled', () => {
    expect(shouldPreferFurthest(false, true)).toBe(true);
    expect(shouldPreferFurthest(false)).toBe(false);
  });

  it('orders precise Kavita EPUB paths within the same fragment', () => {
    expect(
      compareKavitaLocations(
        '//body/DocFragment[9]/body/section[1]/p[165]/span[1]',
        '//body/DocFragment[9]/body/section[1]/p[165]/span[14]',
      ),
    ).toBe('remote');
  });

  it('orders Kavita EPUB paths by fragment before content position', () => {
    expect(
      compareKavitaLocations(
        '//body/DocFragment[10]/body/section[1]/p[1]',
        '//body/DocFragment[9]/body/section[1]/p[999]',
      ),
    ).toBe('local');
  });
});

describe('reader open progress selection', () => {
  const local = {
    percentage: 0.25,
    pendingSync: false,
    xpath: '//body/DocFragment[1]/body/p[1]',
  };
  const remote = {
    pageNum: 80,
    bookScrollId: '//body/DocFragment[2]/body/p[4]',
  };

  it('preserves the synced local passage when automatic selection is off', () => {
    expect(chooseOpenProgress(local, remote, 100, false)).toBe('local');
  });

  it('keeps the exact local CFI when Kavita points to the same saved XPath', () => {
    expect(
      chooseOpenProgress(
        { ...local, cfi: 'epubcfi(/6/4!/4/2/1:12)', xpath: remote.bookScrollId },
        remote,
        100,
        false,
      ),
    ).toBe('local');
  });

  it('uses Kavita page progress when no XPath was saved', () => {
    expect(chooseOpenProgress(null, { pageNum: 40 }, 100, false)).toBe('remote');
    expect(chooseOpenProgress(local, { pageNum: 40 }, 100, false)).toBe('local');
  });

  it('uses furthest progress when requested', () => {
    expect(chooseOpenProgress({ ...local, percentage: 0.9, xpath: null }, remote, 100, true)).toBe(
      'local',
    );
    expect(chooseOpenProgress(local, remote, 100, true)).toBe('remote');
  });

  it('uses precise Kavita paths instead of incomparable percentages', () => {
    expect(
      chooseOpenProgress(
        {
          ...local,
          percentage: 0.95,
          xpath: '//body/DocFragment[2]/body/section[1]/p[1]',
        },
        {
          pageNum: 2,
          bookScrollId: '//body/DocFragment[2]/body/section[1]/p[20]',
        },
        100,
        true,
      ),
    ).toBe('remote');
  });

  it('keeps the local position when mixed tags prevent ordering sibling elements', () => {
    expect(
      chooseOpenProgress(
        { ...local, xpath: '//body/DocFragment[2]/body/h2[1]' },
        remote,
        100,
        true,
      ),
    ).toBe('local');
  });

  it('prefers remote completion even when it has an older locator', () => {
    expect(chooseOpenProgress(local, { ...remote, pageNum: 100 }, 100, true)).toBe('remote');
  });

  it('does not silently discard pending local progress when baseline columns are null', () => {
    expect(chooseOpenProgress({ ...local, pendingSync: true }, remote, 100, false)).toBe(
      'conflict',
    );
    expect(
      chooseOpenProgress(
        { ...local, pendingSync: true, serverPageNum: null, serverXpath: null },
        { pageNum: 0, bookScrollId: '//body/DocFragment[1]/body/p[2]' },
        20,
        true,
      ),
    ).toBe('conflict');
  });

  it('returns local when pendingSync is true and Kavita still matches the saved server baseline', () => {
    const localAdvancedFromBaseline = {
      cfi: 'epubcfi(/6/8!/4/10)',
      percentage: 0.45,
      pendingSync: true,
      xpath: '//body/DocFragment[4]/body/p[5]',
      serverPageNum: 20,
      serverXpath: '//body/DocFragment[2]/body/p[4]',
    };
    const unchangedRemote = {
      pageNum: 20,
      bookScrollId: '//body/DocFragment[2]/body/p[4]/',
    };
    expect(chooseOpenProgress(localAdvancedFromBaseline, unchangedRemote, 100, false)).toBe(
      'local',
    );
    expect(chooseOpenProgress(localAdvancedFromBaseline, unchangedRemote, 100, true)).toBe('local');

    // Also supports pageNum = 0 with a non-root bookScrollId baseline
    expect(
      chooseOpenProgress(
        {
          ...localAdvancedFromBaseline,
          serverPageNum: 0,
          serverXpath: '//body/DocFragment[1]/body/p[2]',
        },
        { pageNum: 0, bookScrollId: '//body/DocFragment[1]/body/p[2]' },
        20,
        true,
      ),
    ).toBe('local');
  });

  it('returns conflict when pendingSync is true and Kavita diverged from the saved baseline', () => {
    const localAdvancedFromBaseline = {
      cfi: 'epubcfi(/6/8!/4/10)',
      percentage: 0.45,
      pendingSync: true,
      xpath: '//body/DocFragment[4]/body/p[5]',
      serverPageNum: 20,
      serverXpath: '//body/DocFragment[2]/body/p[4]',
    };
    expect(
      chooseOpenProgress(
        localAdvancedFromBaseline,
        { pageNum: 20, bookScrollId: '//body/DocFragment[2]/body/p[9]' },
        100,
        false,
      ),
    ).toBe('conflict');
    expect(
      chooseOpenProgress(
        localAdvancedFromBaseline,
        { pageNum: 35, bookScrollId: '//body/DocFragment[2]/body/p[4]' },
        100,
        true,
      ),
    ).toBe('conflict');
  });

  it('detects forward and backward page moves when Kavita keeps the same XPath', () => {
    const chapterXPath = '//body/DocFragment[2]/body/section[1]';
    const pendingLocal = {
      ...local,
      percentage: 0.35,
      pendingSync: true,
      xpath: chapterXPath,
      serverPageNum: 25,
      serverXpath: chapterXPath,
    };
    expect(
      chooseOpenProgress(pendingLocal, { pageNum: 42, bookScrollId: chapterXPath }, 100, false),
    ).toBe('conflict');
    expect(
      chooseOpenProgress(pendingLocal, { pageNum: 12, bookScrollId: chapterXPath }, 100, true),
    ).toBe('conflict');

    const syncedLocal = {
      ...local,
      percentage: 0.4,
      xpath: chapterXPath,
      serverPageNum: 40,
      serverXpath: chapterXPath,
    };
    expect(
      chooseOpenProgress(syncedLocal, { pageNum: 40, bookScrollId: chapterXPath }, 100, false),
    ).toBe('local');
    expect(
      chooseOpenProgress(syncedLocal, { pageNum: 55, bookScrollId: chapterXPath }, 100, false),
    ).toBe('remote');
    expect(
      chooseOpenProgress(syncedLocal, { pageNum: 15, bookScrollId: chapterXPath }, 100, true),
    ).toBe('remote');
  });

  it('compares equal-XPath legacy progress by page when its baseline is unknown', () => {
    const chapterXPath = '//body/DocFragment[2]/body/section[1]';
    const legacyLocal = {
      ...local,
      percentage: 0.2,
      xpath: chapterXPath,
      serverPageNum: null,
      serverXpath: null,
    };
    expect(
      chooseOpenProgress(legacyLocal, { pageNum: 20, bookScrollId: chapterXPath }, 100, true),
    ).toBe('local');
    expect(
      chooseOpenProgress(legacyLocal, { pageNum: 40, bookScrollId: chapterXPath }, 100, true),
    ).toBe('remote');
  });

  it('compares normalized progress ratios instead of incompatible XPaths when downloadedPages differs from bookPages', () => {
    const outdatedLocalAt80 = {
      cfi: 'epubcfi(/6/16!/4/2/1:0)',
      percentage: 0.8,
      pendingSync: false,
      xpath: '//body/DocFragment[8]/body/p[1]',
    };
    // Remote DocFragment[10] (40% of 25) and DocFragment[12] (48% of 25) have larger raw fragment
    // numbers than DocFragment[8], but are earlier in the book than local 80% on a 10-chapter copy.
    expect(
      chooseOpenProgress(
        outdatedLocalAt80,
        { pageNum: 10, bookScrollId: '//body/DocFragment[10]/body/p[1]' },
        25,
        true,
        10,
      ),
    ).toBe('local');
    expect(
      chooseOpenProgress(
        outdatedLocalAt80,
        { pageNum: 12, bookScrollId: '//body/DocFragment[12]/body/p[1]' },
        25,
        true,
        10,
      ),
    ).toBe('local');

    // Genuinely further remote position (22 / 25 = 88% > 80%) wins when preferFurthest is enabled.
    expect(
      chooseOpenProgress(
        outdatedLocalAt80,
        { pageNum: 22, bookScrollId: '//body/DocFragment[22]/body/p[1]' },
        25,
        true,
        10,
      ),
    ).toBe('remote');

    // Pending local progress with an identical raw XPath string still conflicts when spines differ.
    expect(
      chooseOpenProgress(
        { ...outdatedLocalAt80, pendingSync: true },
        { pageNum: 8, bookScrollId: '//body/DocFragment[8]/body/p[1]' },
        25,
        false,
        10,
      ),
    ).toBe('conflict');

    // Compatible spine counts preserve exact XPath ordering.
    expect(
      chooseOpenProgress(
        outdatedLocalAt80,
        { pageNum: 10, bookScrollId: '//body/DocFragment[10]/body/p[1]' },
        10,
        true,
        10,
      ),
    ).toBe('remote');
  });

  it('preserves local progress across auto-sync modes when a rescanned server chapter has no remote location', () => {
    const syncedAt80 = {
      cfi: 'epubcfi(/6/16!/4/2/1:0)',
      percentage: 0.8,
      pendingSync: false,
      xpath: '//body/DocFragment[8]/body/p[2]',
      serverPageNum: 80,
      serverXpath: '//body/DocFragment[8]/body/p[2]',
    };
    expect(chooseOpenProgress(syncedAt80, { pageNum: 0, bookScrollId: null }, 100, false)).toBe(
      'local',
    );
    expect(chooseOpenProgress(syncedAt80, { pageNum: 0, bookScrollId: '   ' }, 100, true)).toBe(
      'local',
    );
    expect(
      chooseOpenProgress(
        { ...syncedAt80, pendingSync: true },
        { pageNum: 0, bookScrollId: null },
        100,
        false,
      ),
    ).toBe('local');

    // Non-empty bookScrollId at pageNum = 0 remains a real remote reading position.
    expect(
      chooseOpenProgress(
        syncedAt80,
        { pageNum: 0, bookScrollId: '//body/DocFragment[1]/body/p[2]' },
        100,
        false,
      ),
    ).toBe('remote');
    expect(
      chooseOpenProgress(
        { ...syncedAt80, pendingSync: true },
        { pageNum: 0, bookScrollId: '//body/DocFragment[1]/body/p[2]' },
        100,
        false,
      ),
    ).toBe('conflict');
  });

  it('matches legacy first-half-chapter uploads by deriving spineIndex from XPath or EPUB CFI', () => {
    const legacyDocFragment3 = {
      cfi: 'epubcfi(/6/6!/4/2/1:0)',
      percentage: 0.21,
      pendingSync: false,
      xpath: '//body/DocFragment[3]/body/p[1]',
      serverPageNum: null,
      serverXpath: null,
    };
    expect(
      chooseOpenProgress(
        legacyDocFragment3,
        { pageNum: 3, bookScrollId: '//body/DocFragment[3]/body/p[1]' },
        10,
        true,
      ),
    ).toBe('local');

    const legacyCfiOnly = {
      cfi: 'epubcfi(/6/6!/4/2/1:0)',
      percentage: 0.21,
      pendingSync: false,
      xpath: null,
      serverPageNum: null,
      serverXpath: null,
    };
    expect(chooseOpenProgress(legacyCfiOnly, { pageNum: 3, bookScrollId: null }, 10, true)).toBe(
      'local',
    );
  });
});

describe('Kavita page updates', () => {
  it('does not mark ordinary reader navigation as completed', () => {
    expect(toKavitaPageNumber(0.999, 16)).toBe(15);
    expect(toKavitaPageNumber(1, 16)).toBe(15);
  });

  it('keeps normal reading progress near the reported page', () => {
    expect(toKavitaPageNumber(0, 16)).toBe(0);
    expect(toKavitaPageNumber(0.56, 16)).toBe(9);
  });

  it('uses the EPUB spine for Kavita page progress when available', () => {
    expect(toKavitaPageNumber(0.94, 16, 8)).toBe(8);
    expect(toKavitaPageNumber(0.1, 16, 15)).toBe(15);
    for (let spineIndex = 0; spineIndex <= 8; spineIndex += 1) {
      expect(toKavitaPageNumber((spineIndex + 0.5) / 10, 10, spineIndex)).toBe(spineIndex);
    }
  });

  it('returns 1 for in-progress positions on single-spine EPUBs and 0 at the start', () => {
    expect(toKavitaPageNumber(0, 1, 0)).toBe(0);
    expect(toKavitaPageNumber(0, 1)).toBe(0);
    expect(toKavitaPageNumber(0.52, 1, 0)).toBe(1);
    expect(toKavitaPageNumber(0.01, 1, 0)).toBe(1);
    expect(toKavitaPageNumber(0.999, 1)).toBe(1);
  });

  it('scales spine progress against downloadedPages when a 10-page EPUB is upgraded to 25 pages', () => {
    expect(toKavitaPageNumber(0.98, 25, 9, 10)).toBe(24);
    expect(toKavitaPageNumber(0.5, 25, 4, 10)).toBe(13);
    expect(toKavitaPageNumber(0.5, 10, 4, 10)).toBe(4);
  });

  it('keeps single-spine pageNum === 1 with bookScrollId in-progress and treats null bookScrollId as completion', () => {
    const singleSpineLocal = {
      cfi: 'epubcfi(/6/2!/4/10)',
      percentage: 0.52,
      pendingSync: false,
      xpath: '//body/DocFragment[1]/body/p[5]',
      serverPageNum: 1,
      serverXpath: '//body/p[5]',
    };
    expect(
      chooseOpenProgress(singleSpineLocal, { pageNum: 1, bookScrollId: '//body/p[5]' }, 1, false),
    ).toBe('local');
    expect(
      chooseOpenProgress(singleSpineLocal, { pageNum: 1, bookScrollId: '//body/p[5]' }, 1, true),
    ).toBe('local');

    const unbootstrappedSingleSpine = {
      cfi: 'epubcfi(/6/2!/4/10)',
      percentage: 0.52,
      pendingSync: false,
      xpath: '//body/DocFragment[1]/body/p[5]',
    };
    expect(
      chooseOpenProgress(
        unbootstrappedSingleSpine,
        { pageNum: 1, bookScrollId: '//body/p[2]' },
        1,
        true,
      ),
    ).toBe('local');
    expect(
      chooseOpenProgress(
        unbootstrappedSingleSpine,
        { pageNum: 1, bookScrollId: '//body/p[20]' },
        1,
        true,
      ),
    ).toBe('remote');
    expect(
      chooseOpenProgress(unbootstrappedSingleSpine, { pageNum: 1, bookScrollId: null }, 1, true),
    ).toBe('remote');
  });

  it('matches confirmed serverPageNum === 0 baselines against empty Kavita Chapter 1 responses and scopes Kavita Web paths', () => {
    const syncedChapterOne = {
      cfi: 'epubcfi(/6/2!/4/8)',
      percentage: 0.08,
      pendingSync: false,
      xpath: '//body/DocFragment[1]/body/p[4]',
      serverPageNum: 0,
      serverXpath: '//body/p[4]',
    };
    expect(
      chooseOpenProgress(syncedChapterOne, { pageNum: 0, bookScrollId: null }, 10, false),
    ).toBe('local');
    expect(chooseOpenProgress(syncedChapterOne, { pageNum: 0, bookScrollId: null }, 10, true)).toBe(
      'local',
    );
    expect(
      chooseOpenProgress(syncedChapterOne, { pageNum: 0, bookScrollId: '//body/p[12]' }, 10, false),
    ).toBe('remote');

    // Unscoped Kavita Web chapter 6 (pageNum: 5) beats local chapter 2 when preferFurthest is true
    expect(
      chooseOpenProgress(
        {
          cfi: 'epubcfi(/6/4!/4/8)',
          percentage: 0.18,
          pendingSync: false,
          xpath: '//body/DocFragment[2]/body/p[4]',
        },
        { pageNum: 5, bookScrollId: '//body/p[2]' },
        10,
        true,
      ),
    ).toBe('remote');
  });

  it('keeps intermediate pages in the final chapter at totalPages - 1 and returns totalPages only when completed = true on compatible spines', () => {
    expect(toKavitaPageNumber(0.95, 16, 15, 16, false)).toBe(15);
    expect(toKavitaPageNumber(1, 16, 15, 16, false)).toBe(15);
    expect(toKavitaPageNumber(1, 16, 15, 16, true)).toBe(16);
    expect(toKavitaPageNumber(1, 16, undefined, undefined, true)).toBe(16);
    expect(toKavitaPageNumber(1, 1, 0, 1, true)).toBe(1);
    // Outdated local copy does not mark newly added server chapters read
    expect(toKavitaPageNumber(1, 25, 9, 10, true)).toBe(24);
  });

  it('treats percentage >= 1 and pageNum >= totalPages with non-null xpath as completed without false conflicts', () => {
    expect(
      chooseOpenProgress(
        {
          cfi: 'epubcfi(/6/32!/4/2/10:0)',
          percentage: 1,
          pendingSync: true,
          xpath: '//body/DocFragment[16]/body/p[10]',
          serverPageNum: 8,
          serverXpath: '//body/DocFragment[8]/body/p[1]',
        },
        {
          pageNum: 16,
          bookScrollId: '//body/DocFragment[16]/body/p[10]',
        },
        16,
        false,
        16,
      ),
    ).toBe('local');
    expect(
      chooseOpenProgress(
        {
          cfi: 'epubcfi(/6/32!/4/2/10:0)',
          percentage: 1,
          pendingSync: false,
          xpath: '//body/DocFragment[16]/body/p[10]',
          serverPageNum: null,
          serverXpath: null,
        },
        {
          pageNum: 16,
          bookScrollId: '//body/DocFragment[16]/body/p[10]',
        },
        16,
        true,
        16,
      ),
    ).toBe('local');
    // Incompatible spines still surface a conflict when pendingSync has non-null XPath
    expect(
      chooseOpenProgress(
        {
          cfi: 'epubcfi(/6/20!/4/2/10:0)',
          percentage: 1,
          pendingSync: true,
          xpath: '//body/DocFragment[10]/body/p[10]',
        },
        {
          pageNum: 25,
          bookScrollId: '//body/DocFragment[25]/body/p[1]',
        },
        25,
        false,
        10,
      ),
    ).toBe('conflict');
  });
});
