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

  it('skips series explicitly marked hasCoverImage === false while allowing true and undefined', async () => {
    const controller = new AbortController();
    const requested: number[] = [];

    await loadCoversWithConcurrency(
      [
        { seriesId: 1, hasCoverImage: false },
        { seriesId: 2, hasCoverImage: true },
        { seriesId: 3 },
      ],
      {
        signal: controller.signal,
        load: async (seriesId) => {
          requested.push(seriesId);
          return seriesId;
        },
        onLoaded: () => {},
      },
    );

    expect(requested).toEqual([2, 3]);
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

  it('negative-caches HTTP 404 misses for the session without caching transient or auth failures', async () => {
    const calls = new Map<number, number>();
    const bump = (seriesId: number): number => {
      const next = (calls.get(seriesId) ?? 0) + 1;
      calls.set(seriesId, next);
      return next;
    };

    const shared = createSharedCoverLoader<string>(async (seriesId) => {
      const attempt = bump(seriesId);
      if (seriesId === 404) {
        throw Object.assign(new Error('Kavita returned HTTP 404.'), { status: 404 });
      }
      if (seriesId === 1404) {
        throw { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } };
      }
      if (seriesId === 503 && attempt === 1) {
        throw Object.assign(new Error('Kavita returned HTTP 503.'), { status: 503 });
      }
      if (seriesId === 401 && attempt === 1) {
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      }
      if (seriesId === 0 && attempt === 1) {
        throw new Error('Offline');
      }
      if (seriesId === 999 && attempt === 1) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return `cover:${seriesId}:${attempt}`;
    }, 4);

    await expect(shared.load(404)).rejects.toMatchObject({ status: 404 });
    await expect(shared.load(1404)).rejects.toMatchObject({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 404 },
    });
    expect(shared.hasMissing(404)).toBe(true);
    expect(shared.hasMissing(1404)).toBe(true);

    // Repeated loads for negative-cached 404 series skip the underlying loader entirely.
    await expect(shared.load(404)).rejects.toMatchObject({ status: 404 });
    await expect(shared.load(1404)).rejects.toMatchObject({ status: 404 });
    expect(calls.get(404)).toBe(1);
    expect(calls.get(1404)).toBe(1);

    // Transient, auth, offline, and AbortError failures remain uncached and succeed on retry.
    await expect(shared.load(503)).rejects.toMatchObject({ status: 503 });
    await expect(shared.load(401)).rejects.toMatchObject({ status: 401 });
    await expect(shared.load(0)).rejects.toThrow('Offline');
    await expect(shared.load(999)).rejects.toMatchObject({ name: 'AbortError' });
    expect(shared.hasMissing(503)).toBe(false);
    expect(shared.hasMissing(401)).toBe(false);
    expect(shared.hasMissing(0)).toBe(false);
    expect(shared.hasMissing(999)).toBe(false);

    await expect(shared.load(503)).resolves.toBe('cover:503:2');
    await expect(shared.load(401)).resolves.toBe('cover:401:2');
    await expect(shared.load(0)).resolves.toBe('cover:0:2');
    await expect(shared.load(999)).resolves.toBe('cover:999:2');
  });

  it('clears negative-cached 404 entries on clearMissing and ignores stale pre-reset 404 completions', async () => {
    let rejectInFlight404: ((reason?: unknown) => void) | undefined;
    let shouldReturnCover = false;
    let loadCalls = 0;

    const shared = createSharedCoverLoader<string>(async (seriesId) => {
      loadCalls += 1;
      if (seriesId === 10 && !shouldReturnCover) {
        throw Object.assign(new Error('Kavita returned HTTP 404.'), { status: 404 });
      }
      if (seriesId === 20 && !shouldReturnCover) {
        return new Promise<string>((_resolve, reject) => {
          rejectInFlight404 = reject;
        });
      }
      return `cover:${seriesId}`;
    }, 2);

    await expect(shared.load(10)).rejects.toMatchObject({ status: 404 });
    expect(shared.hasMissing(10)).toBe(true);

    const staleInFlight = shared.load(20);
    await new Promise((resolve) => setTimeout(resolve, 0));

    shared.clearMissing();
    shouldReturnCover = true;
    expect(shared.hasMissing(10)).toBe(false);

    // Even if an earlier in-flight request rejects with 404 after clearMissing(), it must not poison the new generation.
    rejectInFlight404?.(Object.assign(new Error('Stale 404'), { status: 404 }));
    await expect(staleInFlight).rejects.toMatchObject({ status: 404 });
    expect(shared.hasMissing(20)).toBe(false);

    await expect(shared.load(10)).resolves.toBe('cover:10');
    await expect(shared.load(20)).resolves.toBe('cover:20');
    expect(loadCalls).toBe(4);
  });
});
