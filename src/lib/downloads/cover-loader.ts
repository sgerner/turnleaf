import { coverSlotKey } from '../kavita/mapper';

export interface CoverLoadItem {
  coverKey: string;
}

export interface SharedCoverLoader<T> {
  load: (coverKey: string) => Promise<T>;
  waitForIdle: () => Promise<void>;
  cancel: () => void;
  retain: (coverKeys: ReadonlySet<string>) => void;
}

export interface CoverLoaderOptions<T> {
  signal: AbortSignal;
  concurrency?: number;
  hasCover?: (coverKey: string) => boolean;
  load: (coverKey: string, signal: AbortSignal) => Promise<T>;
  onLoaded: (coverKey: string, cover: T) => void;
  dispose?: (cover: T) => void;
}

/**
 * Share physical cover requests across refresh generations. A view can be
 * cancelled and replaced while a native transfer is still running; keeping
 * that transfer alive lets the replacement view consume its result instead of
 * starting a second transfer for the same book cover, while superseding older
 * revisions of the same cover slot so two revisions never download concurrently.
 */
export function createSharedCoverLoader<T>(
  load: (coverKey: string, signal: AbortSignal) => Promise<T>,
  concurrency = 6,
): SharedCoverLoader<T> {
  type Request = {
    coverKey: string;
    slot: string;
    controller: AbortController;
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
    started: boolean;
  };
  const requestsBySlot = new Map<string, Request>();
  const pending: Request[] = [];
  const activeSlotCounts = new Map<string, number>();
  const inFlightRuns = new Set<Promise<void>>();
  const maxConcurrency = Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : 1));
  let active = 0;

  function abortRequest(request: Request): void {
    request.controller.abort();
    request.reject(new DOMException('Aborted', 'AbortError'));
    if (requestsBySlot.get(request.slot) === request) {
      requestsBySlot.delete(request.slot);
    }
  }

  function finish(request: Request, run: Promise<void>): void {
    inFlightRuns.delete(run);
    if (requestsBySlot.get(request.slot) === request) {
      requestsBySlot.delete(request.slot);
    }
    const nextSlotCount = (activeSlotCounts.get(request.slot) ?? 1) - 1;
    if (nextSlotCount > 0) activeSlotCounts.set(request.slot, nextSlotCount);
    else activeSlotCounts.delete(request.slot);
    active = Math.max(0, active - 1);
    pump();
  }

  function pump(): void {
    while (active < maxConcurrency && pending.length > 0) {
      let nextIndex = -1;
      for (let index = 0; index < pending.length; index += 1) {
        const candidate = pending[index]!;
        if (candidate.controller.signal.aborted || !activeSlotCounts.has(candidate.slot)) {
          nextIndex = index;
          break;
        }
      }
      if (nextIndex < 0) return;
      const [request] = pending.splice(nextIndex, 1);
      if (!request) return;
      if (request.controller.signal.aborted) {
        abortRequest(request);
        continue;
      }
      request.started = true;
      active += 1;
      activeSlotCounts.set(request.slot, (activeSlotCounts.get(request.slot) ?? 0) + 1);
      const run: Promise<void> = Promise.resolve()
        .then(() => {
          if (request.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          return load(request.coverKey, request.controller.signal);
        })
        .then(
          (value) => {
            if (request.controller.signal.aborted) {
              request.reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            request.resolve(value);
          },
          (error) => {
            request.reject(error);
          },
        )
        .finally(() => finish(request, run));
      inFlightRuns.add(run);
    }
  }

  return {
    load(coverKey) {
      const slot = coverSlotKey(coverKey) || coverKey;
      const existing = requestsBySlot.get(slot);
      if (existing) {
        if (existing.coverKey === coverKey && !existing.controller.signal.aborted) {
          return existing.promise;
        }
        abortRequest(existing);
        const pendingIndex = pending.indexOf(existing);
        if (pendingIndex >= 0) pending.splice(pendingIndex, 1);
      }
      const controller = new AbortController();
      let resolve!: Request['resolve'];
      let reject!: Request['reject'];
      const promise = new Promise<T>((promiseResolve, promiseReject) => {
        resolve = promiseResolve;
        reject = promiseReject;
      });
      const request: Request = {
        coverKey,
        slot,
        controller,
        promise,
        resolve,
        reject,
        started: false,
      };
      requestsBySlot.set(slot, request);
      pending.push(request);
      pump();
      return promise;
    },
    async waitForIdle() {
      while (inFlightRuns.size > 0 || requestsBySlot.size > 0) {
        await Promise.allSettled([
          ...inFlightRuns,
          ...[...requestsBySlot.values()].map(({ promise }) => promise),
        ]);
        if (inFlightRuns.size === 0 && pending.length === 0) break;
      }
    },
    cancel() {
      for (const request of [...requestsBySlot.values()]) {
        abortRequest(request);
      }
      pending.length = 0;
    },
    retain(coverKeys) {
      const retainedSlots = new Set<string>();
      for (const coverKey of coverKeys) {
        retainedSlots.add(coverSlotKey(coverKey) || coverKey);
      }
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const queued = pending[index];
        if (!queued || coverKeys.has(queued.coverKey)) continue;
        abortRequest(queued);
        pending.splice(index, 1);
      }
      for (const request of [...requestsBySlot.values()]) {
        if (!request.started || coverKeys.has(request.coverKey)) continue;
        if (!retainedSlots.has(request.slot)) continue;
        abortRequest(request);
      }
    },
  };
}

/**
 * Load a set of book covers with a small worker pool.
 *
 * The caller owns the signal and can cancel the whole batch when its view is
 * torn down or replaced. Individual failures are ignored because covers are
 * decorative and should not prevent the library metadata from rendering.
 */
export async function loadCoversWithConcurrency<T>(
  items: readonly CoverLoadItem[],
  { signal, concurrency = 6, hasCover, load, onLoaded, dispose }: CoverLoaderOptions<T>,
): Promise<void> {
  const coverKeys = [
    ...new Set(
      items
        .map((item) => item.coverKey)
        .filter((coverKey) => coverKey.length > 0 && !hasCover?.(coverKey)),
    ),
  ];
  if (signal.aborted || coverKeys.length === 0) return;

  const requestedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.min(Math.max(1, requestedConcurrency), coverKeys.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (!signal.aborted) {
      if (nextIndex >= coverKeys.length) return;
      const coverKey = coverKeys[nextIndex++]!;

      try {
        const cover = await load(coverKey, signal);
        if (!signal.aborted) onLoaded(coverKey, cover);
        else dispose?.(cover);
      } catch {
        if (signal.aborted) return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}
