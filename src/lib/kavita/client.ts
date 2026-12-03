import { Capacitor, CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import { Network, type ConnectionStatus } from '@capacitor/network';
import {
  getSettledNativeTransportGeneration,
  isNativeNetworkConnected,
  isNativeNetworkTrackingActive,
  notifyNativeWebViewOffline,
} from '../native/network';
import type {
  ConnectedServer,
  KavitaAccountIdentity,
  KavitaProgress,
  KavitaSeries,
  KavitaSeriesDetail,
} from './types';
import {
  isInteger,
  isRecord,
  normalizeKavitaProgress,
  readAccountIdentity,
  readHealthVersion,
} from './validation';
import {
  KavitaPayloadError,
  normalizeLibraries,
  normalizeSeriesPage,
  normalizeSeriesDetail,
} from './normalization';
import { recordDiagnostic } from '../diagnostics/log';
import {
  canSendCredential,
  getCredentialState,
  markCredentialRejected,
  resolveCredentialEpoch,
} from '../native/credentials';
import { abortError, settleOnAbort } from './abort';
import { parseCoverKey } from './mapper';
import {
  getTransportDisconnectEpoch,
  hasActiveTransport,
  recordTransportDisconnect,
} from './reachability';
import {
  advanceRedirect,
  assertSafeTransferTarget,
  createRedirectState,
  KavitaError,
  nativeHeader,
} from './redirects';

export { KavitaError, settleOnAbort };

export interface CoverTarget {
  seriesId: number;
  volumeId?: number | null;
  chapterId?: number | null;
  coverKey?: string | null;
  chapterHasCoverImage?: boolean | null;
  volumeHasCoverImage?: boolean | null;
  seriesHasCoverImage?: boolean | null;
  rev?: string | null;
}

function appendCoverRev(path: string, rev?: string | null): string {
  const token = typeof rev === 'string' ? rev.trim() : '';
  return token ? `${path}&rev=${encodeURIComponent(token)}` : path;
}

const REQUEST_TIMEOUT_MS = 12_000;
const BOOK_LIBRARY_TYPE = 2;
const LIGHT_NOVEL_LIBRARY_TYPE = 4;
const BROWSER_PROXY_PREFIX = '/__kavita__/';
const SERIES_PAGE_SIZE = 500;
const SERIES_PAGE_CONCURRENCY = 4;
const MAX_SERIES_RESULTS = 100_000;
const MAX_SERIES_PAGES = MAX_SERIES_RESULTS / SERIES_PAGE_SIZE + 1;
function buildSeriesQueryBody(bookLibraryIds: readonly number[]): string {
  return JSON.stringify({
    statements: [
      { field: 19, comparison: 5, value: bookLibraryIds.join(',') },
      { field: 21, comparison: 5, value: '3' },
      { field: 34, comparison: 0, value: 'false' },
    ],
    combination: 1,
    sortOptions: { sortField: 1, isAscending: true },
    limitTo: 0,
  });
}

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

export type BeforeNativeRequest = (signal?: AbortSignal) => Promise<boolean> | boolean;
export type CanDispatchNativeRequest = () => boolean;
export type OnNativeTransportDenied = (status: ConnectionStatus | null) => void;

export interface KavitaClientOptions {
  credentialEpoch?: number | undefined;
  probe?: boolean | undefined;
  beforeNativeRequest?: BeforeNativeRequest | undefined;
  canDispatchNative?: CanDispatchNativeRequest | undefined;
  onNativeTransportDenied?: OnNativeTransportDenied | undefined;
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
  private readonly credentialEpoch: number | undefined;
  private readonly probe: boolean;
  private readonly beforeNativeRequest: BeforeNativeRequest | undefined;
  private readonly canDispatchNative: CanDispatchNativeRequest | undefined;
  private readonly onNativeTransportDenied: OnNativeTransportDenied | undefined;
  private localRejectedStatus: number | undefined;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    optionsOrBeforeNativeRequest?: KavitaClientOptions | BeforeNativeRequest,
  ) {
    const options =
      typeof optionsOrBeforeNativeRequest === 'function'
        ? { beforeNativeRequest: optionsOrBeforeNativeRequest }
        : (optionsOrBeforeNativeRequest ?? {});
    this.probe = options.probe === true;
    this.beforeNativeRequest = options.beforeNativeRequest;
    this.canDispatchNative = options.canDispatchNative;
    this.onNativeTransportDenied = options.onNativeTransportDenied;
    this.credentialEpoch = this.probe
      ? undefined
      : resolveCredentialEpoch(apiKey, options.credentialEpoch);
  }

  canSendRequests(): boolean {
    if (!this.apiKey.trim()) return false;
    if (this.localRejectedStatus !== undefined) return false;
    if (this.probe) return true;
    return canSendCredential(this.apiKey, this.credentialEpoch);
  }

  private assertCredentialReady(probe = this.probe): void {
    if (!this.apiKey.trim()) {
      throw new KavitaError('Enter a Kavita auth key.', 'authentication');
    }
    if (probe) return;
    if (
      this.localRejectedStatus !== undefined ||
      !canSendCredential(this.apiKey, this.credentialEpoch)
    ) {
      const status = this.localRejectedStatus ?? getCredentialState().statusCode;
      throw new KavitaError('Kavita rejected this auth key.', 'authentication', status);
    }
  }

  private rejectCredential(status: number, probe = this.probe): never {
    if (!probe) {
      this.localRejectedStatus = status;
      markCredentialRejected(this.credentialEpoch, status);
    }
    throw new KavitaError('Kavita rejected this auth key.', 'authentication', status);
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectedServer> {
    const options = signal ? { signal } : {};
    const [libraries, health] = await Promise.all([
      this.request<unknown>('/api/Library/libraries', options, true).then((payload) =>
        normalizePayload('/api/Library/libraries', () => normalizeLibraries(payload)),
      ),
      this.request<unknown>('/api/Health', options, true).catch(() => null),
    ]);
    return {
      version: readHealthVersion(health),
      bookLibraries: libraries.filter(
        (library) =>
          library.type === BOOK_LIBRARY_TYPE || library.type === LIGHT_NOVEL_LIBRARY_TYPE,
      ),
    };
  }

  async getAccountIdentity(signal?: AbortSignal): Promise<KavitaAccountIdentity | null> {
    if (signal?.aborted) throw abortError();
    try {
      const { data } = await this.requestWithHeaders<unknown>(
        '/api/Account/refresh-account',
        signal ? { signal } : {},
        true,
        false,
      );
      return readAccountIdentity(data);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      if (error instanceof KavitaError && error.transportDenied) throw error;
      return null;
    }
  }

  async getBookSeries(signal?: AbortSignal): Promise<KavitaSeries[]> {
    if (signal?.aborted) throw abortError();
    const libraryOptions = signal ? { signal } : {};
    const librariesPayload = await this.request<unknown>('/api/Library/libraries', libraryOptions);
    const libraries = normalizePayload('/api/Library/libraries', () =>
      normalizeLibraries(librariesPayload),
    );
    const bookLibraryIds = libraries
      .filter(
        (library) =>
          library.type === BOOK_LIBRARY_TYPE || library.type === LIGHT_NOVEL_LIBRARY_TYPE,
      )
      .map((library) => library.id);
    if (bookLibraryIds.length === 0) return [];
    if (signal?.aborted) throw abortError();
    const allowedLibraryIds = new Set(bookLibraryIds);
    const queryBody = buildSeriesQueryBody(bookLibraryIds);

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

    const firstPage = await this.fetchSeriesPage(1, queryBody, allowedLibraryIds, signal);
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
                  queryBody,
                  allowedLibraryIds,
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
        if (signal?.aborted) throw abortError();
        throw error;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
      }

      if (signal?.aborted) throw abortError();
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
      const trailingPage = await this.fetchSeriesPage(
        pageNumber,
        queryBody,
        allowedLibraryIds,
        signal,
      );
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
    queryBody: string,
    allowedLibraryIds: ReadonlySet<number>,
    signal?: AbortSignal,
  ): Promise<SeriesPageResult> {
    if (signal?.aborted) throw abortError();
    // /api/Series/v2 uses POST for its filter payload, not a server mutation.
    const options: ClientRequestInit = {
      method: 'POST',
      settleOnAbort: true,
      body: queryBody,
    };
    if (signal) options.signal = signal;
    const { data: payload, getHeader } = await this.requestWithHeaders<unknown>(
      `/api/Series/v2?PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      options,
    );
    const page = normalizePayload('/api/Series/v2', () =>
      normalizeSeriesPage(payload, allowedLibraryIds),
    );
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

  coverUrl(seriesId: number, rev?: string | null): string {
    return this.resolveUrl(appendCoverRev(`/api/Image/series-cover?seriesId=${seriesId}`, rev));
  }

  volumeCoverUrl(volumeId: number, rev?: string | null): string {
    return this.resolveUrl(appendCoverRev(`/api/Image/volume-cover?volumeId=${volumeId}`, rev));
  }

  chapterCoverUrl(chapterId: number, rev?: string | null): string {
    return this.resolveUrl(appendCoverRev(`/api/Image/chapter-cover?chapterId=${chapterId}`, rev));
  }

  coverUrls(target: number | string | CoverTarget): string[] {
    if (typeof target === 'number') {
      return target > 0 ? [this.coverUrl(target)] : [];
    }
    if (typeof target === 'string') {
      const parsed = parseCoverKey(target);
      if (!parsed) {
        if (/^\d+$/.test(target)) {
          const seriesId = Number(target);
          if (Number.isSafeInteger(seriesId) && seriesId > 0) return [this.coverUrl(seriesId)];
        }
        return [];
      }
      const urls: string[] = [];
      if (parsed.chapterAllowed) urls.push(this.chapterCoverUrl(parsed.chapterId, parsed.rev));
      if (parsed.volumeAllowed) urls.push(this.volumeCoverUrl(parsed.volumeId, parsed.rev));
      if (parsed.seriesAllowed) urls.push(this.coverUrl(parsed.seriesId, parsed.rev));
      return urls;
    }

    const parsed = target.coverKey ? parseCoverKey(target.coverKey) : null;
    const rev = target.rev !== undefined ? target.rev : (parsed?.rev ?? null);
    const chapterId = target.chapterId ?? parsed?.chapterId ?? 0;
    const volumeId = target.volumeId ?? parsed?.volumeId ?? 0;
    const seriesId = target.seriesId || parsed?.seriesId || 0;
    const chapterAllowed =
      chapterId > 0 &&
      target.chapterHasCoverImage !== false &&
      (parsed ? parsed.chapterAllowed : true);
    const volumeAllowed =
      volumeId > 0 &&
      target.volumeHasCoverImage !== false &&
      (parsed ? parsed.volumeAllowed : true);
    const seriesAllowed =
      seriesId > 0 &&
      target.seriesHasCoverImage !== false &&
      (parsed ? parsed.seriesAllowed : true);

    const urls: string[] = [];
    if (chapterAllowed) urls.push(this.chapterCoverUrl(chapterId, rev));
    if (volumeAllowed) urls.push(this.volumeCoverUrl(volumeId, rev));
    if (seriesAllowed) urls.push(this.coverUrl(seriesId, rev));
    return urls;
  }

  async getCover(target: number | string | CoverTarget, signal?: AbortSignal): Promise<Blob> {
    if (Capacitor.isNativePlatform()) {
      throw new Error('Covers on native platforms must use cacheCover.');
    }
    if (signal?.aborted) throw abortError();
    this.assertCredentialReady();
    return this.fetchCoverUrls(this.coverUrls(target), signal);
  }

  private async fetchCoverUrls(urls: readonly string[], signal?: AbortSignal): Promise<Blob> {
    if (urls.length === 0) {
      throw new KavitaError('Kavita returned an error (404).', 'server', 404);
    }
    return this.withBrowserTimeout(signal, async (combined) => {
      if (combined.aborted) throw abortError();
      for (let index = 0; index < urls.length; index += 1) {
        if (combined.aborted) throw abortError();
        this.assertCredentialReady();
        const response = await settleOnAbort(
          this.browserFetchWithRedirects(
            urls[index]!,
            {
              signal: combined,
            },
            this.probe,
            signal,
          ),
          combined,
        );
        if (response.status === 404 && index + 1 < urls.length) {
          continue;
        }
        this.assertStatus(response.status);
        return await settleOnAbort(response.blob(), combined);
      }
      throw new KavitaError('Kavita returned an error (404).', 'server', 404);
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
      if (signal?.aborted || !retryable || !this.canSendRequests()) throw error;
      return await readProgress();
    }
  }

  /**
   * Uploads reading progress. Aborting `signal` interrupts transport gates and
   * skips unstarted requests or subsequent redirect hops immediately while
   * allowing an already-dispatched final write hop to settle without mid-write
   * cancellation.
   */
  async saveProgress(progress: KavitaProgress, signal?: AbortSignal): Promise<void> {
    const options: RequestInit = {
      method: 'POST',
      body: JSON.stringify(progress),
    };
    if (signal) options.signal = signal;
    await this.request('/api/Reader/progress', options);
  }

  private async request<T>(
    path: string,
    init: ClientRequestInit = {},
    probe = this.probe,
  ): Promise<T> {
    const { data } = await this.requestWithHeaders<T>(path, init, probe);
    return data;
  }

  private async requestWithHeaders<T>(
    path: string,
    init: ClientRequestInit = {},
    probe = this.probe,
    recordErrors = true,
  ): Promise<KavitaResponse<T>> {
    this.assertCredentialReady(probe);
    if (Capacitor.isNativePlatform()) {
      return this.nativeRequest<T>(path, init, probe, recordErrors);
    }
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
                ...fetchInit.headers,
              },
            },
            probe,
            callerSignal,
            (inFlight) => {
              hopInFlight = inFlight;
            },
          );

          const getHeader = (name: string): string | null => response.headers.get(name);
          this.assertStatus(response.status, recordErrors ? path : undefined, probe);
          if (response.status === 204 || getHeader('content-length') === '0') {
            return { data: undefined as T, getHeader };
          }
          const data = await this.parseJsonPayload<T>(path, () => response.json() as Promise<T>, {
            recordErrors,
            callerSignal: canSettleInFlight ? callerSignal : undefined,
            timeoutSignal,
          });
          return { data, getHeader };
        } catch (error) {
          if (error instanceof KavitaError) throw error;
          if (callerSignal?.aborted && !hopInFlight) {
            throw error instanceof DOMException && error.name === 'AbortError'
              ? error
              : abortError();
          }
          if (recordErrors && !callerSignal?.aborted) {
            recordDiagnostic({ category: 'request', endpoint: path, detail: 'network-error' });
          }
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
    probe = this.probe,
    recordErrors = true,
  ): Promise<KavitaResponse<T>> {
    if (init.signal?.aborted) throw abortError();
    this.assertCredentialReady(probe);
    const method = init.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const canSettleInFlight =
      init.settleOnAbort ?? (upperMethod === 'GET' || upperMethod === 'HEAD');
    const baseHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    const options: HttpOptions = {
      url: this.resolveUrl(path),
      method,
      headers: baseHeaders,
      connectTimeout: REQUEST_TIMEOUT_MS,
      readTimeout: REQUEST_TIMEOUT_MS,
      disableRedirects: true,
    };
    if (typeof init.body === 'string') options.data = JSON.parse(init.body) as unknown;
    let hopInFlight = false;
    try {
      const redirects = createRedirectState(options.url, new URL(this.baseUrl).origin, method);
      let response: HttpResponse;
      let lockedTransportGeneration: number | null = null;
      let lockTransportGeneration = false;
      let isInitialHop = true;
      while (true) {
        hopInFlight = false;
        if (init.signal?.aborted) throw abortError();
        this.assertCredentialReady(probe);
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          recordTransportDisconnect();
          notifyNativeWebViewOffline();
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
        const epochBeforeGate = getTransportDisconnectEpoch();
        if (this.beforeNativeRequest) {
          const allowed = await settleOnAbort(
            Promise.resolve(this.beforeNativeRequest(init.signal ?? undefined)),
            init.signal,
          );
          if (!allowed) {
            if (init.signal?.aborted) throw abortError();
            this.assertCredentialReady(probe);
            throw new KavitaError('No network connection.', 'network', undefined, true);
          }
          if (init.signal?.aborted) throw abortError();
          this.assertCredentialReady(probe);
          if (getTransportDisconnectEpoch() !== epochBeforeGate) {
            throw new KavitaError(
              'Kavita could not be reached while offline.',
              'network',
              undefined,
              true,
            );
          }
        } else {
          const connected = await settleOnAbort(isNativeNetworkConnected(), init.signal);
          if (init.signal?.aborted) throw abortError();
          this.assertCredentialReady(probe);
          if (!connected || getTransportDisconnectEpoch() !== epochBeforeGate) {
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
          recordTransportDisconnect();
          notifyNativeWebViewOffline();
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
        if (!isNativeNetworkTrackingActive() && this.onNativeTransportDenied) {
          const epochAtDispatchProbe = getTransportDisconnectEpoch();
          const networkStatus: ConnectionStatus | null = await Network.getStatus().catch(
            () => null,
          );
          if (init.signal?.aborted) throw abortError();
          this.assertCredentialReady(probe);
          const browserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
          const transportActive = hasActiveTransport(networkStatus, {
            native: true,
            browserOnline,
          });
          if (
            !transportActive ||
            getTransportDisconnectEpoch() !== epochBeforeGate ||
            getTransportDisconnectEpoch() !== epochAtDispatchProbe
          ) {
            if (!transportActive) {
              recordTransportDisconnect();
              this.onNativeTransportDenied(networkStatus);
            }
            throw new KavitaError(
              'Kavita could not be reached while offline.',
              'network',
              undefined,
              true,
            );
          }
        }
        if (isInitialHop) {
          isInitialHop = false;
          lockTransportGeneration = isNativeNetworkTrackingActive();
          if (lockTransportGeneration) {
            lockedTransportGeneration = getSettledNativeTransportGeneration();
            if (lockedTransportGeneration === null) {
              throw new KavitaError(
                this.beforeNativeRequest
                  ? 'No network connection.'
                  : 'Kavita could not be reached while offline.',
                'network',
                undefined,
                true,
              );
            }
          }
        } else if (
          lockTransportGeneration &&
          getSettledNativeTransportGeneration() !== lockedTransportGeneration
        ) {
          throw new KavitaError(
            this.beforeNativeRequest
              ? 'No network connection.'
              : 'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
        }
        if (this.canDispatchNative && !this.canDispatchNative()) {
          if (init.signal?.aborted) throw abortError();
          this.assertCredentialReady(probe);
          throw new KavitaError('No network connection.', 'network', undefined, true);
        }
        hopInFlight = true;
        const pendingHop = CapacitorHttp.request({
          ...options,
          url: redirects.currentUrl,
          headers: {
            ...baseHeaders,
            'x-api-key': this.apiKey,
          },
        });
        const observedHop = pendingHop.then((hopResponse) => {
          if (!probe && (hopResponse.status === 401 || hopResponse.status === 403)) {
            this.localRejectedStatus = hopResponse.status;
            markCredentialRejected(this.credentialEpoch, hopResponse.status);
            if (init.signal?.aborted && recordErrors) {
              recordDiagnostic({
                category: 'response',
                endpoint: path,
                status: hopResponse.status,
              });
            }
          }
          return hopResponse;
        });
        response = canSettleInFlight
          ? await settleOnAbort(observedHop, init.signal)
          : await observedHop;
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
      this.assertStatus(response.status, recordErrors ? path : undefined, probe);
      const headers = response.headers ?? {};
      const getHeader = (name: string): string | null => nativeHeader(headers, name);
      if (typeof response.data === 'string') {
        if (!response.data.trim()) return { data: undefined as T, getHeader };
        const data = await this.parseJsonPayload<T>(path, () => JSON.parse(response.data) as T, {
          recordErrors,
          callerSignal: canSettleInFlight ? init.signal : undefined,
        });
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
      if (recordErrors && !init.signal?.aborted) {
        recordDiagnostic({ category: 'request', endpoint: path, detail: 'network-error' });
      }
      throw new KavitaError(
        'Kavita could not be reached. Check the address and network.',
        'network',
      );
    }
  }

  private assertBrowserTransportActive(signal?: AbortSignal | null): void {
    if (signal?.aborted) throw abortError();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new KavitaError(
        'Kavita could not be reached while offline.',
        'network',
        undefined,
        true,
      );
    }
  }

  private attachBrowserAuthHeaders(headersInit?: HeadersInit): Record<string, string> {
    const headers: Record<string, string> = {};
    if (headersInit instanceof Headers) {
      headersInit.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (Array.isArray(headersInit)) {
      for (const [key, value] of headersInit) {
        headers[key] = value;
      }
    } else if (headersInit) {
      Object.assign(headers, headersInit);
    }
    headers['x-api-key'] = this.apiKey;
    return headers;
  }

  private async browserFetchWithRedirects(
    url: string,
    init: RequestInit,
    probe = this.probe,
    callerSignal: AbortSignal | null | undefined = init.signal,
    onHopStateChange?: (inFlight: boolean) => void,
  ): Promise<Response> {
    const redirects = createRedirectState(url, new URL(this.baseUrl).origin, init.method ?? 'GET');
    while (true) {
      onHopStateChange?.(false);
      this.assertBrowserTransportActive(callerSignal);
      this.assertBrowserTransportActive(init.signal);
      this.assertCredentialReady(probe);
      if (this.beforeNativeRequest) {
        const gateSignal =
          callerSignal && init.signal && callerSignal !== init.signal
            ? AbortSignal.any([callerSignal, init.signal])
            : (callerSignal ?? init.signal ?? undefined);
        const allowed = await settleOnAbort(
          Promise.resolve(this.beforeNativeRequest(callerSignal ?? init.signal ?? undefined)),
          gateSignal,
        );
        if (!allowed) {
          if (callerSignal?.aborted || init.signal?.aborted) throw abortError();
          this.assertCredentialReady(probe);
          throw new KavitaError('No network connection.', 'network', undefined, true);
        }
        this.assertCredentialReady(probe);
      }
      this.assertBrowserTransportActive(callerSignal);
      this.assertBrowserTransportActive(init.signal);
      onHopStateChange?.(true);
      const response = await fetch(redirects.currentUrl, {
        ...init,
        headers: this.attachBrowserAuthHeaders(init.headers),
        redirect: 'manual',
      });
      onHopStateChange?.(false);
      if (
        !probe &&
        (callerSignal?.aborted || init.signal?.aborted) &&
        (response.status === 401 || response.status === 403)
      ) {
        this.localRejectedStatus = response.status;
        markCredentialRejected(this.credentialEpoch, response.status);
      }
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

  private async parseJsonPayload<T>(
    endpoint: string,
    parse: () => T | Promise<T>,
    options: {
      recordErrors?: boolean;
      callerSignal?: AbortSignal | null | undefined;
      timeoutSignal?: AbortSignal | undefined;
    } = {},
  ): Promise<T> {
    const { recordErrors = true, callerSignal, timeoutSignal } = options;
    try {
      return await parse();
    } catch (error) {
      if (callerSignal?.aborted) {
        throw error instanceof DOMException && error.name === 'AbortError' ? error : abortError();
      }
      if (timeoutSignal?.aborted) throw error;
      if (endpoint === '/api/Health' || !recordErrors) return undefined as T;
      recordDiagnostic({ category: 'validation', endpoint, detail: 'invalid-json' });
      throw new KavitaError(
        `Kavita returned malformed JSON at ${endpoint.split('?')[0]}.`,
        'invalid-response',
      );
    }
  }

  private assertStatus(status: number, endpoint?: string, probe = this.probe): void {
    if (endpoint !== undefined && status >= 400) {
      recordDiagnostic({ category: 'response', endpoint, status });
    }
    if (status === 401 || status === 403) {
      this.rejectCredential(status, probe);
    }
    if (status < 200 || status >= 300) {
      throw new KavitaError(`Kavita returned an error (${status}).`, 'server', status);
    }
  }

  private parseBaseOrigin(): URL {
    let parsed: URL;
    try {
      parsed = new URL(this.baseUrl);
    } catch {
      throw new KavitaError('Invalid Kavita server address.', 'server');
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new KavitaError('Invalid Kavita server address.', 'server');
    }
    return parsed;
  }

  private resolveUrl(path: string): string {
    const parsedBase = this.parseBaseOrigin();
    const baseUrl = this.baseUrl.replace(/\/+$/, '') + '/';
    const absolute = new URL(path.replace(/^\/+/, ''), baseUrl).toString();
    assertSafeTransferTarget(absolute, parsedBase.origin, 'Invalid Kavita server address.');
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
