import { describe, expect, it } from 'vitest';
import { createSharedCoverLoader, loadCoversWithConcurrency } from './cover-loader';

describe('loadCoversWithConcurrency', () => {
  it('deduplicates series and limits active loads', async () => {
    const controller = new AbortController();
    const loaded: number[] = [];
    let active = 0;
    let maximumActive = 0;

    await loadCoversWithConcurrency(
      [{ seriesId: 1 }, { seriesId: 1 }, { seriesId: 2 }, { seriesId: 3 }],
      {
        signal: controller.signal,
        concurrency: 2,
        load: async (seriesId) => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          await new Promise((resolve) => setTimeout(resolve, 0));
          active -= 1;
          return seriesId;
        },
        onLoaded: (seriesId) => loaded.push(seriesId),
      },
    );

    expect(maximumActive).toBe(2);
    expect(loaded.sort()).toEqual([1, 2, 3]);
  });

  it('does not publish a cover that completes after cancellation', async () => {
    const controller = new AbortController();
    const loaded: number[] = [];
    const disposed: number[] = [];
    let resolveCover: ((seriesId: number) => void) | undefined;
    const pendingCover = new Promise<number>((resolve) => {
      resolveCover = resolve;
    });

    const loading = loadCoversWithConcurrency([{ seriesId: 7 }], {
      signal: controller.signal,
      load: async () => pendingCover,
      onLoaded: (seriesId) => loaded.push(seriesId),
      dispose: (seriesId) => disposed.push(seriesId),
    });

    controller.abort();
    resolveCover?.(7);
    await loading;

    expect(loaded).toEqual([]);
    expect(disposed).toEqual([7]);
  });

  it('skips series that already have a cover', async () => {
    const controller = new AbortController();
    const requested: number[] = [];

    await loadCoversWithConcurrency([{ seriesId: 1 }, { seriesId: 2 }], {
      signal: controller.signal,
      hasCover: (seriesId) => seriesId === 1,
      load: async (seriesId) => {
        requested.push(seriesId);
        return seriesId;
      },
      onLoaded: () => {},
    });

    expect(requested).toEqual([2]);
  });
});

