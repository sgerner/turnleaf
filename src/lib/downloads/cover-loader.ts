export interface CoverLoadItem {
  seriesId: number;
}

export interface SharedCoverLoader<T> {
  load: (seriesId: number) => Promise<T>;
  waitForIdle: () => Promise<void>;
  cancel: () => void;
  retain: (seriesIds: ReadonlySet<number>) => void;
}

export interface SharedCoverLoaderOptions<T> {
  concurrency?: number;
  readCached?: (
    seriesId: number,
    signal: AbortSignal,
  ) => T | null | undefined | Promise<T | null | undefined>;
}

export interface CoverLoaderOptions<T> {
  signal: AbortSignal;
  concurrency?: number;
  hasCover?: (seriesId: number) => boolean;
  load: (seriesId: number, signal: AbortSignal) => Promise<T>;
  onLoaded: (seriesId: number, cover: T) => void;
  dispose?: (cover: T) => void;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Share physical cover requests across refresh generations. Local cache checks
 * run immediately outside the remote concurrency limit, cancellable offscreen
 * requests abort when retained series change, and non-cancellable transfers
 * remain tracked until they settle.
 */
export function createSharedCoverLoader<T>(
  load: (seriesId: number, signal: AbortSignal) => Promise<T>,
  concurrencyOrOptions: number | SharedCoverLoaderOptions<T> = 6,
): SharedCoverLoader<T> {
  type Request = {
    seriesId: number;
    controller: AbortController;
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
  const options =
    typeof concurrencyOrOptions === 'number'
      ? { concurrency: concurrencyOrOptions }
      : concurrencyOrOptions;
  const requestedConcurrency = options.concurrency ?? 6;
  const readCached = options.readCached;
  const requests = new Map<number, Request>();
  const pending: Request[] = [];
  const inFlight = new Set<Promise<void>>();
  const maxConcurrency = Math.max(
    1,
    Math.floor(Number.isFinite(requestedConcurrency) ? requestedConcurrency : 1),
  );
  let active = 0;

  function finish(request: Request, remoteWork: Promise<void>): void {
    if (requests.get(request.seriesId) === request) requests.delete(request.seriesId);
    inFlight.delete(remoteWork);
    active = Math.max(0, active - 1);
    pump();
  }

  function enqueueRemote(request: Request): void {
    if (request.controller.signal.aborted) {
      if (requests.get(request.seriesId) === request) requests.delete(request.seriesId);
      request.reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    pending.push(request);
    pump();
  }

  function pump(): void {
    while (active < maxConcurrency && pending.length > 0) {
      const request = pending.shift();
      if (!request) return;
      if (request.controller.signal.aborted) {
        request.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(request.seriesId) === request) requests.delete(request.seriesId);
        continue;
      }
      active += 1;
      const remoteWork = Promise.resolve()
        .then(() => {
          if (request.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          return load(request.seriesId, request.controller.signal);
        })
        .then(request.resolve, request.reject)
        .finally(() => finish(request, remoteWork));
      inFlight.add(remoteWork);
    }
  }

  return {
    load(seriesId) {
      const existing = requests.get(seriesId);
      if (existing && !existing.controller.signal.aborted) return existing.promise;
      const controller = new AbortController();
      let resolve!: Request['resolve'];
      let reject!: Request['reject'];
      const promise = new Promise<T>((promiseResolve, promiseReject) => {
        resolve = promiseResolve;
        reject = promiseReject;
      });
      promise.catch(() => {});
      const request: Request = { seriesId, controller, promise, resolve, reject };
      requests.set(seriesId, request);

      if (readCached) {
        try {
          const cached = readCached(seriesId, controller.signal);
          if (isPromiseLike<T | null | undefined>(cached)) {
            const cacheWork = Promise.resolve(cached)
              .then((hit) => {
                if (controller.signal.aborted) {
                  throw new DOMException('Aborted', 'AbortError');
                }
                if (hit !== null && hit !== undefined) {
                  if (requests.get(seriesId) === request) requests.delete(seriesId);
                  resolve(hit);
                  return;
                }
                enqueueRemote(request);
              })
              .catch((error: unknown) => {
                if (requests.get(seriesId) === request) requests.delete(seriesId);
                reject(error);
              })
              .finally(() => {
                inFlight.delete(cacheWork);
              });
            inFlight.add(cacheWork);
            return promise;
          }
          if (cached !== null && cached !== undefined) {
            requests.delete(seriesId);
            resolve(cached);
            return promise;
          }
        } catch (error) {
          requests.delete(seriesId);
          reject(error);
          return promise;
        }
      }

      enqueueRemote(request);
      return promise;
    },
    async waitForIdle() {
      while (inFlight.size > 0 || pending.length > 0) {
        await Promise.allSettled([
          ...inFlight,
          ...Array.from(requests.values(), ({ promise }) => promise),
        ]);
      }
    },
    cancel() {
      for (const queued of pending) {
        queued.controller.abort();
        queued.reject(new DOMException('Aborted', 'AbortError'));
      }
      pending.length = 0;
      for (const request of requests.values()) {
        request.controller.abort();
        request.reject(new DOMException('Aborted', 'AbortError'));
      }
      requests.clear();
    },
    retain(seriesIds) {
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const queued = pending[index];
        if (!queued || seriesIds.has(queued.seriesId)) continue;
        queued.controller.abort();
        queued.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(queued.seriesId) === queued) requests.delete(queued.seriesId);
        pending.splice(index, 1);
      }
      for (const [seriesId, request] of requests) {
        if (seriesIds.has(seriesId)) continue;
        request.controller.abort();
        requests.delete(seriesId);
      }
    },
  };
}

/**
 * Load a set of series covers with a small worker pool.
 *
 * The caller owns the signal and can cancel the whole batch when its view is
 * torn down or replaced. Individual failures are ignored because covers are
 * decorative and should not prevent the library metadata from rendering.
 */
export async function loadCoversWithConcurrency<T>(
  items: readonly CoverLoadItem[],
  { signal, concurrency = 6, hasCover, load, onLoaded, dispose }: CoverLoaderOptions<T>,
): Promise<void> {
  const seriesIds = [
    ...new Set(items.map((item) => item.seriesId).filter((seriesId) => !hasCover?.(seriesId))),
  ];
  if (signal.aborted || seriesIds.length === 0) return;

  const requestedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.min(Math.max(1, requestedConcurrency), seriesIds.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (!signal.aborted) {
      if (nextIndex >= seriesIds.length) return;
      const seriesId = seriesIds[nextIndex++]!;

      try {
        const cover = await load(seriesId, signal);
        if (!signal.aborted) onLoaded(seriesId, cover);
        else dispose?.(cover);
      } catch {
        if (signal.aborted) return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}
