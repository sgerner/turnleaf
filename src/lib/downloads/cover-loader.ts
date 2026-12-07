export type CoverLoadKey = number | string;

export interface CoverLoadItem {
  seriesId: number;
  hasCoverImage?: boolean | undefined;
}

export interface KeyedCoverLoadItem<K extends CoverLoadKey = string> {
  coverKey: K;
  hasCoverImage?: boolean | undefined;
}

export type AnyCoverLoadItem<K extends CoverLoadKey = CoverLoadKey> =
  KeyedCoverLoadItem<K> | (number extends K ? CoverLoadItem : never);

export interface SharedCoverLoader<T, K extends CoverLoadKey = number> {
  load: (key: K) => Promise<T>;
  hasMissing: (key: K) => boolean;
  clearMissing: () => void;
  waitForIdle: () => Promise<void>;
  cancel: () => void;
  retain: (keys: ReadonlySet<K>) => void;
}

export const OFFLINE_COVER_MISS = Symbol('OFFLINE_COVER_MISS');

export type CachedCoverReadResult<T> = T | null | undefined | typeof OFFLINE_COVER_MISS;

export interface SharedCoverLoaderOptions<T, K extends CoverLoadKey = number> {
  concurrency?: number;
  readCached?: (
    key: K,
    signal: AbortSignal,
  ) => CachedCoverReadResult<T> | Promise<CachedCoverReadResult<T>>;
}

export interface CoverLoaderOptions<T, K extends CoverLoadKey = number> {
  signal: AbortSignal;
  concurrency?: number;
  hasCover?: (key: K) => boolean;
  load: (key: K, signal: AbortSignal) => Promise<T>;
  onLoaded: (key: K, cover: T) => void;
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

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function extractCoverLoadKey<K extends CoverLoadKey>(item: AnyCoverLoadItem<K>): K | null {
  if ('coverKey' in item) {
    if (typeof item.coverKey === 'string' && item.coverKey.length === 0) return null;
    return item.coverKey;
  }
  return item.seriesId as K;
}

/**
 * Share physical cover requests across refresh generations. Local cache checks
 * run immediately outside the remote concurrency limit, cancellable offscreen
 * requests abort when retained keys change, and non-cancellable transfers
 * remain tracked until they settle.
 */
export function createSharedCoverLoader<T, K extends CoverLoadKey = number>(
  load: (key: K, signal: AbortSignal) => Promise<T>,
  concurrencyOrOptions: number | SharedCoverLoaderOptions<T, K> = 6,
): SharedCoverLoader<T, K> {
  type Request = {
    key: K;
    controller: AbortController;
    generation: number;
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
  const requests = new Map<K, Request>();
  const pending: Request[] = [];
  const inFlight = new Set<Promise<void>>();
  const missing = new Set<K>();
  const maxConcurrency = Math.max(
    1,
    Math.floor(Number.isFinite(requestedConcurrency) ? requestedConcurrency : 1),
  );
  let active = 0;
  let missingGeneration = 0;

  function finish(request: Request, remoteWork: Promise<void>): void {
    if (requests.get(request.key) === request) requests.delete(request.key);
    inFlight.delete(remoteWork);
    active = Math.max(0, active - 1);
    pump();
  }

  function enqueueRemote(request: Request): void {
    if (request.controller.signal.aborted) {
      if (requests.get(request.key) === request) requests.delete(request.key);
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
        if (requests.get(request.key) === request) requests.delete(request.key);
        continue;
      }
      active += 1;
      const remoteWork = Promise.resolve()
        .then(() => {
          if (request.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          return load(request.key, request.controller.signal);
        })
        .then(
          (cover) => {
            missing.delete(request.key);
            request.resolve(cover);
          },
          (error: unknown) => {
            if (
              request.generation === missingGeneration &&
              !request.controller.signal.aborted &&
              isCoverNotFoundError(error)
            ) {
              missing.add(request.key);
            }
            request.reject(error);
          },
        )
        .finally(() => finish(request, remoteWork));
      inFlight.add(remoteWork);
    }
  }

  function startRequest(key: K): Promise<T> {
    const controller = new AbortController();
    let resolve!: Request['resolve'];
    let reject!: Request['reject'];
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });
    promise.catch(() => {});
    const request: Request = {
      key,
      controller,
      generation: missingGeneration,
      promise,
      resolve,
      reject,
    };
    requests.set(key, request);

    if (readCached) {
      try {
        const cached = readCached(key, controller.signal);
        if (isPromiseLike<CachedCoverReadResult<T>>(cached)) {
          const cacheWork = Promise.resolve(cached)
            .then((hit) => {
              if (controller.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }
              if (hit === OFFLINE_COVER_MISS) {
                if (requests.get(key) === request) requests.delete(key);
                reject(new Error('Offline'));
                return;
              }
              if (hit !== null && hit !== undefined) {
                missing.delete(key);
                if (requests.get(key) === request) requests.delete(key);
                resolve(hit);
                return;
              }
              enqueueRemote(request);
            })
            .catch((error: unknown) => {
              if (requests.get(key) === request) requests.delete(key);
              reject(error);
            })
            .finally(() => {
              inFlight.delete(cacheWork);
            });
          inFlight.add(cacheWork);
          return promise;
        }
        if (cached === OFFLINE_COVER_MISS) {
          requests.delete(key);
          reject(new Error('Offline'));
          return promise;
        }
        if (cached !== null && cached !== undefined) {
          missing.delete(key);
          requests.delete(key);
          resolve(cached);
          return promise;
        }
      } catch (error) {
        requests.delete(key);
        reject(error);
        return promise;
      }
    }

    enqueueRemote(request);
    return promise;
  }

