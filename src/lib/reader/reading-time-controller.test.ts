import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReadingTimeController, type ReadingTimeSnapshot } from './reading-time-controller';
import { serializeWordCounts, spineSignature, timeLeft, wordsLeftInBook } from './reading-time';

const HREFS = ['c1.xhtml', 'c2.xhtml', 'c3.xhtml'];

function setup(stored = new Map<string, string>(), fileId?: number | null) {
  let clock = 0;
  const idle: Array<() => void> = [];
  const saves = new Map<string, string>();
  const snapshots: ReadingTimeSnapshot[] = [];
  const countSection = vi.fn(async (index: number) => [1_000, 2_000, 3_000][index] ?? null);
  const controller = createReadingTimeController({
    bookId: 'book-1',
    fileId: fileId ?? null,
    spineHrefs: HREFS,
    countSection,
    loadPreferences: async (keys) =>
      new Map(keys.flatMap((key) => (stored.has(key) ? [[key, stored.get(key)!]] : []))),
    savePreference: (key, value) => saves.set(key, value),
    onChange: (snapshot) => snapshots.push(snapshot),
    now: () => clock,
    scheduleIdle: (callback) => {
      idle.push(callback);
      return () => undefined;
    },
    saveDelayMs: 1_000,
  });
  const runIdle = async () => {
    while (idle.length > 0) {
      idle.shift()!();
      await vi.waitFor(() => undefined);
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  return {
    controller,
    countSection,
    saves,
    snapshots,
    runIdle,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('reading time controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the current chapter first, one section per idle callback, and caches counts', async () => {
    const { controller, countSection, saves, snapshots, runIdle } = setup();
    await controller.start();
    controller.observe({ spineIndex: 1, pageIndex: 0, pageCount: 10 }, true);
    await runIdle();
    expect(countSection.mock.calls.map(([index]) => index)).toEqual([1, 2, 0]);
    expect(snapshots.at(-1)!.counts).toEqual([1_000, 2_000, 3_000]);
    controller.dispose();
    expect(JSON.parse(saves.get('readerWordCounts:book-1')!)).toMatchObject({
      counts: [1_000, 2_000, 3_000],
    });
  });

  it('reuses cached counts and learns speed only from uninterrupted forward turns', async () => {
    const stored = new Map([
      [
        'readerWordCounts:book-1',
        serializeWordCounts(spineSignature(HREFS), [1_000, 2_000, 3_000]),
      ],
    ]);
    const { controller, countSection, saves, snapshots, tick } = setup(stored);
    await controller.start();
    expect(countSection).not.toHaveBeenCalled();

    // 10 pages of 200 words; each turn after 40 s → 300 wpm samples.
    controller.observe({ spineIndex: 1, pageIndex: 0, pageCount: 10 }, true);
    tick(40_000);
    controller.observe({ spineIndex: 1, pageIndex: 1, pageCount: 10 }, true);
    const afterOne = snapshots.at(-1)!.wordsPerMinute;
    expect(afterOne).toBe(Math.round(300 * 0.1 + 238 * 0.9));

    // Backwards, jumps, and interrupted pages are ignored.
    tick(40_000);
    controller.observe({ spineIndex: 1, pageIndex: 0, pageCount: 10 }, true);
    tick(40_000);
    controller.observe({ spineIndex: 1, pageIndex: 5, pageCount: 10 }, true);
    controller.interrupt();
    tick(40_000);
    controller.observe({ spineIndex: 1, pageIndex: 6, pageCount: 10 }, true);
    controller.resume();
    tick(1_000);
    controller.observe({ spineIndex: 1, pageIndex: 7, pageCount: 10 }, true);
    expect(snapshots.at(-1)!.wordsPerMinute).toBe(afterOne);

    // Crossing into the next chapter from its last page counts.
    controller.observe({ spineIndex: 1, pageIndex: 9, pageCount: 10 }, true);
    tick(40_000);
    controller.observe({ spineIndex: 2, pageIndex: 0, pageCount: 12 }, true);
    expect(snapshots.at(-1)!.wordsPerMinute).toBeGreaterThan(afterOne);

    // Scrolled flow never samples.
    const before = snapshots.length;
    controller.observe({ spineIndex: 2, pageIndex: 0, pageCount: 1 }, false);
    tick(40_000);
    controller.observe({ spineIndex: 2, pageIndex: 1, pageCount: 1 }, false);
    expect(snapshots.length).toBe(before);

    controller.dispose();
    expect(JSON.parse(saves.get('readingSpeed')!).samples).toHaveLength(2);
  });

  it('drops cached counts when the same book is replaced by a different file', async () => {
    const stored = new Map([
      [
        'readerWordCounts:book-1',
        serializeWordCounts(spineSignature(HREFS, 101), [1_000, 2_000, 3_000]),
      ],
    ]);
    const { controller, countSection, snapshots, runIdle } = setup(stored, 102);

    await controller.start();
    expect(snapshots.at(-1)!.counts).toEqual([null, null, null]);
    await runIdle();
    expect(countSection.mock.calls.map(([index]) => index)).toEqual([0, 1, 2]);
    expect(snapshots.at(-1)!.counts).toEqual([1_000, 2_000, 3_000]);
    controller.dispose();
  });

  it('keeps timing a page that is reported again instead of restarting its timer', async () => {
    const stored = new Map([
      [
        'readerWordCounts:book-1',
        serializeWordCounts(spineSignature(HREFS), [2_000, 2_000, 2_000]),
      ],
    ]);
    const { controller, snapshots, tick } = setup(stored);
    await controller.start();

    // 200 words per page, read in 60 s = 200 wpm.
    controller.observe({ spineIndex: 0, pageIndex: 0, pageCount: 10 }, true);
    tick(50_000);
    // Reader.svelte's observe effect re-runs for the same page whenever `appearance` is
    // reassigned (e.g. tapping the footer to cycle page/time-left) or `location` is re-emitted.
    controller.observe({ spineIndex: 0, pageIndex: 0, pageCount: 10 }, true);
    tick(10_000);
    controller.observe({ spineIndex: 0, pageIndex: 1, pageCount: 10 }, true);

    const speed = snapshots.at(-1)!.wordsPerMinute;
    // One 200 wpm sample blended 10 % with the 238 default = 234.
    expect(speed).toBe(Math.round(200 * 0.1 + 238 * 0.9));
    controller.dispose();
  });

  it('retries a section whose count failed so the book time left still shows', async () => {
    const idle: Array<() => void> = [];
    const snapshots: ReadingTimeSnapshot[] = [];
    let failOnce = true;
    const countSection = vi.fn(async (index: number) => {
      if (index === 2 && failOnce) {
        failOnce = false; // e.g. a transient load error while the section was fetched
        return null;
      }
      return 1_000;
    });
    const controller = createReadingTimeController({
      bookId: 'b',
      spineHrefs: ['a', 'b', 'c', 'd'],
      countSection,
      loadPreferences: async () => new Map(),
      savePreference: () => undefined,
      onChange: (snapshot) => snapshots.push(snapshot),
      now: () => 0,
      scheduleIdle: (callback) => {
        idle.push(callback);
        return () => undefined;
      },
    });
    await controller.start();
    const position = { spineIndex: 0, pageIndex: 0, pageCount: 10 };
    controller.observe(position, true);
    for (let round = 0; round < 20; round += 1) {
      while (idle.length > 0) idle.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Keep reading: page turns keep happening for the rest of the session.
      controller.observe({ ...position, pageIndex: Math.min(9, round) }, true);
    }
    const snapshot = snapshots.at(-1)!;
    expect(snapshot.counts).toEqual([1_000, 1_000, 1_000, 1_000]);
    // The footer shows "Calculating time left…" while this is null.
    expect(
      timeLeft(wordsLeftInBook(position, snapshot.counts), snapshot.wordsPerMinute),
    ).not.toBeNull();
    controller.dispose();
  });

  it('estimates a section that keeps failing from the average of the counted ones', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { controller, countSection, saves, snapshots, runIdle } = setup();
    countSection.mockImplementation(async (index: number) =>
      index === 1 ? null : 1_000 * (index + 1),
    );
    await controller.start();
    controller.observe({ spineIndex: 0, pageIndex: 0, pageCount: 10 }, true);
    await runIdle();
    // Counted 0 and 2, then retried 1 once right away.
    expect(countSection.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 1]);
    expect(snapshots.at(-1)!.counts).toEqual([1_000, null, 3_000]);

    // The last attempt waits for a back-off, then the average stands in for the section.
    await vi.advanceTimersByTimeAsync(5_000);
    await runIdle();
    expect(countSection).toHaveBeenCalledTimes(5);
    expect(snapshots.at(-1)!.counts).toEqual([1_000, 2_000, 3_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    await runIdle();
    expect(countSection).toHaveBeenCalledTimes(5);

    // The stand-in is never cached as a real count.
    controller.dispose();
    expect(JSON.parse(saves.get('readerWordCounts:book-1')!)).toMatchObject({
      counts: [1_000, null, 3_000],
    });
  });
});
