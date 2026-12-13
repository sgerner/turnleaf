import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatReaderClock, millisecondsUntilNextMinute, startMinuteTicker } from './reader-clock';

describe('reader clock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats the time with the locale hour cycle', () => {
    const date = new Date(2026, 11, 12, 21, 5);
    expect(formatReaderClock(date, 'en-US')).toMatch(/^9:05\s?PM$/u);
    expect(formatReaderClock(date, 'de')).toBe('21:05');
  });

  it('falls back to the default locale for an invalid tag', () => {
    expect(formatReaderClock(new Date(2026, 0, 1, 8, 0), 'not a locale!')).toMatch(/8/u);
  });

  it('waits until the next minute boundary', () => {
    expect(millisecondsUntilNextMinute(120_000)).toBe(60_000);
    expect(millisecondsUntilNextMinute(125_500)).toBe(54_500);
  });

  it('ticks immediately, then once per minute until stopped', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 12, 10, 0, 45));
    const ticks: number[] = [];
    const stop = startMinuteTicker((now) => ticks.push(now.getMinutes()));

    expect(ticks).toEqual([0]);
    vi.advanceTimersByTime(14_000);
    expect(ticks).toEqual([0]);
    vi.advanceTimersByTime(2_000);
    expect(ticks).toEqual([0, 1]);
    vi.advanceTimersByTime(60_000);
    expect(ticks).toEqual([0, 1, 2]);

    stop();
    vi.advanceTimersByTime(180_000);
    expect(ticks).toEqual([0, 1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
