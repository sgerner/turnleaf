import type { ReaderProgressDisplay as ProgressDisplay } from './appearance';

/**
 * Reading speed and time-left estimates. One global speed (words per minute)
 * is learned across all books from forward page turns; word counts are
 * cached per book.
 */

export const DEFAULT_WORDS_PER_MINUTE = 238;
export const MIN_TURN_MS = 3_000;
export const MAX_TURN_MS = 120_000;
const MIN_SAMPLE_WORDS = 20;
const MIN_SAMPLE_WPM = 40;
const MAX_SAMPLE_WPM = 1_500;
const MAX_SAMPLES = 41;
/** Below this many samples the default speed still carries some weight. */
const PRIOR_SAMPLES = 10;

export const READING_SPEED_PREFERENCE_KEY = 'readingSpeed';
export const WORD_COUNT_PREFERENCE_PREFIX = 'readerWordCounts:';

const PROGRESS_DISPLAYS: readonly ProgressDisplay[] = ['page', 'chapterTime', 'bookTime'];

/** Kindle-style cycle: page → time left in chapter → time left in book. */
export function nextProgressDisplay(current: ProgressDisplay): ProgressDisplay {
  return PROGRESS_DISPLAYS[(PROGRESS_DISPLAYS.indexOf(current) + 1) % PROGRESS_DISPLAYS.length]!;
}

// Han, kana, and Hangul have no spaces between words; each character counts as one unit.
const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu;

// Thai, Lao, Khmer, and Myanmar also run words together, but their words span several
// characters, so runs in these scripts go through Intl.Segmenter's dictionary word breaks.
const UNSPACED_SCRIPT_RUN = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const UNSPACED_SCRIPT = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

let wordSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
  if (wordSegmenter === undefined) {
    try {
      wordSegmenter =
        typeof Intl.Segmenter === 'function'
          ? new Intl.Segmenter(undefined, { granularity: 'word' })
          : null;
    } catch {
      wordSegmenter = null;
    }
  }
  return wordSegmenter;
}

function countSegmentedWords(text: string, segmenter: Intl.Segmenter): number {
  let words = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) words += 1;
  }
  return words;
}

export function countWords(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK_CHARACTER)?.length ?? 0;
  let rest = cjk > 0 ? text.replace(CJK_CHARACTER, ' ') : text;
  let segmented = 0;
  // The segmenter is much slower than the regex, so it only sees runs that need it.
  const segmenter = UNSPACED_SCRIPT.test(rest) ? getWordSegmenter() : null;
  if (segmenter) {
    rest = rest.replace(UNSPACED_SCRIPT_RUN, (run) => {
      segmented += countSegmentedWords(run, segmenter);
      return ' ';
    });
  }
  return cjk + segmented + (rest.match(WORD)?.length ?? 0);
}

export interface ReadingSpeed {
  wordsPerMinute: number;
  /** Recent accepted page-turn speeds, oldest first. */
  samples: number[];
}

export const defaultReadingSpeed: ReadingSpeed = {
  wordsPerMinute: DEFAULT_WORDS_PER_MINUTE,
  samples: [],
};

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function speedFromSamples(samples: readonly number[]): number {
  if (samples.length === 0) return DEFAULT_WORDS_PER_MINUTE;
  const observed = median(samples);
  const weight = Math.min(1, samples.length / PRIOR_SAMPLES);
  return Math.round(observed * weight + DEFAULT_WORDS_PER_MINUTE * (1 - weight));
}

/**
 * Adds one forward page turn. Turns faster than 3 s (skimming or skipping) or
 * slower than 2 min (a break), pages with too few words, and implausible
 * speeds are ignored. The speed is the median of recent samples, blended
 * with the 238 wpm default until enough samples exist. Returns null when the
 * turn was ignored.
 */
