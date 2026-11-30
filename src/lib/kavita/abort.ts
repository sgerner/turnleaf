export const OFFLINE_NETWORK_MESSAGE = 'Kavita could not be reached while offline.';

export function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Rejects the returned promise with `AbortError` when `signal` aborts without
 * cancelling `promise`. Do not treat this rejection as proof that an underlying
 * plugin request or mutation stopped.
 */
export function settleOnAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(abortError());
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  void promise.catch(() => {});
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}
