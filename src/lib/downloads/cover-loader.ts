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
 * starting a second transfer for the same book cover.
 */
export function createSharedCoverLoader<T>(
  load: (coverKey: string, signal: AbortSignal) => Promise<T>,
  concurrency = 6,
): SharedCoverLoader<T> {
  type Request = {
    controller: AbortController;
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
  const requests = new Map<string, Request>();
  const pending: Array<{ coverKey: string; request: Request }> = [];
  const maxConcurrency = Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : 1));
  let active = 0;

  function finish(coverKey: string, request: Request): void {
    if (requests.get(coverKey) === request) requests.delete(coverKey);
    active = Math.max(0, active - 1);
    pump();
  }

  function pump(): void {
    while (active < maxConcurrency && pending.length > 0) {
      const next = pending.shift();
      if (!next) return;
      const { coverKey, request } = next;
      if (request.controller.signal.aborted) {
        request.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(coverKey) === request) requests.delete(coverKey);
        continue;
      }
      active += 1;
      void Promise.resolve()
        .then(() => {
          if (request.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          return load(coverKey, request.controller.signal);
        })
        .then(request.resolve, request.reject)
        .finally(() => finish(coverKey, request));
    }
  }

  return {
    load(coverKey) {
      const existing = requests.get(coverKey);
      if (existing) return existing.promise;
      const controller = new AbortController();
      let resolve!: Request['resolve'];
      let reject!: Request['reject'];
      const promise = new Promise<T>((promiseResolve, promiseReject) => {
        resolve = promiseResolve;
        reject = promiseReject;
      });
      const request = { controller, promise, resolve, reject };
      requests.set(coverKey, request);
      pending.push({ coverKey, request });
      pump();
      return promise;
    },
    async waitForIdle() {
      await Promise.allSettled([...requests.values()].map(({ promise }) => promise));
    },
    cancel() {
      const queuedRequests = new Set(pending.map(({ request }) => request));
      for (const [coverKey, request] of requests) {
        const { controller, reject } = request;
        controller.abort();
        reject(new DOMException('Aborted', 'AbortError'));
        if (queuedRequests.has(request) && requests.get(coverKey) === request) {
          requests.delete(coverKey);
        }
      }
      pending.length = 0;
    },
    retain(coverKeys) {
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const queued = pending[index];
        if (!queued || coverKeys.has(queued.coverKey)) continue;
        queued.request.controller.abort();
        queued.request.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(queued.coverKey) === queued.request) requests.delete(queued.coverKey);
        pending.splice(index, 1);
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