export function recordPageTurn(
  speed: ReadingSpeed,
  turn: { words: number; milliseconds: number },
): ReadingSpeed | null {
  const { words, milliseconds } = turn;
  if (!Number.isFinite(words) || !Number.isFinite(milliseconds)) return null;
  if (milliseconds < MIN_TURN_MS || milliseconds > MAX_TURN_MS) return null;
  if (words < MIN_SAMPLE_WORDS) return null;
  const sample = words / (milliseconds / 60_000);
  if (sample < MIN_SAMPLE_WPM || sample > MAX_SAMPLE_WPM) return null;
  const samples = [...speed.samples, Math.round(sample)].slice(-MAX_SAMPLES);
  return { wordsPerMinute: speedFromSamples(samples), samples };
}

export function parseReadingSpeed(value: string | null | undefined): ReadingSpeed {
  if (!value) return { ...defaultReadingSpeed, samples: [] };
  try {
    const raw = JSON.parse(value) as { samples?: unknown };
    const samples = (Array.isArray(raw.samples) ? raw.samples : [])
      .filter(
        (sample): sample is number =>
          typeof sample === 'number' && sample >= MIN_SAMPLE_WPM && sample <= MAX_SAMPLE_WPM,
      )
      .slice(-MAX_SAMPLES);
    return { wordsPerMinute: speedFromSamples(samples), samples };
  } catch {
    return { ...defaultReadingSpeed, samples: [] };
  }
}

export function serializeReadingSpeed(speed: ReadingSpeed): string {
  return JSON.stringify({ v: 1, samples: speed.samples });
}

/** Cheap fingerprint of the spine and file identity for cached word counts. */
export function spineSignature(
  hrefs: readonly string[],
  fileIdentity?: string | number | null,
): string {
  let hash = 5381;
  if (fileIdentity !== undefined && fileIdentity !== null) {
    const identity = `file:${fileIdentity}`;
    for (let index = 0; index < identity.length; index += 1) {
      hash = ((hash * 33) ^ identity.charCodeAt(index)) >>> 0;
    }
    hash = ((hash * 33) ^ 10) >>> 0;
  }
  for (const href of hrefs) {
    for (let index = 0; index < href.length; index += 1) {
      hash = ((hash * 33) ^ href.charCodeAt(index)) >>> 0;
    }
    hash = ((hash * 33) ^ 10) >>> 0;
  }
  return `${hrefs.length}:${hash.toString(36)}`;
}

export type WordCounts = Array<number | null>;

export function parseWordCounts(
  value: string | null | undefined,
  signature: string,
  length: number,
): WordCounts {
  const empty = (): WordCounts => Array.from({ length }, () => null);
  if (!value) return empty();
  try {
    const raw = JSON.parse(value) as { signature?: unknown; counts?: unknown };
    if (raw.signature !== signature || !Array.isArray(raw.counts) || raw.counts.length !== length) {
      return empty();
    }
    return raw.counts.map((count) =>
      typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null,
    );
  } catch {
    return empty();
  }
}

export function serializeWordCounts(signature: string, counts: WordCounts): string {
  return JSON.stringify({ v: 1, signature, counts });
}

export interface PagePosition {
  spineIndex: number;
  pageIndex: number;
  pageCount: number;
}

/** Words still to read in the current chapter, counting the current page. */
export function wordsLeftInChapter(position: PagePosition, counts: WordCounts): number | null {
  const words = counts[position.spineIndex];
  if (words === null || words === undefined || position.pageCount <= 0) return null;
  const pagesLeft = Math.max(0, position.pageCount - position.pageIndex);
  return Math.round((words * pagesLeft) / position.pageCount);
}

/** Words left in the book; null until every later section has been counted. */
export function wordsLeftInBook(position: PagePosition, counts: WordCounts): number | null {
  const chapter = wordsLeftInChapter(position, counts);
  if (chapter === null) return null;
  let total = chapter;
  for (let index = position.spineIndex + 1; index < counts.length; index += 1) {
    const words = counts[index];
    if (words === null || words === undefined) return null;
    total += words;
  }
  return total;
}

export interface TimeLeft {
  hours: number;
  minutes: number;
}

/** Rounds up to whole minutes; null when there is nothing left to estimate. */
export function timeLeft(words: number | null, wordsPerMinute: number): TimeLeft | null {
  if (words === null || !(wordsPerMinute > 0)) return null;
  const minutes = Math.ceil(words / wordsPerMinute);
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}
