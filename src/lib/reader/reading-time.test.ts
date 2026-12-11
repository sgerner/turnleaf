import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORDS_PER_MINUTE,
  countWords,
  defaultReadingSpeed,
  nextProgressDisplay,
  parseReadingSpeed,
  parseWordCounts,
  recordPageTurn,
  serializeReadingSpeed,
  serializeWordCounts,
  spineSignature,
  timeLeft,
  wordsLeftInBook,
  wordsLeftInChapter,
  type ReadingSpeed,
} from './reading-time';

describe('reading time', () => {
  it('counts words in spaced and unspaced scripts', () => {
    expect(countWords('')).toBe(0);
    expect(countWords("  Don't stop — the well-known fox, 42 times!  ")).toBe(7);
    expect(countWords('私は本を読む')).toBe(6);
    expect(countWords('Read 本 now')).toBe(3);
  });

  it('counts Thai, Khmer, and Lao text by words, not one word per space-separated phrase', () => {
    // "Thai has no spaces between words" (ภาษา|ไทย|ไม่|มี|การ|เว้น|วรรค|ระหว่าง|คำ): 9 words.
    const thai = 'ภาษาไทยไม่มีการเว้นวรรคระหว่างคำ';
    expect(countWords(thai)).toBeGreaterThanOrEqual(5);
    // Khmer and Lao behave the same way.
    expect(countWords('ភាសាខ្មែរមិនមានដកឃ្លារវាងពាក្យ')).toBeGreaterThanOrEqual(5);
  });

  it('ignores skims, breaks, short pages, and implausible speeds', () => {
    const speed = { ...defaultReadingSpeed };
    expect(recordPageTurn(speed, { words: 250, milliseconds: 2_999 })).toBeNull();
    expect(recordPageTurn(speed, { words: 250, milliseconds: 120_001 })).toBeNull();
    expect(recordPageTurn(speed, { words: 10, milliseconds: 30_000 })).toBeNull();
    expect(recordPageTurn(speed, { words: 5_000, milliseconds: 60_000 })).toBeNull();
    expect(recordPageTurn(speed, { words: 250, milliseconds: Number.NaN })).toBeNull();
  });

  it('starts at 238 wpm and converges on the median of recent turns', () => {
    let speed: ReadingSpeed = parseReadingSpeed(null);
    expect(speed.wordsPerMinute).toBe(DEFAULT_WORDS_PER_MINUTE);
    // One turn only moves the estimate a tenth of the way.
    speed = recordPageTurn(speed, { words: 300, milliseconds: 60_000 })!;
    expect(speed.wordsPerMinute).toBe(Math.round(300 * 0.1 + 238 * 0.9));
    for (let turn = 0; turn < 12; turn += 1) {
      speed = recordPageTurn(speed, { words: 300, milliseconds: 60_000 })!;
    }
    // A single fast outlier does not move the median.
    speed = recordPageTurn(speed, { words: 1_400, milliseconds: 60_000 })!;
    expect(speed.wordsPerMinute).toBe(300);

    const restored = parseReadingSpeed(serializeReadingSpeed(speed));
    expect(restored).toEqual(speed);
    expect(parseReadingSpeed('{"samples":["x",9999,200]}').samples).toEqual([200]);
    expect(parseReadingSpeed('{bad').wordsPerMinute).toBe(DEFAULT_WORDS_PER_MINUTE);
  });

  it('caches word counts per spine signature', () => {
    const signature = spineSignature(['a.xhtml', 'b.xhtml']);
    expect(signature).not.toBe(spineSignature(['a.xhtml', 'c.xhtml']));
    const stored = serializeWordCounts(signature, [100, null]);
    expect(parseWordCounts(stored, signature, 2)).toEqual([100, null]);
    expect(parseWordCounts(stored, 'other', 2)).toEqual([null, null]);
    expect(parseWordCounts(stored, signature, 3)).toEqual([null, null, null]);
    expect(parseWordCounts('{"signature":"s","counts":[-1, 2.5]}', 's', 2)).toEqual([null, null]);
  });

  it('estimates words and time left in the chapter and book', () => {
    const counts = [1_000, 2_000, 3_000];
    const position = { spineIndex: 1, pageIndex: 5, pageCount: 10 };
    expect(wordsLeftInChapter(position, counts)).toBe(1_000);
    expect(wordsLeftInBook(position, counts)).toBe(4_000);
    expect(wordsLeftInBook(position, [1_000, 2_000, null])).toBeNull();
    expect(wordsLeftInChapter(position, [1_000, null, 3_000])).toBeNull();
    expect(timeLeft(4_000, 238)).toEqual({ hours: 0, minutes: 17 });
    expect(timeLeft(40_000, 238)).toEqual({ hours: 2, minutes: 49 });
    expect(timeLeft(0, 238)).toEqual({ hours: 0, minutes: 0 });
    expect(timeLeft(null, 238)).toBeNull();
  });

  it('cycles page, chapter time, and book time', () => {
    expect(nextProgressDisplay('page')).toBe('chapterTime');
    expect(nextProgressDisplay('chapterTime')).toBe('bookTime');
    expect(nextProgressDisplay('bookTime')).toBe('page');
  });
});
