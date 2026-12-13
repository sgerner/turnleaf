const formatters = new Map<string, Intl.DateTimeFormat>();

/** Formats a wall-clock time in the locale's own hour cycle (e.g. "9:41 PM" or "21:41"). */
export function formatReaderClock(date: Date, locale: string): string {
  let formatter = formatters.get(locale);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    } catch {
      formatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
    }
    formatters.set(locale, formatter);
  }
  return formatter.format(date);
}

/** Milliseconds until the next wall-clock minute starts. */
export function millisecondsUntilNextMinute(now: number): number {
  const remainder = now % 60_000;
  return 60_000 - remainder;
}

/**
 * Calls `onTick` now and then at each minute boundary until the returned stop
 * function runs. Callers start it only while the clock is on screen, so no
 * timer runs while the reader footer is hidden.
 */
export function startMinuteTicker(
  onTick: (now: Date) => void,
  clock: { now: () => number } = Date,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function tick(): void {
    if (stopped) return;
    const now = clock.now();
    onTick(new Date(now));
    // A small slack keeps the timer from firing a hair before the boundary.
    timer = setTimeout(tick, millisecondsUntilNextMinute(now) + 50);
  }

  tick();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
