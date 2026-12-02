import { Capacitor, CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { ConnectedServer, KavitaProgress, KavitaSeries, KavitaSeriesDetail } from './types';
import { isInteger, isRecord, normalizeKavitaProgress, readHealthVersion } from './validation';
import {
  KavitaPayloadError,
  normalizeLibraries,
  normalizeSeriesPage,
  normalizeSeriesDetail,
} from './normalization';
import { recordDiagnostic } from '../diagnostics/log';
import { abortError, settleOnAbort } from './abort';
import { advanceRedirect, createRedirectState, KavitaError, nativeHeader } from './redirects';

export { KavitaError, settleOnAbort };

const REQUEST_TIMEOUT_MS = 12_000;
const BOOK_LIBRARY_TYPE = 2;
const LIGHT_NOVEL_LIBRARY_TYPE = 4;
const BROWSER_PROXY_PREFIX = '/__kavita__/';
const SERIES_PAGE_SIZE = 500;
const SERIES_PAGE_CONCURRENCY = 4;
const MAX_SERIES_RESULTS = 100_000;
const MAX_SERIES_PAGES = MAX_SERIES_RESULTS / SERIES_PAGE_SIZE + 1;
const SERIES_QUERY_BODY = JSON.stringify({
  statements: [{ field: 21, comparison: 5, value: '3' }],
  combination: 0,
  sortOptions: { sortField: 1, isAscending: true },
  limitTo: 0,
});

interface KavitaResponse<T> {
  data: T;
  getHeader: (name: string) => string | null;
}

interface SeriesPageResult {
  page: KavitaSeries[];
  rawPageLength: number;
  totalPages: number | null;
}

function normalizePayload<T>(endpoint: string, read: () => T, context = ''): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof KavitaPayloadError)) throw error;
    recordDiagnostic({
      category: 'validation',
      endpoint,
      path: context ? `${context}${error.path.slice(1)}` : error.path,
      expected: error.expected,
      actualType: error.actualType,
      detail: 'invalid-field',
    });
    throw new KavitaError(
      `Kavita response at ${endpoint}${context ? ` (${context})` : ''} could not be read: ${error.message}`,
      'invalid-response',
    );
  }
}

function parsePaginationTotalPages(rawHeader: string | null): number | null {
  if (!rawHeader) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeader);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isInteger(parsed.totalPages)) return null;
  if (parsed.totalPages > MAX_SERIES_PAGES) {
    throw new KavitaError('Kavita returned too many series pages.', 'invalid-response');
  }
  return parsed.totalPages;
}

interface ClientRequestInit extends RequestInit {
  /**
   * Allows a native request to reject its caller promise immediately when
   * `signal` aborts while `CapacitorHttp.request` finishes in the background.
   * Safe only for side-effect-free reads; mutations must await plugin settlement.
   */
  readonly settleOnAbort?: boolean;
}

