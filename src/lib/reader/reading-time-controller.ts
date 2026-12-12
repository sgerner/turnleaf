import {
  READING_SPEED_PREFERENCE_KEY,
  WORD_COUNT_PREFERENCE_PREFIX,
  parseReadingSpeed,
  parseWordCounts,
  recordPageTurn,
  serializeReadingSpeed,
  serializeWordCounts,
  spineSignature,
  type PagePosition,
  type ReadingSpeed,
  type WordCounts,
} from './reading-time';

export interface ReadingTimeSnapshot {
  counts: WordCounts;
  wordsPerMinute: number;
}

export interface ReadingTimeControllerDeps {
  bookId: string;
  fileId?: number | null;
  spineHrefs: readonly string[];
  countSection: (spineIndex: number, signal: AbortSignal) => Promise<number | null>;
  loadPreferences: (keys: string[]) => Promise<Map<string, string>>;
  savePreference: (key: string, value: string) => void;
  onChange: (snapshot: ReadingTimeSnapshot) => void;
  now?: () => number;
  /** Schedules work for an idle moment; returns a cancel function. */
  scheduleIdle?: (callback: () => void) => () => void;
  saveDelayMs?: number;
}

export interface ReadingTimeController {
  start: () => Promise<void>;
  /** Records the location the reader is showing now. */
  observe: (position: PagePosition, paginated: boolean) => void;
  /** Discards the current page timing (app backgrounded, panel or controls opened). */
  interrupt: () => void;
  /** Restarts timing the current page once reading resumes. */
  resume: () => void;
  dispose: () => void;
}

/** A section whose count keeps failing is tried this many times per session. */
const MAX_COUNT_ATTEMPTS = 3;
/** Delay before the third attempt; it doubles for any later one. */
const COUNT_RETRY_DELAY_MS = 5_000;

function defaultScheduleIdle(callback: () => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(() => callback(), { timeout: 3_000 });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(callback, 250);
  return () => clearTimeout(handle);
}

/**
 * Counts chapter words one section per idle callback (current chapter first,
 * then the rest of the book), caches them per book, and learns the global
 * reading speed from forward page turns. A section whose count fails is
 * retried after the rest of the book and then with a back-off; if it still
 * fails, the average of the counted sections stands in for it so the book
 * estimate still shows (the stand-in is never cached).
 */
