import { describe, expect, it } from 'vitest';
import {
  MAX_ANNOTATIONS,
  addAnnotation,
  annotationChapters,
  annotationsMarkdown,
  filterAnnotations,
  formatAnnotationDate,
  formatAnnotationPercentage,
  parseAnnotations,
  removeAnnotation,
  repairAnnotations,
  serializeAnnotations,
  sortAnnotations,
  updateAnnotation,
  type StoredAnnotation,
} from './annotations';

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

  it('preserves legacy annotations while storing optional href and text context for new highlights', () => {
    const legacyRaw = JSON.stringify([
      {
        id: 'legacy-1',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:12)',
        excerpt: 'Legacy highlight',
        note: 'Saved before edition update',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const parsedLegacy = parseAnnotations(legacyRaw);
    expect(parsedLegacy).toEqual([
      {
        id: 'legacy-1',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:12)',
        excerpt: 'Legacy highlight',
        note: 'Saved before edition update',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const withContext = addAnnotation(
      parsedLegacy,
      'epubcfi(/6/4!/4/6,/1:4,/1:18)',
      'Repeated phrase',
      'Second occurrence',
      '2026-02-01T00:00:00.000Z',
      {
        href: 'chapter-2.xhtml',
        prefix: 'Before the second ',
        suffix: ' appears in chapter two.',
      },
    );
    expect(withContext[0]).toEqual(parsedLegacy[0]);
    expect(withContext[1]).toMatchObject({
      cfi: 'epubcfi(/6/4!/4/6,/1:4,/1:18)',
      excerpt: 'Repeated phrase',
      note: 'Second occurrence',
      href: 'chapter-2.xhtml',
      prefix: 'Before the second',
      suffix: 'appears in chapter two.',
    });

    const roundTripped = parseAnnotations(JSON.stringify(withContext));
    expect(roundTripped).toEqual(withContext);
  });

  it('repairs CFIs in place without deleting unanchored highlights or modifying notes', () => {
    const initial = [
      ...addAnnotation(
        [],
        'epubcfi(/6/2!/4/2,/1:0,/1:11)',
        'Deleted line',
        'Keep this note safe',
        '2026-01-01T00:00:00.000Z',
        { href: 'chapter-1.xhtml' },
      ),
      ...addAnnotation(
        [],
        'epubcfi(/6/2!/4/4,/1:0,/1:12)',
        'Shifted line',
        'Shifted note',
        '2026-01-02T00:00:00.000Z',
        { href: 'chapter-1.xhtml' },
      ),
    ];

    const repaired = repairAnnotations(initial, [
      {
        id: initial[1]!.id,
        cfi: 'epubcfi(/6/2!/4/6,/1:0,/1:12)',
        href: 'chapter-1.xhtml',
      },
    ]);

    expect(repaired).toHaveLength(2);
    expect(repaired[0]).toEqual(initial[0]);
    expect(repaired[1]).toEqual({
      ...initial[1]!,
      cfi: 'epubcfi(/6/2!/4/6,/1:0,/1:12)',
      href: 'chapter-1.xhtml',
    });

    const markdown = annotationsMarkdown('Revised Book', repaired);
    expect(markdown).toContain('> Deleted line');
    expect(markdown).toContain('Keep this note safe');
    expect(markdown).toContain('> Shifted line');
    expect(markdown).toContain('Shifted note');
  });

  it('prevents repairAnnotations from overwriting a stale highlight onto another annotation CFI in the same chapter while allowing cross-chapter spine shifts', () => {
    const first = addAnnotation(
      [],
      'epubcfi(/6/2!/4/2,/1:0,/1:19)',
      'Remember the signal',
      'First note on deleted paragraph',
      '2026-01-01T00:00:00.000Z',
      { href: 'chapter-1.xhtml', prefix: 'Opening scene: ' },
    )[0]!;
    const second = addAnnotation(
      [],
      'epubcfi(/6/2!/4/6,/1:0,/1:19)',
      'Remember the signal',
      'Second note on surviving paragraph',
      '2026-01-02T00:00:00.000Z',
      { href: 'chapter-1.xhtml', prefix: 'Closing scene: ' },
    )[0]!;
    const chapterTwo = addAnnotation(
      [],
      'epubcfi(/6/4!/4/2,/1:0,/1:14)',
      'Chapter 2 line',
      'Chapter 2 note',
      '2026-01-03T00:00:00.000Z',
      { href: 'chapter-2.xhtml' },
    )[0]!;

    // Colliding onto `second.cfi` in the same chapter must be rejected without touching notes or metadata
    const inputList = [first, second];
    const rejectedCollision = repairAnnotations(inputList, [
      { id: first.id, cfi: second.cfi, href: 'chapter-1.xhtml' },
    ]);
    expect(rejectedCollision).toBe(inputList);
    expect(rejectedCollision).toEqual([first, second]);
    expect(rejectedCollision[0]?.note).toBe('First note on deleted paragraph');
    expect(rejectedCollision[1]?.note).toBe('Second note on surviving paragraph');

    // Frontmatter spine shift: chapter-1 moves from /6/2 to /6/4 while chapter-2 (href: chapter-2.xhtml)
    // has not been visited yet and still holds stale `/6/4!/4/2...` with a different href.
    const chapterOneShifted = addAnnotation(
      [],
      'epubcfi(/6/2!/4/2,/1:0,/1:14)',
      'Chapter 1 line',
      'Chapter 1 note',
      '2026-01-01T00:00:00.000Z',
      { href: 'chapter-1.xhtml' },
    )[0]!;
    const allowedSpineShift = repairAnnotations(
      [chapterOneShifted, chapterTwo],
      [
        {
          id: chapterOneShifted.id,
          cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:14)',
          href: 'chapter-1.xhtml',
        },
      ],
    );
    expect(allowedSpineShift[0]?.cfi).toBe('epubcfi(/6/4!/4/2,/1:0,/1:14)');
    expect(allowedSpineShift[0]?.note).toBe('Chapter 1 note');
    expect(allowedSpineShift[1]).toEqual(chapterTwo);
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
});
