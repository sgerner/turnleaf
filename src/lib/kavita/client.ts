import { Capacitor, CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import {
  getSettledNativeTransportGeneration,
  isNativeNetworkConnected,
  isNativeNetworkTrackingActive,
  notifyNativeWebViewOffline,
} from '../native/network';
import type {
  ConnectedServer,
  KavitaAccountIdentity,
  KavitaCollection,
  KavitaLibrary,
  KavitaProgress,
  KavitaReadingList,
  KavitaReadingListItem,
  KavitaSeries,
  KavitaSeriesDetail,
  KavitaSeriesMetadata,
  KavitaUserReview,
} from './types';
import {
  isInteger,
  isRecord,
  normalizeKavitaProgress,
  readAccountIdentity,
  readHealthVersion,
} from './validation';
import {
  hasKnownShelfItemCount,
  KavitaPayloadError,
  normalizeCollections,
  normalizeLibraries,
  normalizeReadingListItems,
  normalizeReadingLists,
  normalizeSeriesPage,
  normalizeSeriesDetail,
  normalizeSeriesMetadata,
  normalizeUserReviews,
} from './normalization';
import { recordDiagnostic } from '../diagnostics/log';
import { abortError, settleOnAbort } from './abort';
import { parseCoverKey } from './mapper';
import { advanceRedirect, createRedirectState, KavitaError, nativeHeader } from './redirects';

export { hasKnownShelfItemCount, KavitaError, settleOnAbort };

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

const WANT_TO_READ_QUERY_BODY = JSON.stringify({
  statements: [{ field: 21, comparison: 5, value: '3' }],
  combination: 0,
  sortOptions: { sortField: 1, isAscending: true },
  limitTo: 0,
});

function buildWantToReadQueryBody(bookLibraryIds?: readonly number[]): string {
  if (!bookLibraryIds) return WANT_TO_READ_QUERY_BODY;
  return JSON.stringify({
    statements: [
      { field: 19, comparison: 5, value: bookLibraryIds.join(',') },
      { field: 21, comparison: 5, value: '3' },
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

interface PaginatedPageResult<T> {
  page: T[];
  rawPageLength: number;
  totalPages: number | null;
}

interface PaginatedFetchLabels {
  singular: string;
  plural: string;
}

const SERIES_PAGINATION_LABELS: PaginatedFetchLabels = {
  singular: 'series',
  plural: 'series',
};

const READING_LIST_PAGINATION_LABELS: PaginatedFetchLabels = {
  singular: 'reading list',
  plural: 'reading lists',
};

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

function parsePaginationTotalPages(
  rawHeader: string | null,
  labels: PaginatedFetchLabels = SERIES_PAGINATION_LABELS,
): number | null {
  if (!rawHeader) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeader);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isInteger(parsed.totalPages)) return null;
  if (parsed.totalPages > MAX_SERIES_PAGES) {
    throw new KavitaError(`Kavita returned too many ${labels.singular} pages.`, 'invalid-response');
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
  /** Allows empty HTTP 200 bodies on void write endpoints such as Want to Read. */
  readonly allowEmptyResponse?: boolean;
}

export class KavitaClient {
  private lastBookLibraries: KavitaLibrary[] | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly beforeNativeRequest?:
      ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
  ) {}

  async getBookLibraries(signal?: AbortSignal): Promise<KavitaLibrary[]> {
    const options = signal ? { signal } : {};
    const payload = await this.request<unknown>('/api/Library/libraries', options);
    const libraries = normalizePayload('/api/Library/libraries', () => normalizeLibraries(payload));
    const bookLibraries = libraries.filter(
      (library) => library.type === BOOK_LIBRARY_TYPE || library.type === LIGHT_NOVEL_LIBRARY_TYPE,
    );
    this.lastBookLibraries = [...bookLibraries];
    return bookLibraries;
  }

  getLastBookLibraries(): KavitaLibrary[] | null {
    return this.lastBookLibraries ? [...this.lastBookLibraries] : null;
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectedServer> {
    const options = signal ? { signal } : {};
    const [bookLibraries, health] = await Promise.all([
      this.getBookLibraries(signal),
      this.request<unknown>('/api/Health', options).catch(() => null),
    ]);
    if (signal?.aborted) throw abortError();
    const version =
      typeof health === 'string' && health.trim().toLowerCase() === 'ok'
        ? ((await this.getAccountIdentity(signal))?.kavitaVersion ?? null)
        : readHealthVersion(health);
    if (signal?.aborted) throw abortError();
    return {
      version,
      bookLibraries,
    };
  }

  async getAccountIdentity(signal?: AbortSignal): Promise<KavitaAccountIdentity | null> {
    if (signal?.aborted) throw abortError();
    try {
      const { data } = await this.requestWithHeaders<unknown>(
        '/api/Account/refresh-account',
        signal ? { signal } : {},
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
    const bookLibraries = await this.getBookLibraries(signal);
    const bookLibraryIds = bookLibraries.map((library) => library.id);
    if (bookLibraryIds.length === 0) return [];
    if (signal?.aborted) throw abortError();
    const allowedLibraryIds = new Set(bookLibraryIds);
    const queryBody = buildSeriesQueryBody(bookLibraryIds);

    // /api/Series/v2 uses POST for its filter payload, not a server mutation.
    return this.fetchPaginatedSeries(
      '/api/Series/v2',
      (pageNumber) => `/api/Series/v2?PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      {
        method: 'POST',
        settleOnAbort: true,
        body: queryBody,
      },
      allowedLibraryIds,
      signal,
    );
  }

  async getWantToReadSeriesIds(
    signal?: AbortSignal,
    bookLibraryIds?: readonly number[],
  ): Promise<number[]> {
    const effectiveIds = bookLibraryIds ?? this.lastBookLibraries?.map((library) => library.id);
    if (effectiveIds && effectiveIds.length === 0) return [];
    const allowedLibraryIds = effectiveIds ? new Set(effectiveIds) : undefined;
    // /api/want-to-read/v2 uses POST for its filter payload, not a server mutation.
    const series = await this.fetchPaginatedSeries(
      '/api/want-to-read/v2',
      (pageNumber) => `/api/want-to-read/v2?PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      {
        method: 'POST',
        settleOnAbort: true,
        body: buildWantToReadQueryBody(effectiveIds),
      },
      allowedLibraryIds,
      signal,
    );
    return series.map((item) => item.id);
  }

  private async postWantToReadSeries(
    action: 'add-series' | 'remove-series',
    seriesId: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request(`/api/want-to-read/${action}`, {
      method: 'POST',
      body: JSON.stringify({ seriesIds: [seriesId] }),
      allowEmptyResponse: true,
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Adds a series to Kavita's Want to Read shelf. Uses write-safe abort handling
   * so already-dispatched write hops settle rather than cancelling mid-flight.
   */
  addSeriesToWantToRead(seriesId: number, signal?: AbortSignal): Promise<void> {
    return this.postWantToReadSeries('add-series', seriesId, signal);
  }

  /**
   * Removes a series from Kavita's Want to Read shelf. Uses write-safe abort
   * handling so already-dispatched write hops settle rather than cancelling mid-flight.
   */
  removeSeriesFromWantToRead(seriesId: number, signal?: AbortSignal): Promise<void> {
    return this.postWantToReadSeries('remove-series', seriesId, signal);
  }

  async getReadingLists(signal?: AbortSignal): Promise<KavitaReadingList[]> {
    // /api/ReadingList/lists uses POST for pagination, not a server mutation.
    return this.fetchPaginated(
      '/api/ReadingList/lists',
      (pageNumber) =>
        `/api/ReadingList/lists?includePromoted=true&sortByLastModified=false&PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      {
        method: 'POST',
        settleOnAbort: true,
        body: '{}',
      },
      (payload) => normalizeReadingLists(payload),
      READING_LIST_PAGINATION_LABELS,
      signal,
    );
  }

  async getReadingListItems(
    readingListId: number,
    signal?: AbortSignal,
  ): Promise<KavitaReadingListItem[]> {
    const payload = await this.request<unknown>(
      `/api/ReadingList/items?readingListId=${readingListId}`,
      signal ? { signal } : {},
    );
    return normalizePayload(
      '/api/ReadingList/items',
      () => normalizeReadingListItems(payload),
      `readingList[${readingListId}]`,
    );
  }

  /** The signed-in user's own series reviews (the text behind their series ratings). */
  async getUserSeriesReviews(userId: number, signal?: AbortSignal): Promise<KavitaUserReview[]> {
    if (!isInteger(userId, 1)) return [];
    const payload = await this.request<unknown>(
      `/api/Review/all?userId=${userId}`,
      signal ? { signal } : {},
    );
    return normalizePayload('/api/Review/all', () => normalizeUserReviews(payload));
  }

  async getCollections(signal?: AbortSignal): Promise<KavitaCollection[]> {
    const payload = await this.request<unknown>(
      '/api/Collection?ownedOnly=false',
      signal ? { signal } : {},
    );
    return normalizePayload('/api/Collection', () => normalizeCollections(payload));
  }

  async getCollectionSeriesIds(
    collectionId: number,
    signal?: AbortSignal,
    bookLibraryIds?: readonly number[],
  ): Promise<number[]> {
    const effectiveIds = bookLibraryIds ?? this.lastBookLibraries?.map((library) => library.id);
    if (effectiveIds && effectiveIds.length === 0) return [];
    const allowedLibraryIds = effectiveIds ? new Set(effectiveIds) : undefined;
    const series = await this.fetchPaginatedSeries(
      '/api/Series/series-by-collection',
      (pageNumber) =>
        `/api/Series/series-by-collection?collectionId=${collectionId}&PageNumber=${pageNumber}&PageSize=${SERIES_PAGE_SIZE}`,
      {},
      allowedLibraryIds,
      signal,
    );
    return series.map((item) => item.id);
  }

  private async fetchPaginatedSeries(
    endpoint: string,
    buildPath: (pageNumber: number) => string,
    baseOptions: ClientRequestInit,
    allowedLibraryIds?: ReadonlySet<number>,
    signal?: AbortSignal,
  ): Promise<KavitaSeries[]> {
    return this.fetchPaginated(
      endpoint,
      buildPath,
      baseOptions,
      (payload) => normalizeSeriesPage(payload, allowedLibraryIds, endpoint),
      SERIES_PAGINATION_LABELS,
      signal,
    );
  }

  private async fetchPaginated<T extends { id: number }>(
    endpoint: string,
    buildPath: (pageNumber: number) => string,
    baseOptions: ClientRequestInit,
    parseItems: (payload: unknown) => T[],
    labels: PaginatedFetchLabels,
    signal?: AbortSignal,
  ): Promise<T[]> {
    if (signal?.aborted) throw abortError();
    const items: T[] = [];
    const seenIds = new Set<number>();

    const appendPage = (page: T[]): void => {
      const pageIds = new Set<number>();
      for (const item of page) {
        if (pageIds.has(item.id) || seenIds.has(item.id)) {
          throw new KavitaError(
            `Kavita returned a repeated ${labels.singular} page.`,
            'invalid-response',
          );
        }
        pageIds.add(item.id);
        seenIds.add(item.id);
      }
      items.push(...page);
      if (items.length > MAX_SERIES_RESULTS) {
        throw new KavitaError(`Kavita returned too many ${labels.plural}.`, 'invalid-response');
      }
    };

    const firstPage = await this.fetchPaginatedPage(
      endpoint,
      buildPath,
      baseOptions,
      1,
      parseItems,
      labels,
      signal,
    );
    appendPage(firstPage.page);
    if (
      firstPage.totalPages !== null
        ? firstPage.totalPages <= 1
        : firstPage.rawPageLength < SERIES_PAGE_SIZE
    ) {
      return items;
    }

    let nextSequentialPage = 2;
    let advertisedTotalPages = firstPage.totalPages;
    if (firstPage.totalPages !== null && firstPage.totalPages > 1) {
      const initialTotalPages = firstPage.totalPages;
      const pages = new Array<PaginatedPageResult<T>>(initialTotalPages);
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
                pages[pageNumber - 1] = await this.fetchPaginatedPage(
                  endpoint,
                  buildPath,
                  baseOptions,
                  pageNumber,
                  parseItems,
                  labels,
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
          throw new KavitaError(
            `Kavita returned an incomplete ${labels.singular} page.`,
            'invalid-response',
          );
        }
        appendPage(result.page);
        if (result.totalPages !== null && result.totalPages > maxTotalPages) {
          maxTotalPages = result.totalPages;
        }
      }

      const lastPage = pages[initialTotalPages - 1];
      if (!lastPage) return items;
      const needsTrailingPages =
        maxTotalPages > initialTotalPages ||
        (lastPage.totalPages === null && lastPage.rawPageLength === SERIES_PAGE_SIZE);
      if (!needsTrailingPages) return items;
      nextSequentialPage = initialTotalPages + 1;
      advertisedTotalPages = maxTotalPages;
    }

    for (let pageNumber = nextSequentialPage; pageNumber <= MAX_SERIES_PAGES; pageNumber += 1) {
      const trailingPage = await this.fetchPaginatedPage(
        endpoint,
        buildPath,
        baseOptions,
        pageNumber,
        parseItems,
        labels,
        signal,
      );
      appendPage(trailingPage.page);
      if (trailingPage.totalPages !== null) {
        advertisedTotalPages = trailingPage.totalPages;
        if (pageNumber >= trailingPage.totalPages) {
          return items;
        }
        continue;
      }
      if (
        trailingPage.rawPageLength < SERIES_PAGE_SIZE &&
        (advertisedTotalPages === null ||
          pageNumber >= advertisedTotalPages ||
          trailingPage.rawPageLength === 0)
      ) {
        return items;
      }
    }
    throw new KavitaError(`Kavita returned too many ${labels.singular} pages.`, 'invalid-response');
  }

  private async fetchPaginatedPage<T>(
    endpoint: string,
    buildPath: (pageNumber: number) => string,
    baseOptions: ClientRequestInit,
    pageNumber: number,
    parseItems: (payload: unknown) => T[],
    labels: PaginatedFetchLabels,
    signal?: AbortSignal,
  ): Promise<PaginatedPageResult<T>> {
    if (signal?.aborted) throw abortError();
    const options: ClientRequestInit = { ...baseOptions };
    if (signal) options.signal = signal;
    const { data: payload, getHeader } = await this.requestWithHeaders<unknown>(
      buildPath(pageNumber),
      options,
    );
    const page = normalizePayload(endpoint, () => parseItems(payload));
    const rawPageLength = (payload as unknown[]).length;
    if (rawPageLength > SERIES_PAGE_SIZE) {
      throw new KavitaError(
        `Kavita returned an oversized ${labels.singular} page.`,
        'invalid-response',
      );
    }
    const totalPages = parsePaginationTotalPages(getHeader('Pagination'), labels);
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

  async getSeriesMetadata(seriesId: number, signal?: AbortSignal): Promise<KavitaSeriesMetadata> {
    const metadata = await this.request<unknown>(
      `/api/Series/metadata?seriesId=${seriesId}`,
      signal ? { signal } : {},
    );
    return normalizePayload(
      '/api/Series/metadata',
      () => normalizeSeriesMetadata(metadata),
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
    return this.fetchCoverUrls(this.coverUrls(target), signal);
  }

  private async fetchCoverUrls(urls: readonly string[], signal?: AbortSignal): Promise<Blob> {
    if (!this.apiKey.trim()) {
      throw new KavitaError('Enter a Kavita auth key.', 'authentication');
    }
    if (urls.length === 0) {
      throw new KavitaError('Kavita returned an error (404).', 'server', 404);
    }
    return this.withBrowserTimeout(signal, async (combined) => {
      if (combined.aborted) throw abortError();
      for (let index = 0; index < urls.length; index += 1) {
        if (combined.aborted) throw abortError();
        const response = await settleOnAbort(
          this.browserFetchWithRedirects(
            urls[index]!,
            {
              signal: combined,
            },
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
  async saveProgress(progress: KavitaProgress, signal?: AbortSignal): Promise<void> {
    const options: RequestInit = {
      method: 'POST',
      body: JSON.stringify(progress),
    };
    if (signal) options.signal = signal;
    await this.request('/api/Reader/progress', options);
  }

  private async request<T>(path: string, init: ClientRequestInit = {}): Promise<T> {
    const { data } = await this.requestWithHeaders<T>(path, init);
    return data;
  }

  private async requestWithHeaders<T>(
    path: string,
    init: ClientRequestInit = {},
    recordErrors = true,
  ): Promise<KavitaResponse<T>> {
    if (!this.apiKey.trim()) {
      throw new KavitaError('Enter a Kavita auth key.', 'authentication');
    }
    if (Capacitor.isNativePlatform()) return this.nativeRequest<T>(path, init, recordErrors);
    const method = init.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const { settleOnAbort, allowEmptyResponse, ...fetchInit } = init;
    const canSettleInFlight = settleOnAbort ?? (upperMethod === 'GET' || upperMethod === 'HEAD');
    const callerSignal = fetchInit.signal;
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
            callerSignal,
            (inFlight) => {
              hopInFlight = inFlight;
            },
          );

          const getHeader = (name: string): string | null => response.headers.get(name);
          this.assertStatus(response.status, recordErrors ? path : undefined);
          if (response.status === 204 || getHeader('content-length') === '0') {
            return { data: undefined as T, getHeader };
          }
          const data = await this.parseJsonPayload<T>(
            path,
            async () => {
              if (path === '/api/Health' && getHeader('content-type')?.startsWith('text/plain')) {
                const body = await response.text();
                return (body.trim().toLowerCase() === 'ok' ? body : JSON.parse(body)) as T;
              }
              if (allowEmptyResponse) {
                const body = await response.text();
                return (body.trim() ? JSON.parse(body) : undefined) as T;
              }
              return (await response.json()) as T;
            },
            {
              recordErrors,
              callerSignal: canSettleInFlight ? callerSignal : undefined,
              timeoutSignal,
            },
          );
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
    recordErrors = true,
  ): Promise<KavitaResponse<T>> {
    if (init.signal?.aborted) throw abortError();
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
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          notifyNativeWebViewOffline();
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
          const connected = await settleOnAbort(isNativeNetworkConnected(), init.signal);
          if (init.signal?.aborted) throw abortError();
          if (!connected) {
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
          notifyNativeWebViewOffline();
          throw new KavitaError(
            'Kavita could not be reached while offline.',
            'network',
            undefined,
            true,
          );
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
        hopInFlight = true;
        const pendingHop = CapacitorHttp.request({
          ...options,
          url: redirects.currentUrl,
          headers: {
            ...baseHeaders,
            'x-api-key': this.apiKey,
          },
        });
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
      this.assertStatus(response.status, recordErrors ? path : undefined);
      const headers = response.headers ?? {};
      const getHeader = (name: string): string | null => nativeHeader(headers, name);
      if (typeof response.data === 'string') {
        if (!response.data.trim()) return { data: undefined as T, getHeader };
        if (path === '/api/Health' && response.data.trim().toLowerCase() === 'ok') {
          return { data: response.data as T, getHeader };
        }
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
    callerSignal: AbortSignal | null | undefined = init.signal,
    onHopStateChange?: (inFlight: boolean) => void,
  ): Promise<Response> {
    const redirects = createRedirectState(url, new URL(this.baseUrl).origin, init.method ?? 'GET');
    while (true) {
      onHopStateChange?.(false);
      this.assertBrowserTransportActive(callerSignal);
      this.assertBrowserTransportActive(init.signal);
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
          throw new KavitaError('No network connection.', 'network', undefined, true);
        }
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