describe('createSharedCoverLoader', () => {
  it('shares a request and caps physical work across refresh generations', async () => {
    const pending: Array<() => void> = [];
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    const shared = createSharedCoverLoader<number>(async (seriesId) => {
      calls += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => pending.push(resolve));
      active -= 1;
      return seriesId;
    }, 2);

    const first = shared.load(1);
    const replacement = shared.load(1);
    const second = shared.load(2);
    const queued = shared.load(3);

    expect(replacement).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    expect(maximumActive).toBe(2);

    pending.shift()?.();
    pending.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(3);
    pending.shift()?.();

    await expect(Promise.all([first, replacement, second, queued])).resolves.toEqual([1, 1, 2, 3]);
    expect(maximumActive).toBe(2);
  });

  it('cancels active and queued requests', async () => {
    let aborted = false;
    const shared = createSharedCoverLoader<number>(async (_seriesId, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      });
      throw new DOMException('Aborted', 'AbortError');
    }, 1);
    const active = shared.load(1);
    const queued = shared.load(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    shared.cancel();

    await expect(active).rejects.toMatchObject({ name: 'AbortError' });
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(aborted).toBe(true);
  });

  it('starts a fresh request after cancel and waits for unwinding cleanup before rerunning the same series', async () => {
    const events: string[] = [];
    let releaseCancelledCleanup: (() => void) | undefined;
    let attempt = 0;

    const shared = createSharedCoverLoader<string>(async (seriesId, signal) => {
      const currentAttempt = ++attempt;
      events.push(`start:${seriesId}:${currentAttempt}`);
      if (currentAttempt === 1) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            events.push(`abort:${seriesId}:${currentAttempt}`);
            resolve();
          });
        });
        await new Promise<void>((resolve) => {
          releaseCancelledCleanup = resolve;
        });
        events.push(`cleanup-done:${seriesId}:${currentAttempt}`);
        throw new DOMException('Aborted', 'AbortError');
      }
      events.push(`loaded:${seriesId}:${currentAttempt}`);
      return `cover-${seriesId}-${currentAttempt}`;
    }, 6);

    const first = shared.load(1);
    await new Promise((resolve) => setTimeout(resolve, 0));

    shared.cancel();
    const replacement = shared.load(1);
    expect(replacement).not.toBe(first);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(['start:1:1', 'abort:1:1']);

    releaseCancelledCleanup?.();
    await expect(replacement).resolves.toBe('cover-1-2');
    await shared.waitForIdle();
    expect(events).toEqual([
      'start:1:1',
      'abort:1:1',
      'cleanup-done:1:1',
      'start:1:2',
      'loaded:1:2',
    ]);
  });

  it('drops queued requests outside the latest viewport and keeps active work', async () => {
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    let activeSignal: AbortSignal | undefined;
    const shared = createSharedCoverLoader<number>(async (seriesId, signal) => {
      started.push(seriesId);
      if (seriesId === 1) activeSignal = signal;
      await new Promise<void>((resolve) => releases.set(seriesId, resolve));
      return seriesId;
    }, 1);

    const active = shared.load(1);
    const obsolete = shared.load(2);
    const retained = shared.load(3);
    await new Promise((resolve) => setTimeout(resolve, 0));

    shared.retain(new Set([1, 3]));
    await expect(obsolete).rejects.toMatchObject({ name: 'AbortError' });
    expect(activeSignal?.aborted).toBe(false);

    releases.get(1)?.();
    await expect(active).resolves.toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([1, 3]);

    releases.get(3)?.();
    await expect(retained).resolves.toBe(3);
  });

  it('resolves local cache hits under 10 ms while six offscreen remote transfers remain active', async () => {
    const releases: Array<() => void> = [];
    let remoteCalls = 0;
    const cachedCovers = new Map<number, string>(
      Array.from({ length: 6 }, (_, index) => {
        const seriesId = 9_995 + index;
        return [seriesId, `web://file://covers/server/${seriesId}.img`];
      }),
    );

    const shared = createSharedCoverLoader<string>(
      async (seriesId) => {
        remoteCalls += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        return `remote:${seriesId}`;
      },
      {
        concurrency: 6,
        readCached: async (seriesId) => cachedCovers.get(seriesId) ?? null,
      },
    );

    const offscreen = Array.from({ length: 6 }, (_, index) => shared.load(index + 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(remoteCalls).toBe(6);

    const visibleIds = [9_995, 9_996, 9_997, 9_998, 9_999, 10_000];
    shared.retain(new Set(visibleIds));

    const start = performance.now();
    const resolved = await Promise.all(visibleIds.map((seriesId) => shared.load(seriesId)));
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(10);
    expect(resolved).toEqual(
      visibleIds.map((seriesId) => `web://file://covers/server/${seriesId}.img`),
    );
    expect(remoteCalls).toBe(6);

    releases.forEach((release) => release());
    await Promise.allSettled(offscreen);
    await shared.waitForIdle();
  });

  it('aborts all six active offscreen browser requests on retain, frees slots immediately, and shares retained onscreen requests', async () => {
    const signals = new Map<number, AbortSignal>();
    const releases = new Map<number, () => void>();
    const started: number[] = [];

    const shared = createSharedCoverLoader<number>(async (seriesId, signal) => {
      started.push(seriesId);
      signals.set(seriesId, signal);
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
        releases.set(seriesId, resolve);
      });
      return seriesId;
    }, 6);

    const firstViewport = [1, 2, 3, 4, 5, 6].map((id) => shared.load(id));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([1, 2, 3, 4, 5, 6]);

    const secondIds = [101, 102, 103, 104, 105, 106];
    shared.retain(new Set(secondIds));
    for (const id of [1, 2, 3, 4, 5, 6]) {
      expect(signals.get(id)?.aborted).toBe(true);
    }
    for (const request of firstViewport) {
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    }

    const secondViewport = new Map(secondIds.map((id) => [id, shared.load(id)]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started.slice(6)).toEqual(secondIds);

    const overlappingIds = [104, 105, 106, 107, 108, 109];
    shared.retain(new Set(overlappingIds));
    for (const id of [101, 102, 103]) {
      expect(signals.get(id)?.aborted).toBe(true);
      await expect(secondViewport.get(id)).rejects.toMatchObject({ name: 'AbortError' });
    }
    for (const id of [104, 105, 106]) {
      expect(signals.get(id)?.aborted).toBe(false);
      expect(shared.load(id)).toBe(secondViewport.get(id));
    }

    const newlyVisible = [107, 108, 109].map((id) => shared.load(id));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started.slice(12)).toEqual([107, 108, 109]);

    for (const id of overlappingIds) releases.get(id)?.();
    await expect(
      Promise.all([
        secondViewport.get(104),
        secondViewport.get(105),
        secondViewport.get(106),
        ...newlyVisible,
      ]),
    ).resolves.toEqual(overlappingIds);
  });

  it('tracks non-cancellable active offscreen transfers until completion before freeing slots or resolving waitForIdle', async () => {
    const releases = new Map<number, () => void>();
    let active = 0;
    let maximumActive = 0;

    const shared = createSharedCoverLoader<number>(async (seriesId) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => releases.set(seriesId, resolve));
      active -= 1;
      return seriesId;
    }, 6);

    for (let id = 1; id <= 6; id += 1) void shared.load(id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(active).toBe(6);

    shared.retain(new Set([7, 8]));
    const seventh = shared.load(7);
    const eighth = shared.load(8);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releases.has(7)).toBe(false);
    expect(releases.has(8)).toBe(false);
    expect(maximumActive).toBe(6);

    shared.retain(new Set());
    await expect(seventh).rejects.toMatchObject({ name: 'AbortError' });
    await expect(eighth).rejects.toMatchObject({ name: 'AbortError' });

    let idleSettled = false;
    const idle = shared.waitForIdle().then(() => {
      idleSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(idleSettled).toBe(false);

    for (let id = 1; id <= 5; id += 1) releases.get(id)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(idleSettled).toBe(false);

    releases.get(6)?.();
    await idle;
    expect(idleSettled).toBe(true);
    expect(maximumActive).toBe(6);
  });

  it('supports per-book string cover keys across loadCoversWithConcurrency, readCached, and retain', async () => {
    const releases = new Map<string, () => void>();
    const signals = new Map<string, AbortSignal>();
    const cached = new Map<string, string>([
      ['s1-v1-c1.cvs--r2', 'web://covers/server-1/s1-v1-c1--r2.img'],
    ]);

    const shared = createSharedCoverLoader<string, string>(
      async (coverKey, signal) => {
        signals.set(coverKey, signal);
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            {
              once: true,
            },
          );
          releases.set(coverKey, resolve);
        });
        return `remote:${coverKey}`;
      },
      {
        concurrency: 2,
        readCached: async (coverKey) => cached.get(coverKey) ?? null,
      },
    );

    const offscreenA = shared.load('s1-v2-c2.cvs--r1');
    const offscreenB = shared.load('s1-v3-c3.cvs--r1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const loaded = new Map<string, string>();
    const batchController = new AbortController();
    await loadCoversWithConcurrency([{ coverKey: '' }, { coverKey: 's1-v1-c1.cvs--r2' }], {
      signal: batchController.signal,
      load: (coverKey) => shared.load(coverKey),
      onLoaded: (coverKey, cover) => {
        loaded.set(coverKey, cover);
      },
    });
    expect(loaded.get('s1-v1-c1.cvs--r2')).toBe('web://covers/server-1/s1-v1-c1--r2.img');

    shared.retain(new Set(['s1-v3-c3.cvs--r1']));
    expect(signals.get('s1-v2-c2.cvs--r1')?.aborted).toBe(true);
    expect(signals.get('s1-v3-c3.cvs--r1')?.aborted).toBe(false);
    await expect(offscreenA).rejects.toMatchObject({ name: 'AbortError' });

    releases.get('s1-v3-c3.cvs--r1')?.();
    await expect(offscreenB).resolves.toBe('remote:s1-v3-c3.cvs--r1');
    await shared.waitForIdle();
  });
});
