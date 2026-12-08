import { describe, expect, it } from 'vitest';
import {
  MAX_ANNOTATIONS,
  MAX_ANNOTATION_EXCERPT_CODE_POINTS,
  addAnnotation,
  annotationChapters,
  annotationsMarkdown,
  bookmarkChapters,
  bookmarksMarkdown,
  clipAnnotationExcerpt,
  countUnicodeCodePoints,
  exceedsAnnotationExcerptLimit,
  filterAnnotations,
  filterBookmarks,
  formatAnnotationDate,
  formatAnnotationPercentage,
  markdownExportFileStem,
  parseAnnotations,
  removeAnnotation,
  serializeAnnotations,
  sortAnnotations,
  sortBookmarksForExport,
  updateAnnotation,
  type StoredAnnotation,
} from './annotations';
import type { StoredReaderLocation } from './bookmarks';

describe('reader annotations', () => {
  it('ignores malformed stored values', () => {
    expect(parseAnnotations(null)).toEqual([]);
    expect(parseAnnotations('')).toEqual([]);
    expect(parseAnnotations('{malformed')).toEqual([]);
    expect(parseAnnotations('{"bad":true}')).toEqual([]);
    expect(parseAnnotations('[{"id":"ok"}]')).toEqual([]);
  });

  it('round-trips annotations through serializeAnnotations and parseAnnotations', () => {
    const saved = addAnnotation([], 'epubcfi(/6/2)', 'Selected quote', 'Saved note', '2026');
    const raw = serializeAnnotations(saved);

    expect(parseAnnotations(raw)).toEqual(saved);
  });

  it('loads all valid stored annotations without truncating at MAX_ANNOTATIONS', () => {
    const stored = Array.from({ length: MAX_ANNOTATIONS + 5 }, (_, index) => ({
      id: `2026:epubcfi(/6/${index + 1})`,
      cfi: `epubcfi(/6/${index + 1})`,
      excerpt: `Excerpt ${index + 1}`,
      note: `Note ${index + 1}`,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));

    const parsed = parseAnnotations(JSON.stringify(stored));
    expect(parsed).toHaveLength(MAX_ANNOTATIONS + 5);
    expect(parsed[0]?.note).toBe('Note 1');
    expect(parsed.at(-1)?.note).toBe(`Note ${MAX_ANNOTATIONS + 5}`);
  });

  it('adds, updates, and removes a local annotation by CFI', () => {
    const added = addAnnotation(
      [],
      'epubcfi(/6/2)',
      'A highlighted sentence',
      'First note',
      '2026',
    );
    expect(added).toHaveLength(1);
    const updated = updateAnnotation(added, added[0]!.id, 'Updated note');
    expect(updated[0]?.note).toBe('Updated note');
    const cleared = updateAnnotation(updated, added[0]!.id, '   ');
    expect(cleared[0]?.note).toBe('');
    expect(removeAnnotation(cleared, added[0]!.id)).toEqual([]);
  });

  it('preserves existing notes on empty duplicate CFI highlights and caps non-empty updates', () => {
    const initial = addAnnotation(
      [],
      'epubcfi(/6/2)',
      'A highlighted sentence',
      'Saved note',
      '2026',
    );
    const rehighlightedEmpty = addAnnotation(
      initial,
      'epubcfi(/6/2)',
      'A highlighted sentence',
      '',
    );
    expect(rehighlightedEmpty).toHaveLength(1);
    expect(rehighlightedEmpty[0]?.note).toBe('Saved note');

    const rehighlightedWhitespace = addAnnotation(
      rehighlightedEmpty,
      'epubcfi(/6/2)',
      'A highlighted sentence',
      '   ',
    );
    expect(rehighlightedWhitespace[0]?.note).toBe('Saved note');

    const longNote = `  ${'x'.repeat(2100)}  `;
    const rehighlightedWithNote = addAnnotation(
      rehighlightedWhitespace,
      'epubcfi(/6/2)',
      'A highlighted sentence',
      longNote,
    );
    expect(rehighlightedWithNote).toHaveLength(1);
    expect(rehighlightedWithNote[0]?.note).toHaveLength(2000);
    expect(rehighlightedWithNote[0]?.note).toBe('x'.repeat(2000));
  });

  it('blocks new CFIs at MAX_ANNOTATIONS without evicting saved entries while allowing updates', () => {
    let list = Array.from({ length: MAX_ANNOTATIONS }, (_, index) => ({
      id: `2026:epubcfi(/6/${index + 1})`,
      cfi: `epubcfi(/6/${index + 1})`,
      excerpt: `Quote ${index + 1}`,
      note: `Note ${index + 1}`,
      createdAt: '2026',
    }));

    const blocked = addAnnotation(
      list,
      'epubcfi(/6/999)',
      'Overflow quote',
      'Overflow note',
      '2026',
    );
    expect(blocked).toBe(list);
    expect(blocked).toHaveLength(MAX_ANNOTATIONS);
    expect(blocked[0]?.cfi).toBe('epubcfi(/6/1)');
    expect(blocked[0]?.note).toBe('Note 1');

    const existingUpdated = addAnnotation(
      list,
      'epubcfi(/6/1)',
      'Quote 1',
      'Refined note 1',
      '2026',
    );
    expect(existingUpdated).toHaveLength(MAX_ANNOTATIONS);
    expect(existingUpdated[0]?.note).toBe('Refined note 1');

    list = removeAnnotation(existingUpdated, existingUpdated[0]!.id);
    const afterDelete = addAnnotation(
      list,
      'epubcfi(/6/999)',
      'New quote after delete',
      'New note',
      '2026',
    );
    expect(afterDelete).toHaveLength(MAX_ANNOTATIONS);
    expect(afterDelete.at(-1)?.cfi).toBe('epubcfi(/6/999)');
  });

  it('exports notes without exposing HTML markup', () => {
    const annotations = addAnnotation([], 'epubcfi(/6/2)', 'A quote', 'A note', '2026');
    expect(annotationsMarkdown('Book', annotations)).toContain('# Notes for Book');
    expect(annotationsMarkdown('Book', annotations)).toContain('> A quote');
    expect(annotationsMarkdown('Book', annotations, 'Notizen zu Book')).toContain(
      '# Notizen zu Book',
    );
    expect(annotationsMarkdown('Book', annotations, 'Notizen zu Book')).not.toContain(
      '# Notes for Book',
    );
  });

  it('preserves backward compatibility in parseAnnotations and stores location metadata in addAnnotation', () => {
    const raw = JSON.stringify([
      {
        id: 'legacy-1',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'Legacy quote',
        note: '',
        createdAt: '2026-03-01T10:00:00.000Z',
      },
      {
        id: 'meta-1',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        excerpt: 'Chapter quote',
        note: 'Margin note',
        createdAt: '2026-03-02T10:00:00.000Z',
        href: ' Text/ch2.xhtml ',
        chapter: '  Chapter   2  ',
        percentage: 1.4,
      },
      {
        id: 'meta-invalid-optionals',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        excerpt: 'Bad optionals still parse',
        note: '',
        createdAt: '2026-03-03T10:00:00.000Z',
        href: 42,
        chapter: '   ',
        percentage: Number.NaN,
      },
    ]);

    const parsed = parseAnnotations(raw);
    expect(parsed).toEqual([
      {
        id: 'legacy-1',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'Legacy quote',
        note: '',
        createdAt: '2026-03-01T10:00:00.000Z',
      },
      {
        id: 'meta-1',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        excerpt: 'Chapter quote',
        note: 'Margin note',
        createdAt: '2026-03-02T10:00:00.000Z',
        href: 'Text/ch2.xhtml',
        chapter: 'Chapter 2',
        percentage: 1,
      },
      {
        id: 'meta-invalid-optionals',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        excerpt: 'Bad optionals still parse',
        note: '',
        createdAt: '2026-03-03T10:00:00.000Z',
      },
    ]);

    const withMetaOverload = addAnnotation(
      [],
      'epubcfi(/6/4!/4/2,/1:0,/1:12)',
      'Saved passage',
      'Initial note',
      {
        href: 'ch2.xhtml',
        chapter: 'Chapter 2',
        percentage: 0.376,
        createdAt: '2026-03-10T08:30:00.000Z',
      },
    );
    expect(withMetaOverload).toEqual([
      {
        id: '2026-03-10T08:30:00.000Z:epubcfi(/6/4!/4/2,/1:0,/1:12)',
        cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:12)',
        excerpt: 'Saved passage',
        note: 'Initial note',
        createdAt: '2026-03-10T08:30:00.000Z',
        href: 'ch2.xhtml',
        chapter: 'Chapter 2',
        percentage: 0.376,
      },
    ]);
    expect(formatAnnotationPercentage(withMetaOverload[0]?.percentage)).toBe('38%');
    expect(formatAnnotationPercentage(undefined)).toBe('');
  });

  it('sorts single and range CFIs in ascending reading order, toggles newest-first, and falls back safely on malformed CFIs', () => {
    const unsorted: StoredAnnotation[] = [
      {
        id: 'ch3-late',
        cfi: 'epubcfi(/6/6!/4/8/1:14)',
        excerpt: 'Chapter 3 late',
        note: '',
        createdAt: '2026-04-01T08:00:00.000Z',
      },
      {
        id: 'malformed-later',
        cfi: 'epubcfi(/6/2!/abc/def)',
        excerpt: 'Corrupted step CFI',
        note: '',
        createdAt: '2026-04-04T08:00:00.000Z',
      },
      {
        id: 'ch1-range-late',
        cfi: 'epubcfi(/6/2!/4/2,/1:20,/1:35)',
        excerpt: 'Chapter 1 second offset',
        note: '',
        createdAt: '2026-04-05T08:00:00.000Z',
      },
      {
        id: 'malformed-earlier',
        cfi: 'not-a-valid-cfi',
        excerpt: 'Non-CFI fallback',
        note: '',
        createdAt: '2026-04-02T08:00:00.000Z',
      },
      {
        id: 'ch1-range-early',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:15)',
        excerpt: 'Chapter 1 opening range',
        note: '',
        createdAt: '2026-04-06T08:00:00.000Z',
      },
      {
        id: 'ch2-mid',
        cfi: 'epubcfi(/6/4[sec-2]!/4/2/1:0)',
        excerpt: 'Chapter 2 start',
        note: '',
        createdAt: '2026-04-03T08:00:00.000Z',
      },
    ];

    expect(sortAnnotations(unsorted, 'reading').map((item) => item.id)).toEqual([
      'ch1-range-early',
      'ch1-range-late',
      'ch2-mid',
      'ch3-late',
      'malformed-earlier',
      'malformed-later',
    ]);

    expect(sortAnnotations(unsorted, 'newest').map((item) => item.id)).toEqual([
      'ch1-range-early',
      'ch1-range-late',
      'malformed-later',
      'ch2-mid',
      'malformed-earlier',
      'ch3-late',
    ]);
  });

  it('filters 200 annotations across query, chapter, and note presence and lists chapters in reading order', () => {
    const items: StoredAnnotation[] = Array.from({ length: MAX_ANNOTATIONS }, (_, index) => {
      const spineStep = ((MAX_ANNOTATIONS - index) % 4) * 2 + 2;
      const chapter = `Chapter ${spineStep / 2}`;
      return {
        id: `id-${index}`,
        cfi: `epubcfi(/6/${spineStep}!/4/${(index + 1) * 2}/1:0)`,
        excerpt: index === 199 ? 'Unique aurora borealis passage' : `Excerpt ${index}`,
        note: index % 3 === 0 ? `Thoughtful note ${index}` : '',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        chapter,
        href: `ch${spineStep / 2}.xhtml`,
        percentage: index / MAX_ANNOTATIONS,
      };
    });

    expect(annotationChapters(items)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4']);

    expect(filterAnnotations(items, { query: 'AURORA BOREALIS' }).map((item) => item.id)).toEqual([
      'id-199',
    ]);

    const ch2WithNotes = filterAnnotations(items, {
      chapter: 'Chapter 2',
      noteFilter: 'with-notes',
    });
    expect(ch2WithNotes.length).toBeGreaterThan(0);
    expect(
      ch2WithNotes.every((item) => item.chapter === 'Chapter 2' && item.note.trim().length > 0),
    ).toBe(true);

    const ch3WithoutNotes = filterAnnotations(items, {
      chapter: 'Chapter 3',
      noteFilter: 'without-notes',
    });
    expect(ch3WithoutNotes.length).toBeGreaterThan(0);
    expect(
      ch3WithoutNotes.every(
        (item) => item.chapter === 'Chapter 3' && item.note.trim().length === 0,
      ),
    ).toBe(true);
  });

  it('groups Markdown exports by chapter in ascending reading order with readable progress and local date labels', () => {
    const items: StoredAnnotation[] = [
      {
        id: 'late',
        cfi: 'epubcfi(/6/6!/4/4/1:0)',
        excerpt: 'Closing line\nacross two lines',
        note: 'Final reflection',
        createdAt: '2026-05-14T16:30:00.000Z',
        chapter: 'Chapter 2: Dusk',
        percentage: 0.824,
      },
      {
        id: 'early-b',
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        excerpt: 'Second passage in chapter one',
        note: '',
        createdAt: '2026-05-12T09:15:00.000Z',
        chapter: 'Chapter 1: Dawn',
        percentage: 0.18,
      },
      {
        id: 'early-a',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'First passage in chapter one',
        note: 'Opening observation',
        createdAt: '2026-05-15T11:00:00.000Z',
        chapter: 'Chapter 1: Dawn',
        percentage: 0.05,
      },
    ];

    const expectedDateEarlyA = formatAnnotationDate('2026-05-15T11:00:00.000Z', 'en-US');
    const markdown = annotationsMarkdown('The Lighthouse', items, {
      locale: 'en-US',
      defaultChapter: 'Highlights',
    });

    expect(markdown).toContain('# Notes for The Lighthouse');
    expect(markdown).not.toMatch(/^## \d{4}-\d{2}-\d{2}/m);

    const ch1Headings = markdown.match(/^## Chapter 1: Dawn$/gm) ?? [];
    expect(ch1Headings).toHaveLength(1);
    expect(markdown.indexOf('## Chapter 1: Dawn')).toBeLessThan(
      markdown.indexOf('## Chapter 2: Dusk'),
    );
    expect(markdown.indexOf('> First passage in chapter one')).toBeLessThan(
      markdown.indexOf('> Second passage in chapter one'),
    );
    expect(markdown).toContain(`*5% · ${expectedDateEarlyA}*`);
    expect(markdown).toContain('*82% · ');
    expect(markdown).toContain('> Closing line across two lines');
    expect(markdown).toContain('Final reflection');
  });

  it('stores 830-character and 4,000-code-point passages untruncated, clips >4,000 code points with …, and never splits surrogate pairs', () => {
    const multiSentence830 = `${Array.from(
      { length: 10 },
      (_, idx) =>
        `Sentence ${idx + 1} explores the astronomy of the three-body problem across quiet winter nights.`,
    )
      .join(' ')
      .slice(0, 829)}.`;
    expect(multiSentence830).toHaveLength(830);

    const saved830 = addAnnotation(
      [],
      'epubcfi(/6/2!/4/2,/1:0,/1:830)',
      multiSentence830,
      'Complete multi-sentence highlight',
      '2026-06-01T10:00:00.000Z',
    );
    expect(saved830[0]?.excerpt).toBe(multiSentence830);
    expect(parseAnnotations(serializeAnnotations(saved830))[0]?.excerpt).toBe(multiSentence830);
    expect(annotationsMarkdown('Three Body', saved830)).toContain(`> ${multiSentence830}`);

    const exact4000 = '📚'.repeat(MAX_ANNOTATION_EXCERPT_CODE_POINTS);
    expect(exact4000.length).toBe(MAX_ANNOTATION_EXCERPT_CODE_POINTS * 2);
    expect(exceedsAnnotationExcerptLimit(exact4000)).toBe(false);
    const saved4000 = addAnnotation(
      [],
      'epubcfi(/6/4!/4/2/1:0)',
      exact4000,
      '',
      '2026-06-01T10:05:00.000Z',
    );
    expect(saved4000[0]?.excerpt).toBe(exact4000);
    expect(countUnicodeCodePoints(saved4000[0]!.excerpt)).toBe(MAX_ANNOTATION_EXCERPT_CODE_POINTS);

    const overLimitAstral = `${'𠀋'.repeat(3998)}🧪📖🌟`;
    expect(countUnicodeCodePoints(overLimitAstral)).toBe(4001);
    expect(exceedsAnnotationExcerptLimit(overLimitAstral)).toBe(true);

    const savedTruncated = addAnnotation(
      [],
      'epubcfi(/6/6!/4/2/1:0)',
      overLimitAstral,
      'Long excerpt',
      '2026-06-01T10:10:00.000Z',
    );
    const clipped = savedTruncated[0]!.excerpt;
    expect(clipped.endsWith('…')).toBe(true);
    expect(countUnicodeCodePoints(clipped)).toBe(MAX_ANNOTATION_EXCERPT_CODE_POINTS);
    expect(clipped).toBe(`${'𠀋'.repeat(3998)}🧪…`);
    // Ensure no lone UTF-16 high or low surrogates exist anywhere in the clipped string
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(clipped),
    ).toBe(false);

    // Isolated surrogates in corrupted input are replaced with U+FFFD
    const malformedSurrogate = `Hello \uD83D world \uDE00`;
    const sanitizedClipped = clipAnnotationExcerpt(malformedSurrogate);
    expect(sanitizedClipped).toBe('Hello \ufffd world \ufffd');
  });

  it('builds NFC-normalized Unicode Markdown filename stems preserving letters, combining marks, and numbers', () => {
    expect(markdownExportFileStem('三体')).toBe('三体');
    expect(markdownExportFileStem('吾輩は猫である')).toBe('吾輩は猫である');
    expect(markdownExportFileStem('गोदान')).toBe('गोदान');
    // Decomposed NFD Devanagari and Latin titles normalize to NFC without losing vowel signs or accents
    expect(markdownExportFileStem('गोदान'.normalize('NFD'))).toBe('गोदान');
    expect(markdownExportFileStem('Война и мир')).toBe('Война-и-мир');
    expect(markdownExportFileStem('Les Misérables')).toBe('Les-Misérables');
    expect(markdownExportFileStem('Les Mise\u0301rables')).toBe('Les-Misérables');
    expect(markdownExportFileStem('   !!!   ')).toBe('book');
    expect(markdownExportFileStem('\u094B\u093E---')).toBe('book');

    const longDevanagari = 'गोदान '.repeat(30);
    const capped = markdownExportFileStem(longDevanagari);
    expect(Array.from(capped).length).toBeLessThanOrEqual(80);
    expect(capped.endsWith('-')).toBe(false);
    expect(/^\p{M}/u.test(capped)).toBe(false);
  });

  it('emits localized author/writers and distinct series headers across all 8 UI locales and omits series matching title', () => {
    const sample = addAnnotation([], 'epubcfi(/6/2!/4/2/1:0)', 'Opening sentence', '', {
      chapter: 'Chapter 1',
      percentage: 0.1,
      createdAt: '2026-06-02T12:00:00.000Z',
    });

    const localeExpectations: Array<{
      locale: string;
      authorLine: string;
      seriesLine: string;
    }> = [
      {
        locale: 'en',
        authorLine: 'Author: Liu Cixin',
        seriesLine: 'Series: Remembrance of Earth’s Past',
      },
      {
        locale: 'zh-Hans',
        authorLine: '作者：Liu Cixin',
        seriesLine: '系列：Remembrance of Earth’s Past',
      },
      {
        locale: 'es',
        authorLine: 'Autor: Liu Cixin',
        seriesLine: 'Serie: Remembrance of Earth’s Past',
      },
      {
        locale: 'fr',
        authorLine: 'Auteur : Liu Cixin',
        seriesLine: 'Série : Remembrance of Earth’s Past',
      },
      {
        locale: 'hi',
        authorLine: 'लेखक: Liu Cixin',
        seriesLine: 'श्रृंखला: Remembrance of Earth’s Past',
      },
      {
        locale: 'pt',
        authorLine: 'Autor: Liu Cixin',
        seriesLine: 'Série: Remembrance of Earth’s Past',
      },
      {
        locale: 'de',
        authorLine: 'Autor: Liu Cixin',
        seriesLine: 'Reihe: Remembrance of Earth’s Past',
      },
      {
        locale: 'ja',
        authorLine: '著者: Liu Cixin',
        seriesLine: 'シリーズ: Remembrance of Earth’s Past',
      },
    ];

    for (const { locale, authorLine, seriesLine } of localeExpectations) {
      const md = annotationsMarkdown('The Three-Body Problem', sample, {
        locale,
        writers: ['Liu Cixin'],
        series: 'Remembrance of Earth’s Past',
      });
      expect(md).toContain(authorLine);
      expect(md).toContain(seriesLine);
    }

    // Matching series (case-insensitive) is omitted
    const sameSeriesMd = annotationsMarkdown('Godaan', sample, {
      locale: 'en',
      author: 'Premchand',
      series: '  godaan  ',
    });
    expect(sameSeriesMd).toContain('Author: Premchand');
    expect(sameSeriesMd).not.toContain('Series:');
  });

  it('preserves newest-first sort order with inline chapter context and formats bookmark Markdown exports', () => {
    const items: StoredAnnotation[] = [
      {
        id: 'older-ch3',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        excerpt: 'Older chapter three quote',
        note: 'Older note',
        createdAt: '2026-05-01T10:00:00.000Z',
        chapter: 'Chapter 3',
        percentage: 0.75,
      },
      {
        id: 'newer-ch1',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'Newer chapter one quote',
        note: '',
        createdAt: '2026-05-10T10:00:00.000Z',
        chapter: 'Chapter 1',
        percentage: 0.12,
      },
    ];

    const newestMd = annotationsMarkdown('Chronicle', items, {
      locale: 'en-US',
      sortOrder: 'newest',
    });
    expect(newestMd).not.toContain('## Chapter 1');
    expect(newestMd).not.toContain('## Chapter 3');
    expect(newestMd).toContain('*Chapter 1 · 12% · ');
    expect(newestMd).toContain('*Chapter 3 · 75% · ');
    expect(newestMd.indexOf('> Newer chapter one quote')).toBeLessThan(
      newestMd.indexOf('> Older chapter three quote'),
    );

    const bookmarks: StoredReaderLocation[] = [
      {
        id: 'bm-late',
        cfi: 'epubcfi(/6/6!/4/4/1:0)',
        href: 'ch3.xhtml',
        percentage: 0.8,
        label: 'Climax turning point',
        savedAt: '2026-05-02T09:00:00.000Z',
      },
      {
        id: 'bm-early',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'ch1.xhtml',
        percentage: 0.1,
        label: 'Chapter 1 · 10%',
        savedAt: '2026-05-08T09:00:00.000Z',
      },
    ];

    expect(sortBookmarksForExport(bookmarks, 'reading').map((b) => b.id)).toEqual([
      'bm-early',
      'bm-late',
    ]);
    expect(sortBookmarksForExport(bookmarks, 'newest').map((b) => b.id)).toEqual([
      'bm-early',
      'bm-late',
    ]);

    const combinedMd = annotationsMarkdown('Chronicle', items, {
      locale: 'en-US',
      author: 'Ada Lovelace',
      bookmarks,
      resolveBookmarkChapter: (bm) => (bm.href === 'ch3.xhtml' ? 'Chapter 3' : 'Chapter 1'),
    });
    expect(combinedMd).toContain('## Bookmarks');
    expect(combinedMd).toContain('- Chapter 1 · 10% (*');
    expect(combinedMd).toContain('- Climax turning point (*Chapter 3 · 80% · ');

    const standaloneBookmarksMd = bookmarksMarkdown('गोदान', bookmarks, {
      locale: 'hi',
      author: 'प्रेमचंद',
      resolveBookmarkChapter: (bm) => (bm.href === 'ch3.xhtml' ? 'अध्याय 3' : 'अध्याय 1'),
    });
    expect(standaloneBookmarksMd).toContain('# गोदान के बुकमार्क');
    expect(standaloneBookmarksMd).toContain('लेखक: प्रेमचंद');
    expect(standaloneBookmarksMd).toContain('## बुकमार्क');
  });

  it('filters bookmarks by query, chapter, and sort order and exports chapter headings + blockquoted snippets', () => {
    const items: StoredReaderLocation[] = [
      {
        id: 'bm-ch3',
        cfi: 'epubcfi(/6/6!/4/4/1:0)',
        href: 'OEBPS/Text/sec03.xhtml',
        percentage: 0.72,
        label: '72% · sec03.xhtml',
        chapter: 'Chapter 3: The Lighthouse',
        excerpt: 'Waves hammered the basalt pier.',
        savedAt: '2026-05-01T10:00:00.000Z',
      },
      {
        id: 'bm-ch1-custom',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'OEBPS/Text/sec01.xhtml',
        percentage: 0.14,
        label: 'Storm warning',
        chapter: 'Chapter 1: Harbor Fog',
        excerpt: 'Barometers dropped before dusk.',
        savedAt: '2026-05-05T10:00:00.000Z',
      },
      {
        id: 'bm-ch2',
        cfi: 'epubcfi(/6/4!/4/8/1:0)',
        href: 'OEBPS/Text/sec02.xhtml',
        percentage: 0.45,
        label: '45% · Chapter 2: Crossing',
        chapter: 'Chapter 2: Crossing',
        excerpt: 'Lantern light shimmered on the water.',
        savedAt: '2026-05-03T10:00:00.000Z',
      },
    ];

    expect(bookmarkChapters(items)).toEqual([
      'Chapter 1: Harbor Fog',
      'Chapter 2: Crossing',
      'Chapter 3: The Lighthouse',
    ]);

    expect(filterBookmarks(items, { sortOrder: 'reading' }).map((b) => b.id)).toEqual([
      'bm-ch1-custom',
      'bm-ch2',
      'bm-ch3',
    ]);
    expect(filterBookmarks(items, { sortOrder: 'newest' }).map((b) => b.id)).toEqual([
      'bm-ch1-custom',
      'bm-ch2',
      'bm-ch3',
    ]);
    expect(filterBookmarks(items, { query: 'basalt' }).map((b) => b.id)).toEqual(['bm-ch3']);
    expect(filterBookmarks(items, { query: 'storm warning' }).map((b) => b.id)).toEqual([
      'bm-ch1-custom',
    ]);
    expect(filterBookmarks(items, { chapter: 'Chapter 2: Crossing' }).map((b) => b.id)).toEqual([
      'bm-ch2',
    ]);

    const md = bookmarksMarkdown('The Sea Wall', items, { locale: 'en-US' });
    expect(md).not.toContain('sec03.xhtml');
    expect(md).toContain('- 72% · Chapter 3: The Lighthouse (*');
    expect(md).toContain('  > Waves hammered the basalt pier.');
    expect(md).toContain('- Storm warning (*Chapter 1: Harbor Fog · 14% · ');
    expect(md).toContain('  > Barometers dropped before dusk.');
  });
});
