import { describe, expect, it } from 'vitest';
import { issue51VolumeDetail } from '../kavita/fixtures/issue-51-volume-detail';
import { bookCoverKey, mapSeriesToBooks } from '../kavita/mapper';
import type { KavitaSeries } from '../kavita/types';
import { createSharedCoverLoader, loadCoversWithConcurrency } from './cover-loader';

describe('loadCoversWithConcurrency', () => {
  it('deduplicates cover keys and limits active loads', async () => {
    const controller = new AbortController();
    const loaded: string[] = [];
    let active = 0;
    let maximumActive = 0;

    await loadCoversWithConcurrency(
      [
        { coverKey: 's1-v1-c1.cvs' },
        { coverKey: 's1-v1-c1.cvs' },
        { coverKey: 's1-v2-c2.cvs' },
        { coverKey: 's2-v3-c3.cvs' },
      ],
      {
        signal: controller.signal,
        concurrency: 2,
        load: async (coverKey) => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          await new Promise((resolve) => setTimeout(resolve, 0));
          active -= 1;
          return coverKey;
        },
        onLoaded: (coverKey) => loaded.push(coverKey),
      },
    );

    expect(maximumActive).toBe(2);
    expect(loaded.sort()).toEqual(['s1-v1-c1.cvs', 's1-v2-c2.cvs', 's2-v3-c3.cvs']);
  });

  it('loads distinct per-book cover keys for multi-volume series without series deduplication', async () => {
    const controller = new AbortController();
    const series: KavitaSeries = {
      id: 82,
      name: 'The Seven Great Monarchies Of The Ancient Eastern World',
      libraryId: 1,
      format: 3,
      pages: 44,
      pagesRead: 0,
      created: '2026-09-05',
      latestReadDate: '0001-01-01T00:00:00',
      coverImage: 'series.webp',
    };
    const books = mapSeriesToBooks('primary', series, issue51VolumeDetail);
    const items = books
      .map((book) => bookCoverKey(book))
      .filter((coverKey): coverKey is string => Boolean(coverKey))
      .map((coverKey) => ({ coverKey }));
    const loaded = new Map<string, string>();

    await loadCoversWithConcurrency(items, {
      signal: controller.signal,
      concurrency: 6,
      load: async (coverKey) => `blob:${coverKey}`,
      onLoaded: (coverKey, value) => {
        loaded.set(coverKey, value);
      },
    });

    expect(items).toHaveLength(4);
    expect(new Set(items.map((item) => item.coverKey)).size).toBe(4);
    expect(loaded.size).toBe(4);
  });

  it('does not publish a cover that completes after cancellation', async () => {
    const controller = new AbortController();
    const loaded: string[] = [];
    const disposed: string[] = [];
    let resolveCover: ((coverKey: string) => void) | undefined;
    const pendingCover = new Promise<string>((resolve) => {
      resolveCover = resolve;
    });

    const loading = loadCoversWithConcurrency([{ coverKey: 's7-v7-c7.cvs' }], {
      signal: controller.signal,
      load: async () => pendingCover,
      onLoaded: (coverKey) => loaded.push(coverKey),
      dispose: (coverKey) => disposed.push(coverKey),
    });

    controller.abort();
    resolveCover?.('s7-v7-c7.cvs');
    await loading;

    expect(loaded).toEqual([]);
    expect(disposed).toEqual(['s7-v7-c7.cvs']);
  });

  it('skips books that already have a cover for the active versioned key', async () => {
    const controller = new AbortController();
    const requested: string[] = [];

    await loadCoversWithConcurrency(
      [
        { coverKey: 's1-v1-c1.cvs--v1' },
        { coverKey: 's1-v1-c1.cvs--v2' },
        { coverKey: 's2-v2-c2.cvs' },
      ],
      {
        signal: controller.signal,
        hasCover: (coverKey) => coverKey === 's1-v1-c1.cvs--v1',
        load: async (coverKey) => {
          requested.push(coverKey);
          return coverKey;
        },
        onLoaded: () => {},
      },
    );

    expect(requested).toEqual(['s1-v1-c1.cvs--v2', 's2-v2-c2.cvs']);
  });
});

