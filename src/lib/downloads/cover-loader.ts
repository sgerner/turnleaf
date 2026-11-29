export interface CoverLoadItem {
  seriesId: number;
  hasCoverImage?: boolean | undefined;
}

export interface SharedCoverLoader<T> {
  load: (seriesId: number) => Promise<T>;
  hasMissing: (seriesId: number) => boolean;
  clearMissing: () => void;
  waitForIdle: () => Promise<void>;
  cancel: () => void;
  retain: (seriesIds: ReadonlySet<number>) => void;
}

export interface CoverLoaderOptions<T> {
  signal: AbortSignal;
  concurrency?: number;
  hasCover?: (seriesId: number) => boolean;
  load: (seriesId: number, signal: AbortSignal) => Promise<T>;
  onLoaded: (seriesId: number, cover: T) => void;
  dispose?: (cover: T) => void;
}

export function isCoverNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { name?: unknown }).name === 'AbortError') return false;
  if ((error as { status?: unknown }).status === 404) return true;
  const data = (error as { data?: unknown }).data;
  return Boolean(
    data && typeof data === 'object' && (data as { httpStatus?: unknown }).httpStatus === 404,
  );
}

function createCachedCoverNotFoundError(): Error & { readonly status: 404 } {
  return Object.assign(new Error('Cover not found (404).'), { status: 404 as const });
}

/**
 * Share physical cover requests across refresh generations. A view can be
 * cancelled and replaced while a native transfer is still running; keeping
 * that transfer alive lets the replacement view consume its result instead of
 * starting a second transfer for the same series.
 */
export function createSharedCoverLoader<T>(
  load: (seriesId: number, signal: AbortSignal) => Promise<T>,
  concurrency = 6,
): SharedCoverLoader<T> {
  type Request = {
    controller: AbortController;
    generation: number;
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
  const requests = new Map<number, Request>();
  const pending: Array<{ seriesId: number; request: Request }> = [];
  const missing = new Set<number>();
  const maxConcurrency = Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : 1));
  let active = 0;
  let missingGeneration = 0;

  function finish(seriesId: number, request: Request): void {
    if (requests.get(seriesId) === request) requests.delete(seriesId);
    active = Math.max(0, active - 1);
    pump();
  }

  function pump(): void {
    while (active < maxConcurrency && pending.length > 0) {
      const next = pending.shift();
      if (!next) return;
      const { seriesId, request } = next;
      if (request.controller.signal.aborted) {
        request.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(seriesId) === request) requests.delete(seriesId);
        continue;
      }
      active += 1;
      void Promise.resolve()
        .then(() => {
          if (request.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          return load(seriesId, request.controller.signal);
        })
        .then(
          (cover) => {
            missing.delete(seriesId);
            request.resolve(cover);
          },
          (error: unknown) => {
            if (
              request.generation === missingGeneration &&
              !request.controller.signal.aborted &&
              isCoverNotFoundError(error)
            ) {
              missing.add(seriesId);
            }
            request.reject(error);
          },
        )
        .finally(() => finish(seriesId, request));
    }
  }

  function enqueue(seriesId: number): Promise<T> {
    const controller = new AbortController();
    let resolve!: Request['resolve'];
    let reject!: Request['reject'];
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });
    const request: Request = {
      controller,
      generation: missingGeneration,
      promise,
      resolve,
      reject,
    };
    requests.set(seriesId, request);
    pending.push({ seriesId, request });
    pump();
    return promise;
  }

  return {
    load(seriesId) {
      if (missing.has(seriesId)) {
        return Promise.reject(createCachedCoverNotFoundError());
      }
      const existing = requests.get(seriesId);
      if (existing) {
        if (existing.generation === missingGeneration) return existing.promise;
        return existing.promise.catch((error: unknown) => {
          if (!isCoverNotFoundError(error)) throw error;
          const current = requests.get(seriesId);
          return current?.generation === missingGeneration ? current.promise : enqueue(seriesId);
        });
      }
      return enqueue(seriesId);
    },
    hasMissing(seriesId) {
      return missing.has(seriesId);
    },
    clearMissing() {
      missingGeneration += 1;
      missing.clear();
    },
    async waitForIdle() {
      await Promise.allSettled([...requests.values()].map(({ promise }) => promise));
    },
    cancel() {
      const queuedRequests = new Set(pending.map(({ request }) => request));
      for (const [seriesId, request] of requests) {
        const { controller, reject } = request;
        controller.abort();
        reject(new DOMException('Aborted', 'AbortError'));
        if (queuedRequests.has(request) && requests.get(seriesId) === request) {
          requests.delete(seriesId);
        }
      }
      pending.length = 0;
    },
    retain(seriesIds) {
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const queued = pending[index];
        if (!queued || seriesIds.has(queued.seriesId)) continue;
        queued.request.controller.abort();
        queued.request.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(queued.seriesId) === queued.request) requests.delete(queued.seriesId);
        pending.splice(index, 1);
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
    ...new Set(
      items
        .filter((item) => item.hasCoverImage !== false)
        .map((item) => item.seriesId)
        .filter((seriesId) => !hasCover?.(seriesId)),
    ),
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