export class KavitaClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly beforeNativeRequest?:
      ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
    private readonly canDispatchNativeRequest?: ((signal?: AbortSignal) => boolean) | undefined,
  ) {}

  async testConnection(signal?: AbortSignal): Promise<ConnectedServer> {
    const options = signal ? { signal } : {};
    const [libraries, health] = await Promise.all([
      this.request<unknown>('/api/Library/libraries', options).then((payload) =>
        normalizePayload('/api/Library/libraries', () => normalizeLibraries(payload)),
      ),
      this.request<unknown>('/api/Health', options).catch(() => null),
    ]);
    return {
      version: readHealthVersion(health),
      bookLibraries: libraries.filter(
        (library) =>
          library.type === BOOK_LIBRARY_TYPE || library.type === LIGHT_NOVEL_LIBRARY_TYPE,
      ),
    };
  }

  async getBookSeries(signal?: AbortSignal): Promise<KavitaSeries[]> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const series: KavitaSeries[] = [];
    const seenSeriesIds = new Set<number>();

    const appendPage = (page: KavitaSeries[]): void => {
      const pageIds = new Set<number>();
      for (const item of page) {
        if (pageIds.has(item.id) || seenSeriesIds.has(item.id)) {
          throw new KavitaError('Kavita returned a repeated series page.', 'invalid-response');
        }
        pageIds.add(item.id);
        seenSeriesIds.add(item.id);
      }
      series.push(...page);
      if (series.length > MAX_SERIES_RESULTS) {
        throw new KavitaError('Kavita returned too many series.', 'invalid-response');
      }
    };

    const firstPage = await this.fetchSeriesPage(1, signal);
    appendPage(firstPage.page);
    if (
      firstPage.totalPages !== null
        ? firstPage.totalPages <= 1
        : firstPage.rawPageLength < SERIES_PAGE_SIZE
    ) {
      return series;
    }

    let nextSequentialPage = 2;
    let advertisedTotalPages = firstPage.totalPages;
    if (firstPage.totalPages !== null && firstPage.totalPages > 1) {
      const initialTotalPages = firstPage.totalPages;
      const pages = new Array<SeriesPageResult>(initialTotalPages);
      pages[0] = firstPage;

      const batchController = new AbortController();
      const onCallerAbort = (): void => batchController.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          batchController.abort(signal.reason);
        } else {
          signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }

      let nextPageNumber = 2;
      let failed = false;
      let firstError: unknown;

      const workerCount = Math.min(SERIES_PAGE_CONCURRENCY, initialTotalPages - 1);
      try {
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!batchController.signal.aborted) {
              const pageNumber = nextPageNumber;
              if (pageNumber > initialTotalPages) break;
              nextPageNumber += 1;
              try {
                pages[pageNumber - 1] = await this.fetchSeriesPage(
                  pageNumber,
                  batchController.signal,
                );
              } catch (error) {
                if (!failed && !signal?.aborted) {
                  failed = true;
                  firstError = error;
                }
                batchController.abort();
                throw firstError ?? error;
              }
            }
          }),
        );
      } catch (error) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        throw error;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
      }

      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (failed) throw firstError;

      let maxTotalPages = initialTotalPages;
      for (let pageNumber = 2; pageNumber <= initialTotalPages; pageNumber += 1) {
        const result = pages[pageNumber - 1];
        if (!result) {
          throw new KavitaError('Kavita returned an incomplete series page.', 'invalid-response');
        }
        appendPage(result.page);
        if (result.totalPages !== null && result.totalPages > maxTotalPages) {
          maxTotalPages = result.totalPages;
        }
      }

      const lastPage = pages[initialTotalPages - 1];
      if (!lastPage) return series;
      const needsTrailingPages =
        maxTotalPages > initialTotalPages ||
        (lastPage.totalPages === null && lastPage.rawPageLength === SERIES_PAGE_SIZE);
      if (!needsTrailingPages) return series;
      nextSequentialPage = initialTotalPages + 1;
      advertisedTotalPages = maxTotalPages;
    }

    for (let pageNumber = nextSequentialPage; pageNumber <= MAX_SERIES_PAGES; pageNumber += 1) {
      const trailingPage = await this.fetchSeriesPage(pageNumber, signal);
      appendPage(trailingPage.page);
      if (trailingPage.totalPages !== null) {
        advertisedTotalPages = trailingPage.totalPages;
        if (pageNumber >= trailingPage.totalPages) {
          return series;
        }
        continue;
      }
      if (
        trailingPage.rawPageLength < SERIES_PAGE_SIZE &&
        (advertisedTotalPages === null ||
          pageNumber >= advertisedTotalPages ||
          trailingPage.rawPageLength === 0)
      ) {
        return series;
      }
    }
    throw new KavitaError('Kavita returned too many series pages.', 'invalid-response');
  }

  private async fetchSeriesPage(
    pageNumber: number,
    signal?: AbortSignal,
  ): Promise<SeriesPageResult> {
    // /api/Series/v2 uses POST for its filter payload, not a server mutation.
    const options: ClientRequestInit = {
      method: 'POST',
      settleOnAbort: true,
      body: SERIES_QUERY_BODY,
    };
    if (signal) options.signal = signal;
    const { data: payload, getHeader } = await this.requestWithHeaders<unknown>(
      `/api/Series/v2?PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      options,
    );
    const page = normalizePayload('/api/Series/v2', () => normalizeSeriesPage(payload));
    const rawPageLength = (payload as unknown[]).length;
    if (rawPageLength > SERIES_PAGE_SIZE) {
      throw new KavitaError('Kavita returned an oversized series page.', 'invalid-response');
    }
    const totalPages = parsePaginationTotalPages(getHeader('Pagination'));
    return { page, rawPageLength, totalPages };
  }

  async getSeriesDetail(seriesId: number, signal?: AbortSignal): Promise<KavitaSeriesDetail> {
    const detail = await this.request<unknown>(
      `/api/Series/series-detail?seriesId=${seriesId}`,
      signal ? { signal } : {},
    );
    return normalizePayload(
      '/api/Series/series-detail',
      () => normalizeSeriesDetail(detail),
      `series[${seriesId}]`,
    );
  }

  downloadUrl(chapterId: number): string {
    return this.resolveUrl(`/api/Download/chapter?chapterId=${chapterId}`);
  }

  coverUrl(seriesId: number): string {
    return this.resolveUrl(`/api/Image/series-cover?seriesId=${seriesId}`);
  }

  async getCover(seriesId: number, signal?: AbortSignal): Promise<Blob> {
    if (Capacitor.isNativePlatform()) {
      throw new Error('Covers on native platforms must use cacheCover.');
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return this.fetchCoverUrls([this.coverUrl(seriesId)], signal);
  }

  private async fetchCoverUrls(urls: readonly string[], signal?: AbortSignal): Promise<Blob> {
    if (urls.length === 0) {
      throw new KavitaError('Kavita returned an error (404).', 'server', 404);
    }
    return this.withBrowserTimeout(signal, async (combined) => {
      if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        combined.addEventListener('abort', onAbort, { once: true });
      });
      aborted.catch(() => {});
      try {
        for (let index = 0; index < urls.length; index += 1) {
          if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
          const fetchPromise = this.browserFetchWithRedirects(
            urls[index]!,
            {
              signal: combined,
              headers: { 'x-api-key': this.apiKey },
            },
            signal,
          );
          fetchPromise.catch(() => {});
          const response = await Promise.race([fetchPromise, aborted]);
          if (response.status === 404 && index + 1 < urls.length) {
            continue;
          }
          this.assertStatus(response.status);
          const blobPromise = response.blob();
          blobPromise.catch(() => {});
          return await Promise.race([blobPromise, aborted]);
        }
        throw new KavitaError('Kavita returned an error (404).', 'server', 404);
      } finally {
        if (onAbort) combined.removeEventListener('abort', onAbort);
      }
    });
  }

  async getProgress(chapterId: number, signal?: AbortSignal): Promise<KavitaProgress> {
    const path = `/api/Reader/get-progress?chapterId=${chapterId}`;
    const options = signal ? { signal } : {};
    const readProgress = async (): Promise<KavitaProgress> => {
      const progress = normalizeKavitaProgress(await this.request<unknown>(path, options));
      if (!progress) {
        throw new KavitaError(
          'Kavita returned an invalid reading progress response.',
          'invalid-response',
        );
      }
      return progress;
    };
    try {
      return await readProgress();
    } catch (error) {
      const retryable =
        error instanceof KavitaError &&
        !error.transportDenied &&
        (error.kind === 'network' ||
          (error.kind === 'server' &&
            error.status !== undefined &&
            error.status >= 500 &&
            error.status < 600));
      if (signal?.aborted || !retryable) throw error;
      return await readProgress();
    }
  }

  /**
   * Uploads reading progress. Aborting `signal` interrupts transport gates and
   * skips unstarted requests or subsequent redirect hops immediately while
   * allowing an already-dispatched final write hop to settle without mid-write
   * cancellation.
   */
  saveProgress(progress: KavitaProgress, signal?: AbortSignal): Promise<void> {
    const options: RequestInit = {
      method: 'POST',
      body: JSON.stringify(progress),
    };
    if (signal) options.signal = signal;
    return this.request('/api/Reader/progress', options);
  }

  private async request<T>(path: string, init: ClientRequestInit = {}): Promise<T> {
    const { data } = await this.requestWithHeaders<T>(path, init);
    return data;
  }

  private async requestWithHeaders<T>(
    path: string,
    init: ClientRequestInit = {},
  ): Promise<KavitaResponse<T>> {
    if (Capacitor.isNativePlatform()) return this.nativeRequest<T>(path, init);
    const method = init.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const canSettleInFlight =
      init.settleOnAbort ?? (upperMethod === 'GET' || upperMethod === 'HEAD');
    const callerSignal = init.signal;
    const fetchInit: RequestInit & { settleOnAbort?: boolean } = { ...init };
    delete fetchInit.settleOnAbort;
    return this.withBrowserTimeout(
      canSettleInFlight ? callerSignal : undefined,
      async (dispatchSignal, timeoutSignal) => {
        let hopInFlight = false;
        try {
          const response = await this.browserFetchWithRedirects(
            this.resolveUrl(path),
            {
              ...fetchInit,
              signal: dispatchSignal,
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'x-api-key': this.apiKey,
                ...fetchInit.headers,
              },
            },
            callerSignal,
            (inFlight) => {
              hopInFlight = inFlight;
            },
          );

          const getHeader = (name: string): string | null => response.headers.get(name);
          this.assertStatus(response.status, path);
          if (response.status === 204 || getHeader('content-length') === '0') {
            return { data: undefined as T, getHeader };
          }
          const data = await this.parseJsonPayload<T>(path, () => response.json() as Promise<T>);
          return { data, getHeader };
        } catch (error) {
          if (error instanceof KavitaError) throw error;
          if (callerSignal?.aborted && !hopInFlight) {
            throw error instanceof DOMException && error.name === 'AbortError'
              ? error
              : abortError();
          }
          recordDiagnostic({ category: 'request', endpoint: path, detail: 'network-error' });
          const message = timeoutSignal.aborted
            ? 'Kavita did not respond in time.'
            : 'Kavita could not be reached. Check the address and network.';
          throw new KavitaError(message, 'network');
        }
      },
    );
  }

  private async nativeRequest<T>(
    path: string,
    init: ClientRequestInit,
  ): Promise<KavitaResponse<T>> {
    if (init.signal?.aborted) throw abortError();
    const method = init.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const canSettleInFlight =
      init.settleOnAbort ?? (upperMethod === 'GET' || upperMethod === 'HEAD');
    const options: HttpOptions = {
      url: this.resolveUrl(path),
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
      },
      connectTimeout: REQUEST_TIMEOUT_MS,
      readTimeout: REQUEST_TIMEOUT_MS,
      disableRedirects: true,
    };
    if (typeof init.body === 'string') options.data = JSON.parse(init.body) as unknown;
    let hopInFlight = false;
    try {
      const redirects = createRedirectState(options.url, new URL(this.baseUrl).origin, method);
      let response: HttpResponse;
      while (true) {
        hopInFlight = false;
        if (init.signal?.aborted) throw abortError();
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
        if (this.beforeNativeRequest) {
          const allowed = await settleOnAbort(
            Promise.resolve(this.beforeNativeRequest(init.signal ?? undefined)),
            init.signal,
          );
          if (!allowed) {
            if (init.signal?.aborted) throw abortError();
            throw new KavitaError('No network connection.', 'network', undefined, true);
          }
        } else {
          const networkStatus = await settleOnAbort(
            Network.getStatus().catch(() => null),
            init.signal,
          );
          if (init.signal?.aborted) throw abortError();
          if (
            networkStatus == null ||
            networkStatus.connectionType === 'none' ||
            (typeof navigator !== 'undefined' && navigator.onLine === false)
          ) {
            throw new KavitaError(
              'Kavita could not be reached while offline.',
              'network',
              undefined,
              true,
            );
          }
        }
        if (init.signal?.aborted) throw abortError();
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
        if (
          this.canDispatchNativeRequest &&
          !this.canDispatchNativeRequest(init.signal ?? undefined)
        ) {
          if (init.signal?.aborted) throw abortError();
          throw new KavitaError('No network connection.', 'network', undefined, true);
        }
        hopInFlight = true;
        const pendingHop = CapacitorHttp.request({ ...options, url: redirects.currentUrl });
        response = canSettleInFlight
          ? await settleOnAbort(pendingHop, init.signal)
          : await pendingHop;
        hopInFlight = false;
        if (
          init.signal?.aborted &&
          (canSettleInFlight || [301, 302, 303, 307, 308].includes(response.status))
        ) {
          throw abortError();
        }
        if (
          !advanceRedirect(redirects, response.status, nativeHeader(response.headers, 'location'))
        ) {
          break;
        }
      }
      this.assertStatus(response.status, path);
      if (canSettleInFlight && init.signal?.aborted) throw abortError();
      const headers = response.headers ?? {};
      const getHeader = (name: string): string | null => nativeHeader(headers, name);
      if (typeof response.data === 'string') {
        if (!response.data.trim()) return { data: undefined as T, getHeader };
        const data = await this.parseJsonPayload<T>(path, () => JSON.parse(response.data) as T);
        return { data, getHeader };
      }
      return { data: response.data as T, getHeader };
    } catch (error) {
      if (init.signal?.aborted && (canSettleInFlight || !hopInFlight)) {
        if (error instanceof KavitaError && !canSettleInFlight) {
          throw error;
        }
        throw error instanceof DOMException && error.name === 'AbortError' ? error : abortError();
      }
      if (error instanceof KavitaError || error instanceof DOMException) throw error;
      recordDiagnostic({ category: 'request', endpoint: path, detail: 'network-error' });
      throw new KavitaError(
        'Kavita could not be reached. Check the address and network.',
        'network',
      );
    }
  }

  private async browserFetchWithRedirects(
    url: string,
    init: RequestInit,
    callerSignal: AbortSignal | null | undefined = init.signal,
    onHopStateChange?: (inFlight: boolean) => void,
  ): Promise<Response> {
    const redirects = createRedirectState(url, new URL(this.baseUrl).origin, init.method ?? 'GET');
    while (true) {
      onHopStateChange?.(false);
      if (callerSignal?.aborted) throw abortError();
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new KavitaError(
          'Kavita could not be reached while offline.',
          'network',
          undefined,
          true,
        );
      }
      onHopStateChange?.(true);
      const response = await fetch(redirects.currentUrl, { ...init, redirect: 'manual' });
      onHopStateChange?.(false);
      if (
        callerSignal?.aborted &&
        ([301, 302, 303, 307, 308].includes(response.status) || response.type === 'opaqueredirect')
      ) {
        throw abortError();
      }
      if (
        !advanceRedirect(
          redirects,
          response.status,
          response.headers.get('location'),
          response.type === 'opaqueredirect',
        )
      ) {
        return response;
      }
    }
  }

  private async withBrowserTimeout<T>(
    signal: AbortSignal | null | undefined,
    run: (combinedSignal: AbortSignal, timeoutSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeout = new AbortController();
    const timer = window.setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    try {
      const combinedSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      return await run(combinedSignal, timeout.signal);
    } finally {
      window.clearTimeout(timer);
    }
  }

  private async parseJsonPayload<T>(endpoint: string, parse: () => T | Promise<T>): Promise<T> {
    try {
      return await parse();
    } catch {
      if (endpoint === '/api/Health') return undefined as T;
      recordDiagnostic({ category: 'validation', endpoint, detail: 'invalid-json' });
      throw new KavitaError(
        `Kavita returned malformed JSON at ${endpoint.split('?')[0]}.`,
        'invalid-response',
      );
    }
  }

  private assertStatus(status: number, endpoint?: string): void {
    if (endpoint !== undefined && status >= 400) {
      recordDiagnostic({ category: 'response', endpoint, status });
    }
    if (status === 401 || status === 403) {
      throw new KavitaError('Kavita rejected this auth key.', 'authentication', status);
    }
    if (status < 200 || status >= 300) {
      throw new KavitaError(`Kavita returned an error (${status}).`, 'server', status);
    }
  }

  private resolveUrl(path: string): string {
    const baseUrl = this.baseUrl.replace(/\/+$/, '') + '/';
    const absolute = new URL(path.replace(/^\/+/, ''), baseUrl).toString();
    if (
      !Capacitor.isNativePlatform() &&
      import.meta.env.DEV &&
      import.meta.env.MODE === 'development'
    ) {
      return `${BROWSER_PROXY_PREFIX}${encodeURIComponent(absolute)}`;
    }
    return absolute;
  }
}