describe('createSharedCoverLoader', () => {
  it('shares a request and caps physical work across refresh generations', async () => {
    const pending: Array<() => void> = [];
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    const shared = createSharedCoverLoader<string>(async (coverKey) => {
      calls += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => pending.push(resolve));
      active -= 1;
      return coverKey;
    }, 2);

    const first = shared.load('s1-v1-c1.cvs--rev1');
    const replacement = shared.load('s1-v1-c1.cvs--rev1');
    const second = shared.load('s1-v2-c2.cvs--rev1');
    const queued = shared.load('s2-v3-c3.cvs--rev1');

    expect(replacement).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    expect(maximumActive).toBe(2);

    pending.shift()?.();
    pending.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(3);
    pending.shift()?.();

    await expect(Promise.all([first, replacement, second, queued])).resolves.toEqual([
      's1-v1-c1.cvs--rev1',
      's1-v1-c1.cvs--rev1',
      's1-v2-c2.cvs--rev1',
      's2-v3-c3.cvs--rev1',
    ]);
    expect(maximumActive).toBe(2);
  });

  it('cancels active and queued requests', async () => {
    let aborted = false;
    const shared = createSharedCoverLoader<string>(async (_coverKey, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      });
      throw new DOMException('Aborted', 'AbortError');
    }, 1);
    const active = shared.load('s1-v1-c1.cvs');
    const queued = shared.load('s1-v2-c2.cvs');
    await new Promise((resolve) => setTimeout(resolve, 0));
    shared.cancel();

    await expect(active).rejects.toMatchObject({ name: 'AbortError' });
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(aborted).toBe(true);
  });

  it('drops queued requests outside the latest viewport and keeps active work', async () => {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    let activeSignal: AbortSignal | undefined;
    const shared = createSharedCoverLoader<string>(async (coverKey, signal) => {
      started.push(coverKey);
      if (coverKey === 's1-v1-c1.cvs') activeSignal = signal;
      await new Promise<void>((resolve) => releases.set(coverKey, resolve));
      return coverKey;
    }, 1);

    const active = shared.load('s1-v1-c1.cvs');
    const obsolete = shared.load('s1-v2-c2.cvs');
    const retained = shared.load('s1-v3-c3.cvs');
    await new Promise((resolve) => setTimeout(resolve, 0));

    shared.retain(new Set(['s1-v1-c1.cvs', 's1-v3-c3.cvs']));
    await expect(obsolete).rejects.toMatchObject({ name: 'AbortError' });
    expect(activeSignal?.aborted).toBe(false);

    releases.get('s1-v1-c1.cvs')?.();
    await expect(active).resolves.toBe('s1-v1-c1.cvs');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(['s1-v1-c1.cvs', 's1-v3-c3.cvs']);

    releases.get('s1-v3-c3.cvs')?.();
    await expect(retained).resolves.toBe('s1-v3-c3.cvs');
  });

  it('aborts superseded active revisions for the same cover slot without running them concurrently', async () => {
    const started: string[] = [];
    const signals = new Map<string, AbortSignal>();
    const releases = new Map<string, () => void>();
    const activeSlots = new Set<string>();
    let sameSlotOverlap = false;

    const shared = createSharedCoverLoader<string>(async (coverKey, signal) => {
      const slot = coverKey.split('.')[0]!;
      if (activeSlots.has(slot)) sameSlotOverlap = true;
      activeSlots.add(slot);
      started.push(coverKey);
      signals.set(coverKey, signal);
      try {
        await new Promise<void>((resolve) => releases.set(coverKey, resolve));
        return coverKey;
      } finally {
        activeSlots.delete(slot);
      }
    }, 6);

    const oldRevision = shared.load('s82-v188-c1406.cvs--rev1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(['s82-v188-c1406.cvs--rev1']);

    shared.retain(new Set(['s82-v188-c1406.cvs--rev2', 's82-v189-c1407.cvs--rev1']));
    await expect(oldRevision).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals.get('s82-v188-c1406.cvs--rev1')?.aborted).toBe(true);

    const newRevision = shared.load('s82-v188-c1406.cvs--rev2');
    const siblingBook = shared.load('s82-v189-c1407.cvs--rev1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Sibling slot starts immediately, while the updated revision waits for the unwinding slot transfer.
    expect(started).toEqual(['s82-v188-c1406.cvs--rev1', 's82-v189-c1407.cvs--rev1']);
    expect(sameSlotOverlap).toBe(false);

    releases.get('s82-v188-c1406.cvs--rev1')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([
      's82-v188-c1406.cvs--rev1',
      's82-v189-c1407.cvs--rev1',
      's82-v188-c1406.cvs--rev2',
    ]);
    expect(sameSlotOverlap).toBe(false);

    releases.get('s82-v188-c1406.cvs--rev2')?.();
    releases.get('s82-v189-c1407.cvs--rev1')?.();
    await expect(Promise.all([newRevision, siblingBook])).resolves.toEqual([
      's82-v188-c1406.cvs--rev2',
      's82-v189-c1407.cvs--rev1',
    ]);
  });

  it('supersedes an active request when load is called directly with a newer revision of the same slot', async () => {
    const signals = new Map<string, AbortSignal>();
    const releases = new Map<string, () => void>();
    const shared = createSharedCoverLoader<string>(async (coverKey, signal) => {
      signals.set(coverKey, signal);
      await new Promise<void>((resolve) => releases.set(coverKey, resolve));
      return coverKey;
    }, 6);

    const oldRevision = shared.load('s82-v188-c1406.cvs--rev1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const newRevision = shared.load('s82-v188-c1406.vs--rev2');
    await expect(oldRevision).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals.get('s82-v188-c1406.cvs--rev1')?.aborted).toBe(true);

    releases.get('s82-v188-c1406.cvs--rev1')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    releases.get('s82-v188-c1406.vs--rev2')?.();
    await expect(newRevision).resolves.toBe('s82-v188-c1406.vs--rev2');
  });
});