  return {
    load(key) {
      if (missing.has(key)) {
        return Promise.reject(createCachedCoverNotFoundError());
      }
      const existing = requests.get(key);
      if (existing && !existing.controller.signal.aborted) {
        if (existing.generation === missingGeneration) return existing.promise;
        return existing.promise.catch((error: unknown) => {
          if (!isCoverNotFoundError(error)) throw error;
          const current = requests.get(key);
          return current &&
            !current.controller.signal.aborted &&
            current.generation === missingGeneration
            ? current.promise
            : startRequest(key);
        });
      }
      return startRequest(key);
    },
    hasMissing(key) {
      return missing.has(key);
    },
    clearMissing() {
      missingGeneration += 1;
      missing.clear();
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
    retain(keys) {
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const queued = pending[index];
        if (!queued || keys.has(queued.key)) continue;
        queued.controller.abort();
        queued.reject(new DOMException('Aborted', 'AbortError'));
        if (requests.get(queued.key) === queued) requests.delete(queued.key);
        pending.splice(index, 1);
      }
      for (const [key, request] of requests) {
        if (keys.has(key)) continue;
        request.controller.abort();
        requests.delete(key);
      }
    },
  };
}

/**
 * Load a set of covers with a small worker pool.
 *
 * The caller owns the signal and can cancel the whole batch when its view is
 * torn down or replaced. Individual failures are ignored because covers are
 * decorative and should not prevent the library metadata from rendering.
 */
export function loadCoversWithConcurrency<T>(
  items: readonly CoverLoadItem[],
  options: CoverLoaderOptions<T, number>,
): Promise<void>;
export function loadCoversWithConcurrency<T, K extends CoverLoadKey = string>(
  items: readonly KeyedCoverLoadItem<K>[],
  options: CoverLoaderOptions<T, K>,
): Promise<void>;
export function loadCoversWithConcurrency<T, K extends CoverLoadKey = CoverLoadKey>(
  items: readonly AnyCoverLoadItem<K>[],
  options: CoverLoaderOptions<T, K>,
): Promise<void>;
export async function loadCoversWithConcurrency<T, K extends CoverLoadKey = CoverLoadKey>(
  items: readonly AnyCoverLoadItem<K>[],
  { signal, concurrency = 6, hasCover, load, onLoaded, dispose }: CoverLoaderOptions<T, K>,
): Promise<void> {
  const keys = [
    ...new Set(
      items
        .filter((item) => item.hasCoverImage !== false)
        .map((item) => extractCoverLoadKey(item))
        .filter((key): key is K => key !== null && !hasCover?.(key)),
    ),
  ];
  if (signal.aborted || keys.length === 0) return;

  const requestedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.min(Math.max(1, requestedConcurrency), keys.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (!signal.aborted) {
      if (nextIndex >= keys.length) return;
      const key = keys[nextIndex++]!;

      try {
        const cover = await load(key, signal);
        if (!signal.aborted) onLoaded(key, cover);
        else dispose?.(cover);
      } catch {
        if (signal.aborted) return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}