export function createReadingTimeController(
  deps: ReadingTimeControllerDeps,
): ReadingTimeController {
  const now = deps.now ?? (() => Date.now());
  const scheduleIdle = deps.scheduleIdle ?? defaultScheduleIdle;
  const saveDelayMs = deps.saveDelayMs ?? 2_000;
  const signature = spineSignature(deps.spineHrefs, deps.fileId);
  const countsKey = `${WORD_COUNT_PREFERENCE_PREFIX}${deps.bookId}`;
  const controller = new AbortController();
  let counts: WordCounts = Array.from({ length: deps.spineHrefs.length }, () => null);
  /** Failed attempts per section this session. */
  let attempts = new Map<number, number>();
  /** Failed sections whose next attempt is due (after the others, or after a back-off). */
  let retryDue = new Set<number>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let speed: ReadingSpeed = parseReadingSpeed(null);
  let started = false;
  let disposed = false;
  let cancelIdle: (() => void) | null = null;
  let counting = false;
  let priority = 0;
  let previous: { position: PagePosition; at: number | null } | null = null;
  let paused = false;
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSaves = new Map<string, () => string>();

  function hasGivenUp(index: number): boolean {
    return (attempts.get(index) ?? 0) >= MAX_COUNT_ATTEMPTS;
  }

  /** Counts with an average stand-in for sections that could not be counted. */
  function displayCounts(): WordCounts {
    const missing = counts.flatMap((count, index) =>
      count === null && hasGivenUp(index) ? [index] : [],
    );
    const known = counts.filter((count): count is number => count !== null);
    if (missing.length === 0 || known.length === 0) return [...counts];
    const average = Math.round(known.reduce((sum, count) => sum + count, 0) / known.length);
    return counts.map((count, index) => (missing.includes(index) ? average : count));
  }

  function emit(): void {
    if (!disposed) deps.onChange({ counts: displayCounts(), wordsPerMinute: speed.wordsPerMinute });
  }

  function flush(key: string): void {
    const timer = saveTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    saveTimers.delete(key);
    const value = pendingSaves.get(key);
    pendingSaves.delete(key);
    if (value) deps.savePreference(key, value());
  }

  function queueSave(key: string, value: () => string): void {
    pendingSaves.set(key, value);
    if (saveTimers.has(key)) return;
    saveTimers.set(
      key,
      setTimeout(() => flush(key), saveDelayMs),
    );
  }

  function nextIndex(): number | null {
    const length = counts.length;
    for (let offset = 0; offset < length; offset += 1) {
      const index = (priority + offset) % length;
      if (counts[index] === null && !attempts.has(index)) return index;
    }
    // Every other section is done: retry a failed one whose turn has come.
    for (let offset = 0; offset < length; offset += 1) {
      const index = (priority + offset) % length;
      if (counts[index] === null && retryDue.has(index)) return index;
    }
    return null;
  }

  function recordFailure(index: number): void {
    const failures = (attempts.get(index) ?? 0) + 1;
    attempts.set(index, failures);
    if (failures >= MAX_COUNT_ATTEMPTS) {
      emit();
      return;
    }
    if (failures === 1) {
      // Retried once the rest of the book is counted, giving a transient error time to pass.
      retryDue.add(index);
      return;
    }
    const timer = setTimeout(
      () => {
        retryTimers.delete(timer);
        if (disposed) return;
        retryDue.add(index);
        scheduleCount();
      },
      COUNT_RETRY_DELAY_MS * 2 ** (failures - 2),
    );
    retryTimers.add(timer);
  }

  function scheduleCount(): void {
    if (disposed || !started || counting || cancelIdle) return;
    if (nextIndex() === null) return;
    cancelIdle = scheduleIdle(() => {
      cancelIdle = null;
      void countNext();
    });
  }

  async function countNext(): Promise<void> {
    const index = nextIndex();
    if (index === null || disposed) return;
    counting = true;
    retryDue.delete(index);
    try {
      let words: number | null;
      try {
        words = await deps.countSection(index, controller.signal);
      } catch {
        words = null;
      }
      if (disposed) return;
      if (words === null) {
        recordFailure(index);
      } else {
        counts[index] = words;
        queueSave(countsKey, () => serializeWordCounts(signature, counts));
        emit();
      }
    } finally {
      counting = false;
    }
    scheduleCount();
  }

  async function start(): Promise<void> {
    if (started || disposed) return;
    try {
      const values = await deps.loadPreferences([READING_SPEED_PREFERENCE_KEY, countsKey]);
      if (disposed) return;
      speed = parseReadingSpeed(values.get(READING_SPEED_PREFERENCE_KEY));
      counts = parseWordCounts(values.get(countsKey), signature, deps.spineHrefs.length);
    } catch {
      // Estimates start from the default speed and fresh counts.
    }
    if (disposed) return;
    started = true;
    attempts = new Map();
    retryDue = new Set();
    emit();
    scheduleCount();
  }

  function observe(position: PagePosition, paginated: boolean): void {
    if (disposed) return;
    const shown = previous?.position;
    if (
      paginated &&
      shown &&
      shown.spineIndex === position.spineIndex &&
      shown.pageIndex === position.pageIndex &&
      shown.pageCount === position.pageCount
    ) {
      // The same page reported again (a re-render or repeated relocation) keeps its timer.
      return;
    }
    if (position.spineIndex !== previous?.position.spineIndex) {
      priority = Math.max(0, Math.min(counts.length - 1, position.spineIndex));
    }
    const at = now();
    const last = previous;
    previous = paginated ? { position, at: paused ? null : at } : null;
    if (!last || last.at === null || paused || !paginated) return;
    const before = last.position;
    const forwardInChapter =
      position.spineIndex === before.spineIndex && position.pageIndex === before.pageIndex + 1;
    const intoNextChapter =
      position.spineIndex === before.spineIndex + 1 &&
      position.pageIndex === 0 &&
      before.pageIndex === before.pageCount - 1;
    if (!forwardInChapter && !intoNextChapter) return;
    const chapterWords = counts[before.spineIndex];
    if (chapterWords === null || chapterWords === undefined || before.pageCount <= 0) return;
    const next = recordPageTurn(speed, {
      words: chapterWords / before.pageCount,
      milliseconds: at - last.at,
    });
    if (!next) return;
    speed = next;
    queueSave(READING_SPEED_PREFERENCE_KEY, () => serializeReadingSpeed(speed));
    emit();
  }

  function interrupt(): void {
    paused = true;
    if (previous) previous.at = null;
  }

  function resume(): void {
    if (!paused) return;
    paused = false;
    if (previous) previous.at = now();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    controller.abort();
    cancelIdle?.();
    cancelIdle = null;
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    for (const key of [...pendingSaves.keys()]) flush(key);
  }

  return { start, observe, interrupt, resume, dispose };
}
