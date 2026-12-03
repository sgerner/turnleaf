// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from 'vitest';
import { CapacitorHttp } from '@capacitor/core';
import { Network, type ConnectionStatus } from '@capacitor/network';
import { KavitaClient, KavitaError, settleOnAbort } from './client';
import { mapSeriesToBooks } from './mapper';
import { recordTransportDisconnect } from './reachability';
import { redirectTarget } from './redirects';
import { readHealthVersion } from './validation';
import {
  getBooks,
  getPendingSync,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
} from '../database/database';
import { clearDiagnostics, exportDiagnostics, getDiagnosticCount } from '../diagnostics/log';
import {
  getCredentialState,
  markCredentialMissing,
  markCredentialUnreadable,
  resetCredentialState,
  saveApiKey,
  syncLoadedCredential,
} from '../native/credentials';
import {
  NATIVE_NETWORK_SETTLE_DELAY_MS,
  getSettledNativeTransportGeneration,
  isNativeNetworkConnected,
  normalizeNativeNetworkStatus,
  probeNativeNetworkStatus,
  requestNativeNetworkSettle,
  resetNativeNetworkTracker,
  subscribeNativeNetworkTransitions,
  type NativeNetworkSnapshot,
} from '../native/network';

const capacitorRuntime = vi.hoisted(() => ({ native: false, connected: true }));
const networkListeners = vi.hoisted(
  () =>
    new Set<
      (status: {
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
      }) => void
    >(),
);

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => capacitorRuntime.native,
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: vi.fn(),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: capacitorRuntime.connected,
      connectionType: capacitorRuntime.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: {
          connected: boolean;
          connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
        }) => void,
      ) => {
        if (event === 'networkStatusChange') networkListeners.add(listener);
        return {
          remove: async () => {
            networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

beforeEach(() => {
  clearDiagnostics();
  resetCredentialState();
  resetNativeNetworkTracker();
  networkListeners.clear();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  capacitorRuntime.native = false;
  capacitorRuntime.connected = true;
  vi.mocked(CapacitorHttp.get).mockReset();
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(Network.getStatus).mockReset();
  vi.mocked(Network.getStatus).mockImplementation(async () => ({
    connected: capacitorRuntime.connected,
    connectionType: capacitorRuntime.connected ? 'wifi' : 'none',
  }));
  vi.mocked(Network.addListener).mockReset();
  vi.mocked(Network.addListener).mockImplementation(
    async (
      event: string,
      listener: (status: {
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
      }) => void,
    ) => {
      if (event === 'networkStatusChange') networkListeners.add(listener);
      return {
        remove: async () => {
          networkListeners.delete(listener);
        },
      };
    },
  );
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () =>
        url.includes('/api/Library/libraries') ? [{ id: 1, name: 'Books', type: 2 }] : [],
      blob: async () => new Blob(),
    };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
});

it('builds cover URLs without putting the api key in the query string', () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');
  expect(client.coverUrl(4)).toBe('https://books.example.com/api/Image/series-cover?seriesId=4');
  expect(client.coverUrl(4, 'r1')).toBe(
    'https://books.example.com/api/Image/series-cover?seriesId=4&rev=r1',
  );
  expect(client.volumeCoverUrl(188, 'r1')).toBe(
    'https://books.example.com/api/Image/volume-cover?volumeId=188&rev=r1',
  );
  expect(client.chapterCoverUrl(1406, 'r1')).toBe(
    'https://books.example.com/api/Image/chapter-cover?chapterId=1406&rev=r1',
  );
});

it('builds ordered per-book cover candidates and skips zero volumeId or hasCoverImage === false', () => {
  const client = new KavitaClient('https://books.example.com/kavita', 'abc123');

  expect(client.coverUrls('s82-v188-c1406.cvs--rev9')).toEqual([
    'https://books.example.com/kavita/api/Image/chapter-cover?chapterId=1406&rev=rev9',
    'https://books.example.com/kavita/api/Image/volume-cover?volumeId=188&rev=rev9',
    'https://books.example.com/kavita/api/Image/series-cover?seriesId=82&rev=rev9',
  ]);
  expect(
    client.coverUrls({
      seriesId: 82,
      volumeId: 0,
      chapterId: 1406,
      chapterHasCoverImage: false,
      rev: 'rev2',
    }),
  ).toEqual(['https://books.example.com/kavita/api/Image/series-cover?seriesId=82&rev=rev2']);
  expect(client.coverUrls('s82-v188-c1406.none--rev3')).toEqual([]);
});

it('falls back across chapter, volume, and series cover routes on HTTP 404', async () => {
  const expectedBlob = new Blob(['series-cover-bytes'], { type: 'image/png' });
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: { get: () => null },
    })
    .mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: { get: () => null },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => expectedBlob,
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const client = new KavitaClient('https://books.example.com', 'abc123');
  const cover = await client.getCover('s82-v188-c1406.cvs--rev4');

  expect(cover).toBe(expectedBlob);
  expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
    'https://books.example.com/api/Image/chapter-cover?chapterId=1406&rev=rev4',
    'https://books.example.com/api/Image/volume-cover?volumeId=188&rev=rev4',
    'https://books.example.com/api/Image/series-cover?seriesId=82&rev=rev4',
  ]);
});

it.each([401, 403])(
  'stops cover fallback immediately on HTTP %s authentication failure',
  async (status) => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status,
      headers: { get: () => null },
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const client = new KavitaClient('https://books.example.com', 'abc123');
    await expect(client.getCover('s82-v188-c1406.cvs--rev4')).rejects.toMatchObject({
      kind: 'authentication',
      status,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

it('follows same-origin cover redirects that preserve the rev cache-buster query', async () => {
  const expectedBlob = new Blob(['volume-cover'], { type: 'image/webp' });
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: { get: () => null },
    })
    .mockResolvedValueOnce({
      ok: false,
      status: 302,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location'
            ? '/api/Image/volume-cover/?volumeId=188&rev=rev5'
            : null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      blob: async () => expectedBlob,
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const cover = await new KavitaClient('https://books.example.com', 'abc123').getCover(
    's82-v188-c1406.cvs--rev5',
  );
  expect(cover).toBe(expectedBlob);
  expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
    'https://books.example.com/api/Image/chapter-cover?chapterId=1406&rev=rev5',
    'https://books.example.com/api/Image/volume-cover?volumeId=188&rev=rev5',
    'https://books.example.com/api/Image/volume-cover/?volumeId=188&rev=rev5',
  ]);
});

it('builds download URLs without putting the api key in the query string', () => {
  const client = new KavitaClient('https://books.example.com', 'key with spaces');
  expect(client.downloadUrl(42)).toBe(
    'https://books.example.com/api/Download/chapter?chapterId=42',
  );
});

it('loads covers with the api key header', async () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');

  const cover = await client.getCover(4);

  expect(cover).toBeInstanceOf(Blob);
  expect(fetch).toHaveBeenCalledWith(
    'https://books.example.com/api/Image/series-cover?seriesId=4',
    expect.objectContaining({
      redirect: 'manual',
      headers: expect.objectContaining({
        'x-api-key': 'abc123',
      }),
    }),
  );
});

it('does not duplicate cover loading on native platforms where covers stream via FileTransfer', async () => {
  capacitorRuntime.native = true;
  const client = new KavitaClient('https://books.example.com', 'abc123');

  await expect(client.getCover(4)).rejects.toThrow('cacheCover');
  expect(CapacitorHttp.get).not.toHaveBeenCalled();
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('resolves Book and Light Novel libraries first and posts And filter statements for Libraries, Formats, and CollapseSeriesRelationships', async () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');

  await client.getBookSeries();

  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    'https://books.example.com/api/Library/libraries',
    expect.objectContaining({
      redirect: 'manual',
      headers: expect.objectContaining({
        'x-api-key': 'abc123',
      }),
    }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    'https://books.example.com/api/Series/v2?PageNumber=1&PageSize=500',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        statements: [
          { field: 19, comparison: 5, value: '1' },
          { field: 21, comparison: 5, value: '3' },
          { field: 34, comparison: 0, value: 'false' },
        ],
        combination: 1,
        sortOptions: { sortField: 1, isAscending: true },
        limitTo: 0,
      }),
      redirect: 'manual',
      headers: expect.objectContaining({
        'x-api-key': 'abc123',
      }),
    }),
  );
});

it('does not start a series request after the caller has already aborted', async () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');
  const controller = new AbortController();
  controller.abort();

  await expect(client.getBookSeries(controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not record a network diagnostic when a caller aborts an in-flight read', async () => {
  let requestSignal: AbortSignal | undefined;
  const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
    requestSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      requestSignal?.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true },
      );
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const controller = new AbortController();
  const pending = new KavitaClient('https://books.example.com', 'abc123').getSeriesDetail(
    4,
    controller.signal,
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

  controller.abort();

  await expect(pending).rejects.toMatchObject({ kind: 'network' });
  expect(requestSignal?.aborted).toBe(true);
  expect(getDiagnosticCount()).toBe(0);
});

it('does not record a native network diagnostic when a caller aborts a paginated series request', async () => {
  capacitorRuntime.native = true;
  const controller = new AbortController();
  let rejectPage!: (cause: unknown) => void;
  vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
    if (options.url.includes('/api/Library/libraries')) {
      return {
        status: 200,
        headers: {},
        url: options.url,
        data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
      };
    }
    return new Promise((_resolve, reject) => {
      rejectPage = reject;
    });
  });

  const pending = new KavitaClient('https://books.example.com', 'abc123').getBookSeries(
    controller.signal,
  );
  await vi.waitFor(() => expect(CapacitorHttp.request).toHaveBeenCalledTimes(2));

  controller.abort();
  rejectPage(new Error('socket closed'));

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(getDiagnosticCount()).toBe(0);
});

it('follows same-origin GET redirects', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 302,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? '/api/Series/series-detail/?seriesId=4' : null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      json: async () => ({ chapters: [], specials: [], volumes: [], storylineChapters: [] }),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await new KavitaClient('https://books.example.com', 'abc123').getSeriesDetail(4);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
    redirect: 'manual',
    headers: { 'x-api-key': 'abc123' },
  });
  expect(fetchMock.mock.calls[1]?.[0]).toBe(
    'https://books.example.com/api/Series/series-detail/?seriesId=4',
  );
  expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
    headers: { 'x-api-key': 'abc123' },
  });
});

it('follows same-origin POST redirects only when they preserve the method', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    })
    .mockResolvedValueOnce({
      ok: false,
      status: 307,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? '/api/Series/v2/?PageNumber=1&PageSize=500' : null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      json: async () => [],
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
    method: 'POST',
    redirect: 'manual',
    headers: { 'x-api-key': 'abc123' },
  });
});

it('rejects cross-origin redirects before sending the auth key to the new origin', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 307,
    type: 'basic',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'location' ? 'https://other.example.com/api/Series/v2' : null,
    },
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toThrow('Kavita redirected to a different server');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects HTTPS-to-HTTP downgrade redirects before sending the auth key over HTTP', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 307,
    type: 'basic',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'location' ? 'http://books.example.com/api/Series/v2' : null,
    },
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toThrow('redirected from HTTPS to insecure HTTP');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects POST redirects that would change the request method', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: false,
      status: 302,
      type: 'basic',
      headers: {
        get: (name: string) => (name.toLowerCase() === 'location' ? '/api/Series/v2/' : null),
      },
    } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toThrow('redirected a POST request');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('explains browser redirects whose destination cannot be inspected safely', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 0,
    type: 'opaqueredirect',
    headers: { get: () => null },
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toThrow('browser could not safely verify the destination');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('follows native same-origin redirects with redirects disabled on each request', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
      url: '',
    })
    .mockResolvedValueOnce({
      status: 307,
      headers: { Location: '/api/Series/v2/?PageNumber=1&PageSize=500' },
      data: '',
      url: '',
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: '[]',
      url: '',
    });

  await new KavitaClient('https://books.example.com/kavita', 'abc123').getBookSeries();

  expect(CapacitorHttp.request).toHaveBeenCalledTimes(3);
  expect(vi.mocked(CapacitorHttp.request).mock.calls[1]?.[0]).toMatchObject({
    url: 'https://books.example.com/kavita/api/Series/v2?PageNumber=1&PageSize=500',
    method: 'POST',
    data: {
      statements: [
        { field: 19, comparison: 5, value: '1' },
        { field: 21, comparison: 5, value: '3' },
        { field: 34, comparison: 0, value: 'false' },
      ],
      combination: 1,
      sortOptions: { sortField: 1, isAscending: true },
      limitTo: 0,
    },
    disableRedirects: true,
    headers: { 'x-api-key': 'abc123' },
  });
  expect(vi.mocked(CapacitorHttp.request).mock.calls[2]?.[0]).toMatchObject({
    url: 'https://books.example.com/api/Series/v2/?PageNumber=1&PageSize=500',
    disableRedirects: true,
  });
});

it('blocks native authenticated requests when the transport is offline', async () => {
  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus)
    .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' })
    .mockResolvedValueOnce({ connected: false, connectionType: 'none' });
  await Network.getStatus(); // Library's earlier availability check sees the transient reconnect.

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'network',
  });

  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('blocks native requests when WebView is offline despite a stale connected plugin status', async () => {
  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus).mockResolvedValue({ connected: true, connectionType: 'wifi' });
  await Network.getStatus(); // Library's earlier availability check sees the connected status.
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'network',
  });

  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('allows native authenticated requests on unvalidated local Wi-Fi when transport is active', async () => {
  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus).mockResolvedValue({ connected: false, connectionType: 'wifi' });
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    data: '[]',
    url: '',
  });

  await expect(
    new KavitaClient('http://192.168.1.20:5000', 'abc123').getBookSeries(),
  ).resolves.toEqual([]);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
});

it('preserves a Kavita base path in URLs used for covers and downloads', () => {
  const client = new KavitaClient('https://books.example.com/kavita/', 'abc123');

  expect(client.coverUrl(4)).toBe(
    'https://books.example.com/kavita/api/Image/series-cover?seriesId=4',
  );
  expect(client.chapterCoverUrl(4)).toBe(
    'https://books.example.com/kavita/api/Image/chapter-cover?chapterId=4',
  );
  expect(client.downloadUrl(42)).toBe(
    'https://books.example.com/kavita/api/Download/chapter?chapterId=42',
  );
});

it('loads every series page for large libraries', async () => {
  const page = Array.from({ length: 500 }, (_, id) => ({
    id,
    name: `Book ${id}`,
    libraryId: 1,
    format: 3,
    pages: 1,
    pagesRead: 0,
    created: '2026-01-01',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: '',
  }));
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => page,
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ ...page[0], id: 500, name: 'Book 500' }],
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(series).toHaveLength(501);
  expect(fetchMock).toHaveBeenNthCalledWith(
    3,
    'https://books.example.com/api/Series/v2?PageNumber=2&PageSize=500',
    expect.objectContaining({ method: 'POST' }),
  );
});

it('rejects malformed series payloads at the response boundary', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ unexpected: true }),
    } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it('accepts nullable optional series metadata without relaxing required series data', async () => {
  const payload = [
    {
      id: 1,
      name: null,
      libraryId: 1,
      format: 3,
      pages: 12,
      pagesRead: 0,
      created: '2026-09-01',
      latestReadDate: '0001-01-01T00:00:00',
      coverImage: null,
    },
  ];
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payload,
    } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).resolves.toEqual(payload);
});

it('keeps missing series progress unknown instead of rejecting the library or inventing zero', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [
        {
          id: 1,
          name: null,
          libraryId: 1,
          format: 3,
          pages: 12,
          created: '2026-09-01',
          latestReadDate: '0001-01-01T00:00:00',
        },
      ],
    } as unknown as Response);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();
  expect(series).toHaveLength(1);
  expect(series[0]?.pagesRead).toBeUndefined();
});

it('accepts Kavita chapter fields that its DTO defines as nullable', async () => {
  const detail = {
    chapters: [
      {
        id: 5,
        title: 'Chapter',
        titleName: 'Chapter',
        volumeId: 4,
        pages: 10,
        pagesRead: 0,
        summary: '',
        format: null,
        files: [{ id: 5, bytes: 1000, extension: null, format: 3 }],
        writers: [],
      },
    ],
    specials: [],
    volumes: [],
    storylineChapters: [],
  };
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => detail,
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getSeriesDetail(4),
  ).resolves.toMatchObject({
    ...detail,
    chapters: [{ ...detail.chapters[0], format: 3, lastReadingProgressUtc: null }],
  });
});

it('rejects a repeated series across pagination pages', async () => {
  const page = Array.from({ length: 500 }, (_, id) => ({
    id,
    name: `Book ${id}`,
    libraryId: 1,
    format: 3,
    pages: 1,
    pagesRead: 0,
    created: '2026-01-01',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: '',
  }));
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => page,
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [page[0]],
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it.each([[[2, 4]], [[4]]])(
  'connects to supported EPUB library types %j',
  async (supportedTypes) => {
    const libraries = [...supportedTypes, 0, 1, 3, 5, 6].map((type, id) => ({
      id,
      name: `Library ${id}`,
      type,
    }));
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => libraries,
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ version: 'test' }),
      } as unknown as Response);

    const result = await new KavitaClient('https://books.example.com', 'abc123').testConnection();

    expect(result.bookLibraries.map((library) => library.type)).toEqual(supportedTypes);
  },
);

it('rejects malformed library elements without inventing a server connection', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => [{ id: 'not-an-id', name: 'Books', type: '2' }],
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').testConnection(),
  ).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it('rejects malformed series details before callers map them', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ chapters: [], volumes: 'not-an-array' }),
  } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getSeriesDetail(4),
  ).rejects.toMatchObject({ kind: 'invalid-response' });
});

it('classifies malformed JSON as an invalid response', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    } as unknown as Response);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'invalid-response',
    message: 'Kavita returned malformed JSON at /api/Series/v2.',
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).toContain(
    'validation endpoint=/api/Series/v2 detail=invalid-json',
  );
});

it('classifies native malformed JSON as an invalid response and ignores blank native bodies', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: '{not-json',
    });

  const client = new KavitaClient('https://books.example.com', 'abc123');
  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'invalid-response',
    message: 'Kavita returned malformed JSON at /api/Series/v2.',
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
    'validation endpoint=/api/Series/v2 detail=invalid-json',
  );

  clearDiagnostics();
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: '   ',
  });
  await expect(
    client.saveProgress({
      libraryId: 1,
      seriesId: 2,
      volumeId: 3,
      chapterId: 4,
      pageNum: 5,
    }),
  ).resolves.toBeUndefined();
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain('Events: 0');
});

it('falls back cleanly when /api/Health returns non-JSON on browser and native transports', async () => {
  const libraries = [{ id: 1, name: 'Books', type: 2 }];
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => libraries,
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('Ok');
      },
    } as unknown as Response);

  const client = new KavitaClient('https://books.example.com', 'abc123');
  await expect(client.testConnection()).resolves.toEqual({
    version: null,
    bookLibraries: libraries,
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).toContain('Events: 0');

  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify(libraries),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: 'Ok',
    });

  await expect(client.testConnection()).resolves.toEqual({
    version: null,
    bookLibraries: libraries,
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain('Events: 0');
});

it('reads string health versions and returns null for nullish, array, or non-string /api/Health payloads', async () => {
  expect(readHealthVersion({ version: '0.8.3' })).toBe('0.8.3');
  for (const invalid of [
    null,
    undefined,
    '0.8.3',
    ['0.8.3'],
    {},
    { version: null },
    { version: undefined },
    { version: 8 },
    { version: ['0.8.3'] },
  ]) {
    expect(readHealthVersion(invalid)).toBeNull();
  }

  const libraries = [{ id: 1, name: 'Books', type: 2 }];
  const client = new KavitaClient('https://books.example.com', 'abc123');
  for (const healthPayload of [null, ['0.8.3'], {}, { version: null }, { version: 42 }]) {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => libraries,
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => healthPayload,
      } as unknown as Response);

    await expect(client.testConnection()).resolves.toEqual({
      version: null,
      bookLibraries: libraries,
    });
  }
});

it('rejects malformed redirect base or destination URLs and protocol changes in redirectTarget', () => {
  expect(() =>
    redirectTarget(302, '/api/Series/v2', 'not-a-valid-url', 'https://books.example.com', 'GET'),
  ).toThrow(
    expect.objectContaining({
      kind: 'server',
      status: 302,
      message: 'Kavita returned an invalid redirect address.',
    }),
  );

  expect(() =>
    redirectTarget(
      307,
      'http://[::1',
      'https://books.example.com/api/Series/v2',
      'https://books.example.com',
      'POST',
    ),
  ).toThrow(
    expect.objectContaining({
      kind: 'server',
      status: 307,
      message: 'Kavita returned an invalid redirect address.',
    }),
  );

  expect(() =>
    redirectTarget(
      301,
      'https://books.example.com/api/Series/v2',
      'http://books.example.com/api/Series/v2',
      'http://books.example.com',
      'GET',
    ),
  ).toThrow(
    expect.objectContaining({
      kind: 'server',
      status: 301,
      message:
        'Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address.',
    }),
  );
});

it('aborts native requests before dispatch and across Network and CapacitorHttp awaits', async () => {
  capacitorRuntime.native = true;
  const client = new KavitaClient('https://books.example.com', 'abc123');

  const preAborted = new AbortController();
  preAborted.abort();
  await expect(client.getSeriesDetail(4, preAborted.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(Network.getStatus).not.toHaveBeenCalled();
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  const duringNetwork = new AbortController();
  vi.mocked(Network.getStatus).mockImplementationOnce(async () => {
    duringNetwork.abort();
    return { connected: true, connectionType: 'wifi' };
  });
  await expect(client.getSeriesDetail(4, duringNetwork.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  const duringHttp = new AbortController();
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    duringHttp.abort();
    return {
      status: 302,
      headers: { Location: '/api/Series/series-detail/?seriesId=4' },
      url: '',
      data: '',
    };
  });
  await expect(client.getSeriesDetail(4, duringHttp.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain('Events: 0');
});

it('distinguishes browser request timeouts from caller aborts and clears timers', async () => {
  vi.useFakeTimers();
  try {
    const abortableFetch = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    });
    vi.stubGlobal('fetch', abortableFetch as unknown as typeof fetch);

    const client = new KavitaClient('https://books.example.com', 'abc123');

    const timedOut = expect(client.getSeriesDetail(4)).rejects.toMatchObject({
      kind: 'network',
      message: 'Kavita did not respond in time.',
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await timedOut;
    expect(vi.getTimerCount()).toBe(0);

    const caller = new AbortController();
    const abortedByCaller = expect(client.getSeriesDetail(4, caller.signal)).rejects.toMatchObject({
      kind: 'network',
      message: 'Kavita could not be reached. Check the address and network.',
    });
    caller.abort();
    await abortedByCaller;
    expect(vi.getTimerCount()).toBe(0);

    const coverCaller = new AbortController();
    const abortedCover = expect(client.getCover(4, coverCaller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    coverCaller.abort();
    await abortedCover;
    expect(vi.getTimerCount()).toBe(0);

    const timedOutCover = expect(client.getCover(4)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await timedOutCover;
    expect(vi.getTimerCount()).toBe(0);

    let resolveJson: ((value: unknown) => void) | undefined;
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () =>
        new Promise((resolve) => {
          resolveJson = resolve;
        }),
    } as unknown as Response);
    const pendingSeries = client.getBookSeries();
    await Promise.resolve();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    resolveJson?.([]);
    await expect(pendingSeries).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('omits response diagnostics when getCover receives an error status while request and nativeRequest record them', async () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 404,
    headers: { get: () => null },
  } as unknown as Response);

  await expect(client.getCover(4)).rejects.toMatchObject({
    kind: 'server',
    status: 404,
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'web' })).toContain('Events: 0');

  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: { get: () => null },
    } as unknown as Response);
  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'authentication',
    status: 401,
  });

  capacitorRuntime.native = true;
  const nativeClient = new KavitaClient('https://books.example.com', 'native-key');
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 503,
    headers: {},
    url: '',
    data: '',
  });
  await expect(nativeClient.getSeriesDetail(4)).rejects.toMatchObject({
    kind: 'server',
    status: 503,
  });

  const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
  expect(log).toContain('response endpoint=/api/Series/v2 status=401');
  expect(log).toContain('response endpoint=/api/Series/series-detail status=503');
});

it('retries a transient 5xx progress read once', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 500,
      headers: { get: () => null },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 7,
        pageNum: 9,
      }),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const progress = await new KavitaClient('https://books.example.com', 'abc123').getProgress(7);

  expect(progress.pageNum).toBe(9);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('does not retry a progress read that returns not found', async () => {
  const fetchMock = vi.fn(async () => ({
    ok: false,
    status: 404,
    headers: { get: () => null },
  }));
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getProgress(7),
  ).rejects.toMatchObject({
    kind: 'server',
    status: 404,
  });

  expect(fetchMock).toHaveBeenCalledOnce();
});

it('normalizes native HTTP JSON strings and exposes field diagnostics without server secrets', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify([{ id: '1', name: 'Books', type: '2' }]),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify([
        {
          id: '12',
          libraryId: '1',
          format: 3,
          name: null,
          pages: null,
          pagesRead: null,
          latestReadDate: null,
        },
      ]),
    });
  const client = new KavitaClient('http://private.example:5000', 'private-api-key');
  await expect(client.getBookSeries()).resolves.toMatchObject([{ id: 12, pages: 0 }]);
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: JSON.stringify({
      chapters: [
        { id: 'secret-book-title', volumeId: 1, format: 3, files: [{ id: 4, format: 3 }] },
      ],
    }),
  });
  await expect(client.getSeriesDetail(12)).rejects.toThrow(
    '$.chapters[0].id: expected integer, received string',
  );
  const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
  expect(log).not.toContain('status=200');
  expect(log).toContain('path=series[12].chapters[0].id');
  expect(log).toContain('actual=string');
  expect(log).not.toContain('private.example');
  expect(log).not.toContain('private-api-key');
  expect(log).not.toContain('secret-book-title');
});

it('uses the raw page length to continue pagination after excluding unrelated media', async () => {
  const mixed: Record<string, unknown>[] = Array.from({ length: 499 }, () => ({ format: 0 }));
  mixed.push({ id: 1, libraryId: 1, format: 3 });
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => mixed,
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 2, libraryId: 1, format: 3 }],
    } as unknown as Response);
  const series = await new KavitaClient('http://books.example', 'key').getBookSeries();
  expect(series.map((item) => item.id)).toEqual([1, 2]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('rejects duplicate EPUB IDs within a single page before reconciliation', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [
        { id: 1, libraryId: 1, format: 3 },
        { id: 1, libraryId: 1, format: 3 },
      ],
    } as unknown as Response);
  await expect(new KavitaClient('http://books.example', 'key').getBookSeries()).rejects.toThrow(
    'repeated series page',
  );
});

it('returns no series without posting to /api/Series/v2 when zero Book or Light Novel libraries exist', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => [
      { id: 10, name: 'Manga', type: 0 },
      { id: 11, name: 'Comics', type: 1 },
      { id: 12, name: 'Images', type: 3 },
    ],
  } as unknown as Response);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(series).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('excludes Manga EPUBs even when a server ignores the Libraries filter statement', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [
        { id: 2, name: 'Books', type: 2 },
        { id: 4, name: 'Light Novels', type: 4 },
        { id: 9, name: 'Manga', type: 0 },
      ],
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [
        { id: 101, name: 'Book One', libraryId: 2, format: 3, pages: 120 },
        { id: 102, name: 'LN One', libraryId: 4, format: 3, pages: 200 },
        { id: 103, name: 'Manga EPUB', libraryId: 9, format: 3, pages: 180 },
      ],
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(series.map((item) => item.id)).toEqual([101, 102]);
  expect(fetchMock).toHaveBeenNthCalledWith(
    2,
    'https://books.example.com/api/Series/v2?PageNumber=1&PageSize=500',
    expect.objectContaining({
      body: JSON.stringify({
        statements: [
          { field: 19, comparison: 5, value: '2,4' },
          { field: 21, comparison: 5, value: '3' },
          { field: 34, comparison: 0, value: 'false' },
        ],
        combination: 1,
        sortOptions: { sortField: 1, isAscending: true },
        limitTo: 0,
      }),
    }),
  );
});

it('never sends empty or whitespace x-api-key headers on browser or native requests', async () => {
  const browserClient = new KavitaClient('https://books.example.com', '   ');
  expect(browserClient.canSendRequests()).toBe(false);
  await expect(browserClient.getBookSeries()).rejects.toThrow(KavitaError);
  await expect(browserClient.getCover(4)).rejects.toThrow('Enter a Kavita auth key.');
  expect(fetch).not.toHaveBeenCalled();

  capacitorRuntime.native = true;
  const nativeClient = new KavitaClient('https://books.example.com', '');
  await expect(nativeClient.getProgress(1)).rejects.toThrow('Enter a Kavita auth key.');
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
});

it('trips the central credential breaker on 401 and 403 and blocks follow-up requests', async () => {
  const loaded = syncLoadedCredential('stale-key', 'server_primary_api_key');
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 401,
    headers: { get: () => null },
  } as unknown as Response);

  const client = new KavitaClient('https://books.example.com', 'stale-key', {
    credentialEpoch: loaded.epoch,
  });
  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'authentication',
    status: 401,
  });
  expect(getCredentialState()).toEqual({
    status: 'rejected',
    epoch: loaded.epoch,
    statusCode: 401,
  });

  const secondClient = new KavitaClient('https://books.example.com', 'stale-key', {
    credentialEpoch: loaded.epoch,
  });
  expect(secondClient.canSendRequests()).toBe(false);
  await expect(secondClient.getCover(4)).rejects.toMatchObject({
    kind: 'authentication',
    status: 401,
  });
  await expect(secondClient.getProgress(1)).rejects.toMatchObject({
    kind: 'authentication',
    status: 401,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('ignores a late 401 from an older client epoch after a replacement key is saved', async () => {
  const stale = syncLoadedCredential('stale-key', 'server_primary_api_key');
  let rejectInFlight!: (response: Response) => void;
  vi.mocked(fetch)
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          rejectInFlight = resolve;
        }),
    )
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [],
    } as unknown as Response);

  const staleClient = new KavitaClient('https://books.example.com', 'stale-key', {
    credentialEpoch: stale.epoch,
  });
  const pending = staleClient.getBookSeries();

  await saveApiKey('server_primary_api_key', 'fresh-key');
  const freshEpoch = getCredentialState().epoch;
  const freshClient = new KavitaClient('https://books.example.com', 'fresh-key', {
    credentialEpoch: freshEpoch,
  });

  rejectInFlight({
    ok: false,
    status: 401,
    headers: { get: () => null },
  } as unknown as Response);
  await expect(pending).rejects.toMatchObject({ kind: 'authentication', status: 401 });

  expect(getCredentialState()).toEqual({ status: 'ready', epoch: freshEpoch });
  expect(freshClient.canSendRequests()).toBe(true);
  await expect(freshClient.getBookSeries()).resolves.toEqual([]);
});

it('allows testConnection probes for a replacement key while saved credentials are rejected', async () => {
  const stale = syncLoadedCredential('stale-key', 'server_primary_api_key');
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 401,
    headers: { get: () => null },
  } as unknown as Response);
  await expect(
    new KavitaClient('https://books.example.com', 'stale-key', {
      credentialEpoch: stale.epoch,
    }).getBookSeries(),
  ).rejects.toThrow('Kavita rejected this auth key.');
  expect(getCredentialState().status).toBe('rejected');

  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ version: '0.8.8' }),
    } as unknown as Response);

  const probeResult = await new KavitaClient(
    'https://books.example.com',
    'replacement-key',
  ).testConnection();
  expect(probeResult).toEqual({
    version: '0.8.8',
    bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
  });
});

it('trips the credential breaker when an in-flight native request returns 401 after abort', async () => {
  capacitorRuntime.native = true;
  const loaded = syncLoadedCredential('stale-key', 'server_primary_api_key');
  const controller = new AbortController();
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    controller.abort();
    return {
      status: 401,
      headers: {},
      url: 'https://books.example.com/api/Series/v2',
      data: '',
    };
  });

  const client = new KavitaClient('https://books.example.com', 'stale-key', {
    credentialEpoch: loaded.epoch,
  });
  await expect(client.getBookSeries(controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(getCredentialState()).toEqual({
    status: 'rejected',
    epoch: loaded.epoch,
    statusCode: 401,
  });
  expect(client.canSendRequests()).toBe(false);
});

it('blocks non-probe requests and getProgress retries when credentials become missing or unreadable', async () => {
  capacitorRuntime.native = true;
  markCredentialMissing(null);

  const staleClient = new KavitaClient('https://books.example.com', 'leftover-key');
  expect(staleClient.canSendRequests()).toBe(false);
  await expect(staleClient.getBookSeries()).rejects.toMatchObject({
    kind: 'authentication',
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  markCredentialUnreadable('server_primary_api_key');
  const unreadableClient = new KavitaClient('https://books.example.com', 'leftover-key');
  expect(unreadableClient.canSendRequests()).toBe(false);
  await expect(unreadableClient.getBookSeries()).rejects.toMatchObject({
    kind: 'authentication',
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  // Probe requests for a candidate replacement key remain allowed while saved credentials are missing/unreadable
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify({ version: '0.8.9' }),
    });
  await expect(
    new KavitaClient('https://books.example.com', 'candidate-key').testConnection(),
  ).resolves.toEqual({
    version: '0.8.9',
    bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
  });

  // getProgress does not retry a transient error if credentials become missing mid-request
  capacitorRuntime.native = false;
  const active = syncLoadedCredential('active-key', 'server_primary_api_key');
  const activeClient = new KavitaClient('https://books.example.com', 'active-key', {
    credentialEpoch: active.epoch,
  });
  const fetchMock = vi.fn().mockImplementationOnce(async () => {
    markCredentialMissing('server_primary_api_key');
    return {
      ok: false,
      status: 500,
      headers: { get: () => null },
    };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await expect(activeClient.getProgress(7)).rejects.toMatchObject({
    kind: 'server',
    status: 500,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('rejects tampered baseUrl values before sending x-api-key over browser or native requests', async () => {
  for (const unsafeBaseUrl of [
    'ftp://books.example.com',
    'file:///etc/passwd',
    'https://user:pass@books.example.com',
    'https://books.example.com?api_key=leak',
    'https://books.example.com#fragment',
  ]) {
    await expect(new KavitaClient(unsafeBaseUrl, 'secret-key').getBookSeries()).rejects.toThrow(
      'Invalid Kavita server address.',
    );
    await expect(new KavitaClient(unsafeBaseUrl, 'secret-key').testConnection()).rejects.toThrow(
      'Invalid Kavita server address.',
    );
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
});

it('gates initial, retry, and redirect native requests via beforeNativeRequest and credentials', async () => {
  capacitorRuntime.native = true;
  const loaded = syncLoadedCredential('live-key', 'server_primary_api_key');
  let allowTransport = false;
  const beforeNativeRequest = vi.fn(
    async (signal?: AbortSignal) => !signal?.aborted && allowTransport,
  );
  const client = new KavitaClient('https://books.example.com', 'live-key', {
    credentialEpoch: loaded.epoch,
    beforeNativeRequest,
  });

  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    message: 'No network connection.',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  allowTransport = true;
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    allowTransport = false;
    return {
      status: 503,
      headers: {},
      url: 'https://books.example.com/api/Reader/get-progress?chapterId=7',
      data: '',
    };
  });
  await expect(client.getProgress(7)).rejects.toMatchObject({
    kind: 'network',
    message: 'No network connection.',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);

  allowTransport = true;
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    allowTransport = false;
    return {
      status: 307,
      headers: { location: '/next/api/Series/v2?PageNumber=1&PageSize=500' },
      url: 'https://books.example.com/api/Series/v2?PageNumber=1&PageSize=500',
      data: '',
    };
  });
  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    message: 'No network connection.',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
});

it('keeps downloaded sequels available and retains pending progress sync when CollapseSeriesRelationships is enabled in Kavita user preferences', async () => {
  window.localStorage.clear();
  const server = {
    id: 'server-seq',
    displayName: 'Kavita',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred',
    kavitaVersion: '0.8.8',
    lastConnectedAt: '2026-09-01T00:00:00.000Z',
  };
  await saveServer(server);

  const sequelBook = {
    id: `${server.id}:200:2001`,
    serverId: server.id,
    libraryId: 1,
    seriesId: 200,
    volumeId: 20,
    chapterId: 2001,
    title: 'Children of Dune',
    author: 'Frank Herbert',
    series: 'Dune Chronicles',
    descriptionHtml: null,
    format: 'epub',
    pages: 300,
    pagesRead: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: 'books/sequel.epub',
    downloadStatus: 'available',
    fileSize: 4096,
  };
  await reconcileBooks(server.id, [sequelBook]);
  await saveLocalProgress(sequelBook, 'epubcfi(/6/4)', '//body/p[4]', 0.35, 1);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [{ id: 1, name: 'Books', type: 2 }],
      };
    }
    if (url.pathname === '/api/Series/v2') {
      const filter = JSON.parse(String(init?.body ?? '{}')) as {
        combination?: number;
        statements?: Array<{ field: number; comparison: number; value: string }>;
      };
      // Server user preferences have CollapseSeriesRelationships enabled by default,
      // hiding sequel series 200 unless field 34 ('false') is explicitly combined via And (1).
      const disablesCollapse =
        filter.combination === 1 &&
        filter.statements?.some(
          (statement) =>
            statement.field === 34 && statement.comparison === 0 && statement.value === 'false',
        );
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () =>
          disablesCollapse
            ? [
                { id: 100, name: 'Dune', libraryId: 1, format: 3, pages: 400 },
                { id: 200, name: 'Children of Dune', libraryId: 1, format: 3, pages: 300 },
              ]
            : [{ id: 100, name: 'Dune', libraryId: 1, format: 3, pages: 400 }],
      };
    }
    if (url.pathname === '/api/Series/series-detail') {
      const seriesId = Number(url.searchParams.get('seriesId'));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          volumes: [
            {
              id: seriesId === 200 ? 20 : 10,
              chapters: [
                {
                  id: seriesId === 200 ? 2001 : 1001,
                  volumeId: seriesId === 200 ? 20 : 10,
                  title: seriesId === 200 ? 'Children of Dune' : 'Dune',
                  titleName: seriesId === 200 ? 'Children of Dune' : 'Dune',
                  pages: seriesId === 200 ? 300 : 400,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const client = new KavitaClient(server.baseUrl, 'abc123');
  const seriesList = await client.getBookSeries();
  const refreshedBooks = [];
  for (const item of seriesList) {
    const detail = await client.getSeriesDetail(item.id);
    refreshedBooks.push(...mapSeriesToBooks(server.id, item, detail));
  }
  await reconcileBooks(server.id, refreshedBooks);

  const savedSequel = (await getBooks(server.id)).find((book) => book.id === sequelBook.id);
  expect(savedSequel?.remoteAvailable).toBe(true);
  expect(await getPendingSync(server.id)).toMatchObject([{ bookId: sequelBook.id }]);
});

it('aborts active browser getCover requests immediately during fetch or body download', async () => {
  const client = new KavitaClient('https://books.example.com', 'abc123');
  const fetchSignals: AbortSignal[] = [];

  vi.mocked(fetch).mockImplementationOnce(((_url, init) => {
    if (init?.signal) fetchSignals.push(init.signal);
    return new Promise<Response>(() => {});
  }) as typeof fetch);

  const fetchController = new AbortController();
  const pendingFetch = client.getCover(10, fetchController.signal);
  await vi.waitFor(() => {
    expect(fetchSignals).toHaveLength(1);
  });

  fetchController.abort();
  expect(fetchSignals[0]?.aborted).toBe(true);
  await expect(pendingFetch).rejects.toMatchObject({ name: 'AbortError' });

  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    blob: () => new Promise<Blob>(() => {}),
  } as unknown as Response);

  const bodyController = new AbortController();
  const pendingBody = client.getCover(11, bodyController.signal);
  await vi.waitFor(() => {
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  bodyController.abort();
  await expect(pendingBody).rejects.toMatchObject({ name: 'AbortError' });
});

function makeSeriesPage(pageNumber: number, count = 500): Record<string, unknown>[] {
  const startId = (pageNumber - 1) * 500 + 1;
  return Array.from({ length: count }, (_, index) => ({
    id: startId + index,
    name: `Book ${startId + index}`,
    libraryId: 1,
    format: 3,
    pages: 10,
    pagesRead: 0,
    created: '2026-01-01',
    latestReadDate: '0001-01-01T00:00:00',
    coverImage: '',
  }));
}

function paginationHeaders(totalPages: number, currentPage = 1, totalItems = totalPages * 500) {
  const headerValue = JSON.stringify({
    currentPage,
    itemsPerPage: 500,
    totalItems,
    totalPages,
  });
  return {
    get: (name: string) => (name.toLowerCase() === 'pagination' ? headerValue : null),
  };
}

function defaultBookLibrariesResponse() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => [{ id: 1, name: 'Books', type: 2 }],
  };
}

const defaultSeriesQueryBody = JSON.stringify({
  statements: [
    { field: 19, comparison: 5, value: '1' },
    { field: 21, comparison: 5, value: '3' },
    { field: 34, comparison: 0, value: 'false' },
  ],
  combination: 1,
  sortOptions: { sortField: 1, isAscending: true },
  limitTo: 0,
});

it('stops after page 1 without a trailing probe when 500 items match totalPages=1', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(defaultBookLibrariesResponse())
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(1, 1, 500),
      json: async () => makeSeriesPage(1, 500),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(series).toHaveLength(500);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('reads native CapacitorHttp Pagination headers case-insensitively to stop after page 1', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request)
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {
        pagination: JSON.stringify({
          currentPage: 1,
          itemsPerPage: 500,
          totalItems: 500,
          totalPages: 1,
        }),
      },
      url: '',
      data: JSON.stringify(makeSeriesPage(1, 500)),
    });

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(series).toHaveLength(500);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);
});

it('fetches remaining series pages with bounded concurrency of 4 and no trailing empty probe', async () => {
  const totalPages = 10;
  let active = 0;
  let maxActive = 0;
  const pending: Array<() => void> = [];

  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(totalPages, 1),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => {
      pending.push(() => {
        active -= 1;
        resolve({
          ok: true,
          status: 200,
          headers: paginationHeaders(totalPages, pageNumber),
          json: async () => makeSeriesPage(pageNumber, 500),
        });
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  await vi.waitFor(() => {
    expect(pending).toHaveLength(4);
  });
  expect(maxActive).toBe(4);
  expect(fetchMock).toHaveBeenCalledTimes(6);

  while (pending.length > 0) {
    const releaseBatch = pending.splice(0, pending.length);
    releaseBatch.forEach((release) => release());
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const series = await promise;
  expect(maxActive).toBe(4);
  expect(fetchMock).toHaveBeenCalledTimes(totalPages + 1);
  const seriesCalls = fetchMock.mock.calls.slice(1);
  expect(seriesCalls).toHaveLength(totalPages);
  for (const [, init] of seriesCalls) {
    expect(init).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: defaultSeriesQueryBody,
      }),
    );
  }
  expect(series).toHaveLength(totalPages * 500);
  expect(series[0]?.id).toBe(1);
  expect(series[series.length - 1]?.id).toBe(5000);
});

it('merges concurrent series pages in deterministic 1..N order even when responses arrive out of order', async () => {
  const totalPages = 5;
  const resolvers = new Map<number, () => void>();

  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(totalPages, 1, 2100),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    const count = pageNumber === totalPages ? 100 : 500;
    return new Promise((resolve) => {
      resolvers.set(pageNumber, () => {
        resolve({
          ok: true,
          status: 200,
          headers: paginationHeaders(totalPages, pageNumber, 2100),
          json: async () => makeSeriesPage(pageNumber, count),
        });
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries();
  await vi.waitFor(() => {
    expect(resolvers.size).toBe(4);
  });

  // Resolve in reverse order: 5, 4, 3, 2
  for (const pageNumber of [5, 4, 3, 2]) {
    resolvers.get(pageNumber)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const series = await promise;
  expect(series).toHaveLength(2100);
  expect(series.map((item) => item.id)).toEqual(
    Array.from({ length: 2100 }, (_, index) => index + 1),
  );
});

it('aborts in-flight concurrent page requests and skips queued pages when caller aborts', async () => {
  const totalPages = 8;
  const controller = new AbortController();
  const inFlightSignals: AbortSignal[] = [];

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(totalPages, 1),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    const signal = init?.signal;
    if (signal) inFlightSignals.push(signal);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries(
    controller.signal,
  );
  await vi.waitFor(() => {
    expect(inFlightSignals).toHaveLength(4);
  });

  controller.abort();

  await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  expect(inFlightSignals.every((sig) => sig.aborted)).toBe(true);
  // Libraries + Page 1 + 4 concurrent workers; pages 6..8 were never started
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it('aborts sibling in-flight page requests immediately when a worker fails', async () => {
  const totalPages = 8;
  const siblingSignals: AbortSignal[] = [];
  let failPage3: (() => void) | undefined;

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(totalPages, 1),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    const signal = init?.signal;
    if (pageNumber === 3) {
      return new Promise((resolve) => {
        failPage3 = () =>
          resolve({
            ok: false,
            status: 500,
            headers: { get: () => null },
          });
      });
    }
    if (signal) siblingSignals.push(signal);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries();
  await vi.waitFor(() => {
    expect(siblingSignals).toHaveLength(3);
    expect(failPage3).toBeDefined();
  });

  failPage3?.();

  await expect(promise).rejects.toMatchObject({
    kind: 'server',
    status: 500,
  });
  expect(siblingSignals.every((sig) => sig.aborted)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it.each(['{corrupted-json', '{"totalPages":-1}', '{"totalPages":1.5}', '{"totalPages":"2"}'])(
  'falls back to sequential pagination when Pagination header is invalid (%s)',
  async (invalidHeader) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(defaultBookLibrariesResponse())
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'pagination' ? invalidHeader : null),
        },
        json: async () => makeSeriesPage(1, 500),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'pagination' ? invalidHeader : null),
        },
        json: async () => makeSeriesPage(2, 2),
      });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

    expect(series).toHaveLength(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  },
);

it('rejects excessive totalPages in Pagination header immediately on page 1', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(defaultBookLibrariesResponse())
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(202, 1),
      json: async () => makeSeriesPage(1, 500),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'invalid-response',
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('fetches trailing pages sequentially when concurrent server writes increase totalPages', async () => {
  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(2, 1, 1000),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    if (pageNumber === 2) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(3, 2, 1005),
        json: async () => makeSeriesPage(2, 500),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: paginationHeaders(3, 3, 1005),
      json: async () => makeSeriesPage(3, 5),
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(fetchMock).toHaveBeenCalledTimes(4);
  const seriesCalls = fetchMock.mock.calls.slice(1);
  expect(seriesCalls).toHaveLength(3);
  for (const [, init] of seriesCalls) {
    expect(init).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: defaultSeriesQueryBody,
      }),
    );
  }
  expect(series).toHaveLength(1005);
  expect(series[1004]?.id).toBe(1005);
});

it('continues past a short first page when Pagination totalPages advertises additional pages', async () => {
  const resolvers = new Map<number, () => void>();
  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(3, 1, 240),
        json: async () => makeSeriesPage(1, 100),
      });
    }
    const count = pageNumber === 3 ? 40 : 100;
    return new Promise((resolve) => {
      resolvers.set(pageNumber, () => {
        resolve({
          ok: true,
          status: 200,
          headers: paginationHeaders(3, pageNumber, 240),
          json: async () => makeSeriesPage(pageNumber, count),
        });
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries();
  await vi.waitFor(() => {
    expect(resolvers.size).toBe(2);
  });

  resolvers.get(3)?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolvers.get(2)?.();

  const series = await promise;
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(series.map((item) => item.id)).toEqual([
    ...Array.from({ length: 100 }, (_, index) => index + 1),
    ...Array.from({ length: 100 }, (_, index) => 501 + index),
    ...Array.from({ length: 40 }, (_, index) => 1001 + index),
  ]);
});

it('rejects duplicate IDs across pages after a short first page advertises another page', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(defaultBookLibrariesResponse())
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(2, 1, 20),
      json: async () => makeSeriesPage(1, 10),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(2, 2, 20),
      json: async () => makeSeriesPage(1, 10),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toThrow('repeated series page');
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('continues sequential fallback past a short page when Pagination advertises another page', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(defaultBookLibrariesResponse())
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => makeSeriesPage(1, 500),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(3, 2, 650),
      json: async () => makeSeriesPage(2, 100),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: paginationHeaders(3, 3, 650),
      json: async () => makeSeriesPage(3, 50),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(series).toHaveLength(650);
  expect(series[0]?.id).toBe(1);
  expect(series[649]?.id).toBe(1050);
});

it('continues trailing sequential fetches past short pages until advertised totalPages is reached', async () => {
  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve(defaultBookLibrariesResponse());
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(2, 1, 200),
        json: async () => makeSeriesPage(1, 100),
      });
    }
    if (pageNumber === 2) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(4, 2, 330),
        json: async () => makeSeriesPage(2, 100),
      });
    }
    if (pageNumber === 3) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(4, 3, 330),
        json: async () => makeSeriesPage(3, 100),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: paginationHeaders(4, 4, 330),
      json: async () => makeSeriesPage(4, 30),
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const series = await new KavitaClient('https://books.example.com', 'abc123').getBookSeries();

  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(series).toHaveLength(330);
  expect(series[0]?.id).toBe(1);
  expect(series[329]?.id).toBe(1530);
});

it('trips the credential breaker and aborts sibling concurrent series pages on 401', async () => {
  const loaded = syncLoadedCredential('rotating-key', 'server_primary_api_key');
  const totalPages = 8;
  const siblingSignals: AbortSignal[] = [];
  let rejectPage3: (() => void) | undefined;

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [{ id: 1, name: 'Books', type: 2 }],
      });
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(totalPages, 1),
        json: async () => makeSeriesPage(1, 500),
      });
    }
    const signal = init?.signal;
    if (pageNumber === 3) {
      return new Promise((resolve) => {
        rejectPage3 = () =>
          resolve({
            ok: false,
            status: 401,
            headers: { get: () => null },
          });
      });
    }
    if (signal) siblingSignals.push(signal);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const client = new KavitaClient('https://books.example.com', 'rotating-key', {
    credentialEpoch: loaded.epoch,
  });
  const promise = client.getBookSeries();
  await vi.waitFor(() => {
    expect(siblingSignals).toHaveLength(3);
    expect(rejectPage3).toBeDefined();
  });

  rejectPage3?.();

  await expect(promise).rejects.toMatchObject({
    kind: 'authentication',
    status: 401,
  });
  expect(siblingSignals.every((sig) => sig.aborted)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(6);
  expect(getCredentialState()).toEqual({
    status: 'rejected',
    epoch: loaded.epoch,
    statusCode: 401,
  });
  expect(client.canSendRequests()).toBe(false);
});

it('blocks native requests and redirect hops on disconnect-during-probe', async () => {
  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus).mockResolvedValue({
    connected: true,
    connectionType: 'wifi',
  });
  const loaded = syncLoadedCredential('native-key');
  let hopCount = 0;

  vi.mocked(CapacitorHttp.request).mockResolvedValue({
    status: 302,
    headers: { Location: '/api/Series/series-detail?seriesId=1&hop=1' },
    data: '',
    url: 'http://192.168.1.20:5000/api/Series/series-detail?seriesId=1',
  });

  const initialClient = new KavitaClient('http://192.168.1.20:5000', 'native-key', {
    credentialEpoch: loaded.epoch,
    beforeNativeRequest: async () => {
      recordTransportDisconnect();
      return true;
    },
  });

  await expect(initialClient.getSeriesDetail(1)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  const redirectClient = new KavitaClient('http://192.168.1.20:5000', 'native-key', {
    credentialEpoch: loaded.epoch,
    beforeNativeRequest: async () => {
      hopCount += 1;
      if (hopCount === 2) {
        recordTransportDisconnect();
      }
      return true;
    },
  });

  await expect(redirectClient.getSeriesDetail(1)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
});

it('revalidates live native reachability on disconnect-at-dispatch across initial requests and redirect hops', async () => {
  capacitorRuntime.native = true;
  const loaded = syncLoadedCredential('native-key');
  const deniedStatuses: Array<ConnectionStatus | null> = [];

  vi.mocked(Network.getStatus).mockResolvedValueOnce({
    connected: false,
    connectionType: 'none',
  });

  const initialClient = new KavitaClient('http://192.168.1.20:5000', 'native-key', {
    credentialEpoch: loaded.epoch,
    beforeNativeRequest: async () => true,
    onNativeTransportDenied: (status) => {
      deniedStatuses.push(status);
    },
  });

  await expect(initialClient.getSeriesDetail(1)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(deniedStatuses).toEqual([{ connected: false, connectionType: 'none' }]);

  vi.mocked(Network.getStatus)
    .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' })
    .mockResolvedValueOnce({ connected: false, connectionType: 'none' });
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 302,
    headers: { Location: '/api/Series/series-detail?seriesId=1&hop=1' },
    data: '',
    url: 'http://192.168.1.20:5000/api/Series/series-detail?seriesId=1',
  });

  const redirectClient = new KavitaClient('http://192.168.1.20:5000', 'native-key', {
    credentialEpoch: loaded.epoch,
    beforeNativeRequest: async () => true,
    onNativeTransportDenied: (status) => {
      deniedStatuses.push(status);
    },
  });

  await expect(redirectClient.getSeriesDetail(1)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
  expect(deniedStatuses).toHaveLength(2);
  expect(deniedStatuses[1]).toEqual({ connected: false, connectionType: 'none' });
});

it('filters non-book libraries across out-of-order concurrent Pagination pages', async () => {
  const resolvers = new Map<number, () => void>();
  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [
          { id: 2, name: 'Books', type: 2 },
          { id: 4, name: 'Light Novels', type: 4 },
          { id: 9, name: 'Manga', type: 0 },
        ],
      });
    }
    const pageNumber = Number(url.searchParams.get('PageNumber'));
    const pageItems = [
      { id: pageNumber * 10 + 1, name: `Book ${pageNumber}`, libraryId: 2, format: 3, pages: 100 },
      { id: pageNumber * 10 + 2, name: `Manga ${pageNumber}`, libraryId: 9, format: 3, pages: 100 },
      { id: pageNumber * 10 + 3, name: `LN ${pageNumber}`, libraryId: 4, format: 3, pages: 100 },
    ];
    if (pageNumber === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: paginationHeaders(3, 1, 9),
        json: async () => pageItems,
      });
    }
    return new Promise((resolve) => {
      resolvers.set(pageNumber, () => {
        resolve({
          ok: true,
          status: 200,
          headers: paginationHeaders(3, pageNumber, 9),
          json: async () => pageItems,
        });
      });
    });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const promise = new KavitaClient('https://books.example.com', 'abc123').getBookSeries();
  await vi.waitFor(() => {
    expect(resolvers.size).toBe(2);
  });

  resolvers.get(3)?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolvers.get(2)?.();

  const series = await promise;
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(series.map((item) => item.id)).toEqual([11, 13, 21, 23, 31, 33]);
  const expectedMultiLibBody = JSON.stringify({
    statements: [
      { field: 19, comparison: 5, value: '2,4' },
      { field: 21, comparison: 5, value: '3' },
      { field: 34, comparison: 0, value: 'false' },
    ],
    combination: 1,
    sortOptions: { sortField: 1, isAscending: true },
    limitTo: 0,
  });
  for (const [, init] of fetchMock.mock.calls.slice(1)) {
    expect(init).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: expectedMultiLibBody,
      }),
    );
  }
});

it('gates every native hop through beforeNativeRequest and settles aborts during transport checks', async () => {
  capacitorRuntime.native = true;
  let allowed = false;
  const gate = vi.fn(async () => allowed);
  const client = new KavitaClient('https://books.example.com', 'abc123', gate);

  await expect(client.getProgress(7)).rejects.toMatchObject({
    kind: 'network',
    message: 'No network connection.',
    transportDenied: true,
  });
  expect(gate).toHaveBeenCalledOnce();
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(getDiagnosticCount()).toBe(0);

  allowed = true;
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    allowed = false;
    return {
      status: 307,
      headers: { Location: '/api/Series/series-detail/?seriesId=4' },
      data: '',
      url: '',
    };
  });
  await expect(client.getSeriesDetail(4)).rejects.toMatchObject({
    kind: 'network',
    message: 'No network connection.',
    transportDenied: true,
  });
  expect(gate).toHaveBeenCalledTimes(3);
  expect(CapacitorHttp.request).toHaveBeenCalledOnce();

  let releaseGate!: (value: boolean) => void;
  const controller = new AbortController();
  const stalledClient = new KavitaClient(
    'https://books.example.com',
    'abc123',
    () =>
      new Promise<boolean>((resolve) => {
        releaseGate = resolve;
      }),
  );
  const pending = stalledClient.getSeriesDetail(4, controller.signal);
  controller.abort();
  await expect(pending).rejects.toSatisfy(
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
  );
  releaseGate(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(CapacitorHttp.request).toHaveBeenCalledOnce();
});

it('settles pending native read requests immediately on abort while plugin calls remain in flight', async () => {
  capacitorRuntime.native = true;
  const settled = { detail: false, series: false, progress: false };
  let rejectDetail!: (reason?: unknown) => void;
  const rejectSeriesPages: Array<(reason?: unknown) => void> = [];
  let rejectProgress!: (reason?: unknown) => void;
  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    if (options.url.includes('/api/Series/series-detail')) {
      return new Promise((_, reject) => {
        rejectDetail = (reason) => {
          settled.detail = true;
          reject(reason);
        };
      });
    }
    if (options.url.includes('/api/Library/libraries')) {
      return Promise.resolve({
        status: 200,
        headers: {},
        url: options.url,
        data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
      });
    }
    if (options.url.includes('/api/Series/v2')) {
      if (options.url.includes('PageNumber=1')) {
        return Promise.resolve({
          status: 200,
          headers: {
            Pagination: JSON.stringify({
              currentPage: 1,
              itemsPerPage: 500,
              totalItems: 1200,
              totalPages: 3,
            }),
          },
          url: options.url,
          data: JSON.stringify(makeSeriesPage(1, 500)),
        });
      }
      return new Promise((_, reject) => {
        rejectSeriesPages.push((reason) => {
          settled.series = true;
          reject(reason);
        });
      });
    }
    return new Promise((_, reject) => {
      rejectProgress = (reason) => {
        settled.progress = true;
        reject(reason);
      };
    });
  });

  const client = new KavitaClient('https://books.example.com', 'abc123', () => true);
  const detailController = new AbortController();
  const seriesController = new AbortController();
  const progressController = new AbortController();

  const pendingDetail = client.getSeriesDetail(4, detailController.signal);
  const pendingSeries = client.getBookSeries(seriesController.signal);
  const pendingProgress = client.getProgress(7, progressController.signal);
  await vi.waitFor(() => expect(rejectSeriesPages).toHaveLength(2));

  detailController.abort();
  seriesController.abort();
  progressController.abort();

  for (const promise of [pendingDetail, pendingSeries, pendingProgress]) {
    await expect(promise).rejects.toSatisfy(
      (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    );
  }
  expect(settled).toEqual({ detail: false, series: false, progress: false });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(6);

  rejectDetail(new Error('SocketTimeoutException'));
  for (const rejectPage of rejectSeriesPages) {
    rejectPage(new Error('SocketTimeoutException'));
  }
  rejectProgress(new Error('SocketTimeoutException'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getDiagnosticCount()).toBe(0);

  vi.mocked(CapacitorHttp.request).mockRejectedValueOnce(new Error('SocketTimeoutException'));
  await expect(client.getSeriesDetail(4, new AbortController().signal)).rejects.toMatchObject({
    kind: 'network',
  });
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
    'request endpoint=/api/Series/series-detail detail=network-error',
  );
});

it('aborts unstarted native and browser saveProgress hops on held gates or redirects while preserving already-dispatched writes', async () => {
  capacitorRuntime.native = true;
  const baseProgress = {
    libraryId: 1,
    seriesId: 2,
    volumeId: 3,
    chapterId: 4,
    pageNum: 10,
  };

  const client = new KavitaClient('https://books.example.com', 'abc123', () => true);
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(client.saveProgress(baseProgress, preAborted.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  // 1. Native abort during a held gate prevents dispatching hop 1.
  let releaseNativeGate!: (allowed: boolean) => void;
  const gatedNativeClient = new KavitaClient(
    'https://books.example.com',
    'abc123',
    () =>
      new Promise<boolean>((resolve) => {
        releaseNativeGate = resolve;
      }),
  );
  const gateController = new AbortController();
  const gatedNativeWrite = gatedNativeClient.saveProgress(baseProgress, gateController.signal);
  gateController.abort();
  await expect(gatedNativeWrite).rejects.toMatchObject({ name: 'AbortError' });
  releaseNativeGate(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(getDiagnosticCount()).toBe(0);

  // 2. Native abort between redirect hops prevents dispatching hop 2.
  const redirectController = new AbortController();
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    redirectController.abort();
    return {
      status: 307,
      headers: { Location: '/kavita/api/Reader/progress' },
      data: '',
      url: '',
    };
  });
  await expect(client.saveProgress(baseProgress, redirectController.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
  expect(getDiagnosticCount()).toBe(0);

  // 3. Already-dispatched native write hop settles before replacement writes and preserves its outcome.
  vi.mocked(CapacitorHttp.request).mockClear();
  const events: string[] = [];
  let rejectFirstMutation!: (reason?: unknown) => void;
  vi.mocked(CapacitorHttp.request)
    .mockImplementationOnce(() => {
      events.push('plugin-start:1');
      return new Promise((_, reject) => {
        rejectFirstMutation = (reason) => {
          events.push('plugin-finish:1');
          reject(reason);
        };
      });
    })
    .mockImplementationOnce(async () => {
      events.push('plugin-start:2');
      return { status: 204, headers: {}, data: '', url: '' };
    });

  const controller = new AbortController();
  let firstSettled = false;
  const flow = (async () => {
    await expect(client.saveProgress(baseProgress, controller.signal)).rejects.toMatchObject({
      kind: 'network',
      message: 'Kavita could not be reached. Check the address and network.',
    });
    firstSettled = true;
    events.push('caller-settled:1');
    await client.saveProgress({ ...baseProgress, pageNum: 25 });
    events.push('caller-settled:2');
  })();

  await vi.waitFor(() => expect(events).toEqual(['plugin-start:1']));
  controller.abort();
  events.push('abort:1');
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(firstSettled).toBe(false);
  expect(CapacitorHttp.request).toHaveBeenCalledOnce();

  rejectFirstMutation(new Error('SocketTimeoutException'));
  await flow;

  expect(events).toEqual([
    'plugin-start:1',
    'abort:1',
    'plugin-finish:1',
    'caller-settled:1',
    'plugin-start:2',
    'caller-settled:2',
  ]);
  clearDiagnostics();

  // 4. Browser saveProgress aborts during a held gate and between redirect hops without mid-write fetch abort.
  capacitorRuntime.native = false;
  let releaseBrowserGate!: (allowed: boolean) => void;
  const gatedBrowserClient = new KavitaClient(
    'https://books.example.com',
    'abc123',
    () =>
      new Promise<boolean>((resolve) => {
        releaseBrowserGate = resolve;
      }),
  );
  const browserGateController = new AbortController();
  const gatedBrowserWrite = gatedBrowserClient.saveProgress(
    baseProgress,
    browserGateController.signal,
  );
  browserGateController.abort();
  await expect(gatedBrowserWrite).rejects.toMatchObject({ name: 'AbortError' });
  releaseBrowserGate(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fetch).not.toHaveBeenCalled();

  const browserRedirectController = new AbortController();
  const dispatchedSignals: Array<AbortSignal | null | undefined> = [];
  const browserFetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    dispatchedSignals.push(init?.signal);
    browserRedirectController.abort();
    return {
      ok: false,
      status: 307,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? '/kavita/api/Reader/progress' : null,
      },
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', browserFetchMock as unknown as typeof fetch);

  const browserClient = new KavitaClient('https://books.example.com', 'abc123', () => true);
  await expect(
    browserClient.saveProgress(baseProgress, browserRedirectController.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(browserFetchMock).toHaveBeenCalledTimes(1);
  expect(dispatchedSignals[0]?.aborted).toBe(false);
  expect(getDiagnosticCount()).toBe(0);
});

it('gates every browser GET and POST hop on navigator.onLine and the live transport callback', async () => {
  capacitorRuntime.native = false;
  let transportAllowed = true;
  const gate = vi.fn(async () => transportAllowed);
  const client = new KavitaClient('https://books.example.com', 'abc123', gate);

  // Offline via navigator.onLine blocks GET (detail, progress, cover) and POST (/api/Series/v2) before fetch.
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  for (const call of [
    () => client.getSeriesDetail(4),
    () => client.getProgress(7),
    () => client.getCover(4),
    () => client.getBookSeries(),
  ]) {
    await expect(call()).rejects.toMatchObject({
      kind: 'network',
      transportDenied: true,
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(getDiagnosticCount()).toBe(0);

  // Transport callback denial also blocks GET and POST before fetch with zero diagnostics or retries.
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  transportAllowed = false;
  for (const call of [
    () => client.getSeriesDetail(4),
    () => client.getProgress(7),
    () => client.getCover(4),
    () => client.getBookSeries(),
  ]) {
    await expect(call()).rejects.toMatchObject({
      kind: 'network',
      message: 'No network connection.',
      transportDenied: true,
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(getDiagnosticCount()).toBe(0);

  // Disconnect between redirect hops blocks hop 2 on both GET and POST catalog requests.
  transportAllowed = true;
  const redirectFetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return defaultBookLibrariesResponse() as unknown as Response;
    }
    transportAllowed = false;
    return {
      ok: false,
      status: 307,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location'
            ? '/kavita/api/Series/v2?PageNumber=1&PageSize=500'
            : null,
      },
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', redirectFetch as unknown as typeof fetch);

  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(redirectFetch).toHaveBeenCalledTimes(2);

  transportAllowed = true;
  redirectFetch.mockClear();
  redirectFetch.mockImplementationOnce(async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    return {
      ok: false,
      status: 302,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? '/kavita/api/Image/series-cover?seriesId=4' : null,
      },
    } as unknown as Response;
  });
  await expect(client.getCover(4)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(redirectFetch).toHaveBeenCalledTimes(1);

  // Disconnect between paginated /api/Series/v2 stages blocks page 2..N dispatches.
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  transportAllowed = true;
  const pagedFetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Library/libraries') {
      return defaultBookLibrariesResponse() as unknown as Response;
    }
    transportAllowed = false;
    return {
      ok: true,
      status: 200,
      type: 'basic',
      headers: paginationHeaders(3, 1, 1200),
      json: async () => makeSeriesPage(1, 500),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', pagedFetch as unknown as typeof fetch);

  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(pagedFetch).toHaveBeenCalledTimes(2);
  expect(getDiagnosticCount()).toBe(0);
});

it('preserves shared redirect checks and detaches abort listeners on native requests', async () => {
  capacitorRuntime.native = true;
  const client = new KavitaClient('https://books.example.com', 'abc123', () => true);
  const controller = new AbortController();

  for (const [location, expectedMessage] of [
    ['https://other.example.com/api/Series/series-detail?seriesId=4', 'different server'],
    ['http://books.example.com/api/Series/series-detail?seriesId=4', 'HTTPS to insecure HTTP'],
    ['https://books.example.com/api/Series/series-detail?apiKey=secret', 'different server'],
    ['https://user:pass@books.example.com/api/Series/series-detail?seriesId=4', 'different server'],
  ] as const) {
    vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
      status: 302,
      headers: { Location: location },
      data: '',
      url: '',
    });
    await expect(client.getSeriesDetail(4, controller.signal)).rejects.toThrow(expectedMessage);
  }

  const addSpy = vi.spyOn(controller.signal, 'addEventListener');
  const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    data: JSON.stringify({ chapters: [], specials: [], volumes: [], storylineChapters: [] }),
    url: '',
  });
  await client.getSeriesDetail(1, controller.signal);
  expect(addSpy).toHaveBeenCalledTimes(2);
  expect(removeSpy).toHaveBeenCalledTimes(2);

  const preAborted = new AbortController();
  preAborted.abort();
  await expect(
    settleOnAbort(Promise.reject(new Error('late failure')), preAborted.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('coalesces cold-start native connectivity seeds and serves warm requests and redirects from memory', async () => {
  capacitorRuntime.native = true;
  let resolveStatus!: (value: { connected: boolean; connectionType: 'wifi' }) => void;
  vi.mocked(Network.getStatus).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
  );
  vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
    if (options.url.includes('/api/Library/libraries')) {
      return {
        status: 200,
        headers: {},
        url: options.url,
        data: [{ id: 1, name: 'Books', type: 2 }],
      };
    }
    if (options.url.includes('/api/Health')) {
      return { status: 200, headers: {}, url: options.url, data: { version: '0.8.4' } };
    }
    if (options.url.includes('/api/Series/series-detail?seriesId=4')) {
      return {
        status: 302,
        headers: { Location: '/api/Series/series-detail/?seriesId=4' },
        url: options.url,
        data: '',
      };
    }
    return {
      status: 200,
      headers: {},
      url: options.url,
      data: { chapters: [], specials: [], volumes: [], storylineChapters: [] },
    };
  });

  const client = new KavitaClient('https://books.example.com', 'abc123');
  const concurrentConnection = client.testConnection();
  const concurrentProbe = isNativeNetworkConnected();

  await Promise.resolve();
  expect(Network.getStatus).toHaveBeenCalledTimes(1);
  expect(Network.addListener).toHaveBeenCalledTimes(1);

  resolveStatus({ connected: true, connectionType: 'wifi' });
  await expect(concurrentProbe).resolves.toBe(true);
  await expect(concurrentConnection).resolves.toEqual({
    version: '0.8.4',
    bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
  });

  // Warm request with a 302 redirect hop should make zero additional getStatus calls.
  await client.getSeriesDetail(4);

  expect(Network.getStatus).toHaveBeenCalledTimes(1);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(4);
});

it('blocks cold-start native requests synchronously when navigator.onLine is false without bridge calls', async () => {
  capacitorRuntime.native = true;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

  await expect(
    new KavitaClient('https://books.example.com', 'abc123').getBookSeries(),
  ).rejects.toMatchObject({
    kind: 'network',
  });

  expect(Network.getStatus).not.toHaveBeenCalled();
  expect(Network.addListener).not.toHaveBeenCalled();
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
});

it('keeps newer networkStatusChange transitions when initial Network.getStatus resolves late', async () => {
  capacitorRuntime.native = true;
  let resolveStatus!: (value: { connected: boolean; connectionType: 'wifi' }) => void;
  vi.mocked(Network.getStatus).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
  );

  const client = new KavitaClient('https://books.example.com', 'abc123');
  const pendingSeries = client.getBookSeries();
  await vi.waitFor(() => expect(networkListeners.size).toBe(1));

  for (const listener of networkListeners) {
    listener({ connected: false, connectionType: 'none' });
  }
  resolveStatus({ connected: true, connectionType: 'wifi' });

  await expect(pendingSeries).rejects.toMatchObject({ kind: 'network' });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  // Cached offline state from the event remains authoritative without re-polling getStatus.
  await expect(client.getSeriesDetail(4)).rejects.toMatchObject({ kind: 'network' });
  expect(Network.getStatus).toHaveBeenCalledTimes(1);

  vi.mocked(CapacitorHttp.request).mockResolvedValue({
    status: 200,
    headers: {},
    url: '',
    data: [],
  });
  for (const listener of networkListeners) {
    listener({ connected: true, connectionType: 'wifi' });
  }
  // Reconnect does not probe or authorize requests before the delayed settle check completes.
  expect(getSettledNativeTransportGeneration()).toBeNull();
  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();
  expect(Network.getStatus).toHaveBeenCalledTimes(1);

  await vi.waitFor(() => expect(getSettledNativeTransportGeneration()).not.toBeNull(), {
    timeout: 1_000,
  });
  await expect(client.getBookSeries()).resolves.toEqual([]);
  await expect(client.getBookSeries()).resolves.toEqual([]);
  expect(Network.getStatus).toHaveBeenCalledTimes(2);
});

it('fails closed without caching a connected status when Network.getStatus rejects', async () => {
  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus)
    .mockRejectedValueOnce(new Error('bridge unavailable'))
    .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' });
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: [],
  });

  const client = new KavitaClient('https://books.example.com', 'abc123');
  await expect(client.getBookSeries()).rejects.toMatchObject({ kind: 'network' });
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  await expect(client.getBookSeries()).resolves.toEqual([]);
  expect(Network.getStatus).toHaveBeenCalledTimes(2);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
});

it('blocks redirect hops on mid-request disconnects and skips stale cache when addListener is omitted', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    return {
      status: 307,
      headers: { Location: '/api/Series/v2/?PageNumber=1&PageSize=500' },
      data: '',
      url: '',
    };
  });

  const client = new KavitaClient('https://books.example.com', 'abc123');
  await expect(client.getBookSeries()).rejects.toMatchObject({ kind: 'network' });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
  expect(Network.getStatus).toHaveBeenCalledTimes(1);

  resetNativeNetworkTracker();
  const networkPlugin = Network as { addListener?: typeof Network.addListener };
  const originalAddListener = networkPlugin.addListener;
  delete networkPlugin.addListener;
  try {
    vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: [],
    });
    await expect(client.getBookSeries()).resolves.toEqual([]);

    capacitorRuntime.connected = false;
    await expect(client.getBookSeries()).rejects.toMatchObject({ kind: 'network' });
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);
    expect(Network.getStatus).toHaveBeenCalledTimes(3);
  } finally {
    if (originalAddListener) {
      networkPlugin.addListener = originalAddListener;
    }
  }
});

it('treats unvalidated LAN Wi-Fi as active and skips getProgress retries when transportDenied is true', async () => {
  expect(normalizeNativeNetworkStatus({ connected: false, connectionType: 'wifi' })).toEqual({
    connected: false,
    connectionType: 'wifi',
    active: true,
  });
  expect(normalizeNativeNetworkStatus({ connected: false, connectionType: 'none' })).toEqual({
    connected: false,
    connectionType: 'none',
    active: false,
  });

  capacitorRuntime.native = true;
  vi.mocked(Network.getStatus).mockResolvedValueOnce({
    connected: false,
    connectionType: 'wifi',
  });
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 7,
      pageNum: 12,
      bookScrollId: '//body/p[12]',
      lastModifiedUtc: '2026-09-08T00:00:00.000Z',
    },
  });

  const lanClient = new KavitaClient('http://192.168.1.25:5000', 'lan-key');
  await expect(lanClient.getProgress(7)).resolves.toMatchObject({ pageNum: 12 });
  expect(Network.getStatus).toHaveBeenCalledTimes(1);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);

  let guardCalls = 0;
  const deniedClient = new KavitaClient('http://192.168.1.25:5000', 'lan-key', () => {
    guardCalls += 1;
    return false;
  });
  await expect(deniedClient.getProgress(7)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(guardCalls).toBe(1);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);
});

it('orders overlapping handover probes by sequence and rejects pre-disconnect probes after reconnect', async () => {
  capacitorRuntime.native = true;
  const transitions: NativeNetworkSnapshot[] = [];
  const sub = await subscribeNativeNetworkTransitions((snapshot) => {
    transitions.push(snapshot);
  });

  try {
    let resolveProbeOne!: (value: { connected: boolean; connectionType: 'wifi' }) => void;
    let resolveProbeTwo!: (value: { connected: boolean; connectionType: 'cellular' }) => void;
    vi.mocked(Network.getStatus)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProbeOne = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProbeTwo = resolve;
          }),
      );

    const probeOne = probeNativeNetworkStatus();
    const probeTwo = probeNativeNetworkStatus();

    // Newer cellular handover probe resolves before older unvalidated Wi-Fi probe.
    resolveProbeTwo({ connected: true, connectionType: 'cellular' });
    await probeTwo;
    resolveProbeOne({ connected: false, connectionType: 'wifi' });
    await probeOne;

    expect(transitions).toEqual([{ connected: true, connectionType: 'cellular', active: true }]);

    // Start a pre-disconnect probe, then run a full disconnect -> reconnect cycle before resolving it.
    let resolveStalePreDisconnect!: (value: { connected: boolean; connectionType: 'wifi' }) => void;
    vi.mocked(Network.getStatus)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStalePreDisconnect = resolve;
          }),
      )
      .mockResolvedValueOnce({ connected: false, connectionType: 'none' })
      .mockResolvedValueOnce({ connected: true, connectionType: 'cellular' });

    const staleProbe = probeNativeNetworkStatus();
    await probeNativeNetworkStatus({ suspectDisconnect: true });
    // Immediate manual probe while disconnect settle timer is pending fails closed without polling.
    await expect(probeNativeNetworkStatus()).resolves.toBeNull();

    await vi.waitFor(() => expect(getSettledNativeTransportGeneration()).not.toBeNull(), {
      timeout: 1_000,
    });

    resolveStalePreDisconnect({ connected: false, connectionType: 'wifi' });
    await expect(staleProbe).resolves.toBeNull();

    expect(transitions.at(-1)).toEqual({
      connected: true,
      connectionType: 'cellular',
      active: true,
    });
    expect(await isNativeNetworkConnected()).toBe(true);
  } finally {
    await sub.remove();
  }
});

it('blocks transient positive probes and redirect hops before a subsequent disconnect settles', async () => {
  vi.useFakeTimers();
  capacitorRuntime.native = true;
  try {
    vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: [],
    });
    const client = new KavitaClient('https://books.example.com', 'abc123');
    await expect(client.getBookSeries()).resolves.toEqual([]);
    const initialGeneration = getSettledNativeTransportGeneration();
    expect(initialGeneration).toBe(1);
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(1);

    // Hop 1 returns a 307 redirect while an untyped loss hint arrives and Network.getStatus()
    // transiently still reports connected Wi-Fi before radio teardown completes.
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });
    vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
      for (const listener of networkListeners) {
        listener({ connected: false } as never);
      }
      return {
        status: 307,
        headers: { Location: '/api/Series/v2/?PageNumber=1&PageSize=500' },
        data: '',
        url: '',
      };
    });

    await expect(client.getBookSeries()).rejects.toMatchObject({
      kind: 'network',
      transportDenied: true,
    });
    // Hop 2 was never sent despite Network.getStatus() transiently returning connected: true.
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);
    expect(getSettledNativeTransportGeneration()).toBeNull();

    // Advance partway into the 300ms settle window and fire a transient online event,
    // a window-online settle request, and a manual probe while getStatus is still positive.
    await vi.advanceTimersByTimeAsync(100);
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    requestNativeNetworkSettle();
    await expect(probeNativeNetworkStatus()).resolves.toBeNull();
    expect(getSettledNativeTransportGeneration()).toBeNull();
    await expect(client.getProgress(7)).rejects.toMatchObject({
      kind: 'network',
      transportDenied: true,
    });
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);

    // Subsequent disconnect arrives before the delayed handoff settle check completes.
    await vi.advanceTimersByTimeAsync(100);
    capacitorRuntime.connected = false;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS + 10);
    expect(getSettledNativeTransportGeneration()).toBeNull();
    expect(await isNativeNetworkConnected()).toBe(false);
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);

    // A cellular reconnect arriving while a disconnect handoff check is still pending waits the full 300ms window.
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await vi.advanceTimersByTimeAsync(50);
    capacitorRuntime.connected = true;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS - 1);
    expect(getSettledNativeTransportGeneration()).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    const settledCellularGen = getSettledNativeTransportGeneration();
    expect(settledCellularGen).toBeGreaterThan(initialGeneration!);

    vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
      status: 200,
      headers: {},
      url: '',
      data: [],
    });
    await expect(client.getBookSeries()).resolves.toEqual([]);
    expect(CapacitorHttp.request).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects redirect hops when settled transport generation changes mid-redirect', async () => {
  capacitorRuntime.native = true;
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: [],
  });

  const client = new KavitaClient('https://books.example.com', 'abc123');
  await expect(client.getBookSeries()).resolves.toEqual([]);
  const wifiGeneration = getSettledNativeTransportGeneration();
  expect(wifiGeneration).toBe(1);

  // During hop 1, transport completes an active-to-active handover from Wi-Fi to cellular.
  vi.mocked(Network.getStatus).mockResolvedValueOnce({
    connected: true,
    connectionType: 'cellular',
  });
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(async () => {
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await vi.waitFor(() => expect(getSettledNativeTransportGeneration()).toBe(2));
    return {
      status: 307,
      headers: { Location: '/api/Series/v2/?PageNumber=1&PageSize=500' },
      data: '',
      url: '',
    };
  });

  await expect(client.getBookSeries()).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(2);

  // A fresh request started on the new settled cellular generation succeeds.
  vi.mocked(CapacitorHttp.request).mockResolvedValueOnce({
    status: 200,
    headers: {},
    url: '',
    data: [],
  });
  await expect(client.getBookSeries()).resolves.toEqual([]);
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(3);
});

it('normalizes zoneless 7-tick progress timestamps and strips unread 0001-01-01 sentinels', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 7,
        pageNum: 14,
        bookScrollId: '//body/p[14]',
        lastModifiedUtc: '2026-09-04T10:00:00.1234567',
      }),
    })
    .mockResolvedValueOnce({
      ok: false,
      status: 502,
      headers: { get: () => null },
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 8,
        pageNum: 0,
        bookScrollId: null,
        lastModifiedUtc: '0001-01-01T00:00:00',
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 10,
        pageNum: 19,
        bookScrollId: '//body/p[19]',
        lastModifiedUtc: '2024-02-29T16:30:00+02:00',
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 11,
        pageNum: 22,
        bookScrollId: '//body/p[22]',
        lastModifiedUtc: '2026-02-30T10:00:00Z',
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 9,
        pageNum: 3,
        lastModifiedUtc: 12345,
      }),
    });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  const client = new KavitaClient('https://books.example.com', 'abc123');

  await expect(client.getProgress(7)).resolves.toEqual({
    libraryId: 1,
    seriesId: 2,
    volumeId: 3,
    chapterId: 7,
    pageNum: 14,
    bookScrollId: '//body/p[14]',
    lastModifiedUtc: '2026-09-04T10:00:00.123Z',
  });

  const unread = await client.getProgress(8);
  expect(unread).toEqual({
    libraryId: 1,
    seriesId: 2,
    volumeId: 3,
    chapterId: 8,
    pageNum: 0,
    bookScrollId: null,
  });
  expect(unread.lastModifiedUtc).toBeUndefined();

  await expect(client.getProgress(10)).resolves.toEqual({
    libraryId: 1,
    seriesId: 2,
    volumeId: 3,
    chapterId: 10,
    pageNum: 19,
    bookScrollId: '//body/p[19]',
    lastModifiedUtc: '2024-02-29T14:30:00.000Z',
  });

  const invalidCalendar = await client.getProgress(11);
  expect(invalidCalendar).toEqual({
    libraryId: 1,
    seriesId: 2,
    volumeId: 3,
    chapterId: 11,
    pageNum: 22,
    bookScrollId: '//body/p[22]',
  });
  expect(invalidCalendar.lastModifiedUtc).toBeUndefined();

  await expect(client.getProgress(9)).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it('probes Kavita account identity via /api/Account/refresh-account, handles omitted user id, and fails closed without polluting diagnostics on HTTP errors', async () => {
  const client = new KavitaClient('https://books.example.com', 'reader-key');

  vi.mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: 7, username: ' alice ', oidcId: ' oidc-sub-7 ' }),
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ username: 'reader-without-id' }),
    } as unknown as Response)
    .mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({}),
    } as unknown as Response);

  await expect(client.getAccountIdentity()).resolves.toEqual({
    userId: 7,
    username: 'alice',
    oidcId: 'oidc-sub-7',
  });
  await expect(client.getAccountIdentity()).resolves.toEqual({
    userId: null,
    username: 'reader-without-id',
    oidcId: null,
  });
  await expect(client.getAccountIdentity()).resolves.toBeNull();
  expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'web' })).not.toContain(
    '/api/Account/refresh-account',
  );

  const controller = new AbortController();
  controller.abort();
  await expect(client.getAccountIdentity(controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('enforces browser offline and beforeNativeRequest transport gates before attaching x-api-key or calling fetch across redirects', async () => {
  capacitorRuntime.native = false;
  const seenHeaders: Array<HeadersInit | undefined> = [];
  const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
    seenHeaders.push(init?.headers);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);

  // 1. navigator.onLine === false blocks browser requests before fetch or auth header attachment
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
  try {
    const offlineClient = new KavitaClient('https://books.example.com', 'browser-secret');
    await expect(offlineClient.testConnection()).rejects.toMatchObject({
      kind: 'network',
      transportDenied: true,
    });
    await expect(offlineClient.getAccountIdentity()).rejects.toMatchObject({
      kind: 'network',
      transportDenied: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  }

  // 2. Async beforeNativeRequest blocks mid-flight offline transition across redirect hop before attaching x-api-key
  let allowTransport = false;
  const gatedClient = new KavitaClient('https://books.example.com', 'browser-secret', async () => {
    return allowTransport;
  });
  await expect(gatedClient.getAccountIdentity()).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(fetchSpy).not.toHaveBeenCalled();

  // Redirect hop goes offline before hop 2 dispatches
  allowTransport = true;
  fetchSpy.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
    seenHeaders.push(init?.headers);
    allowTransport = false;
    return {
      ok: false,
      status: 302,
      type: 'basic',
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? 'https://books.example.com/kavita/api/Health' : null,
      },
      json: async () => ({}),
    } as unknown as Response;
  });
  await expect(gatedClient.getSeriesDetail(4)).rejects.toMatchObject({
    kind: 'network',
    transportDenied: true,
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(seenHeaders).toHaveLength(1);
});

it('preserves REQUEST_TIMEOUT_MS timeout errors for active saveProgress requests', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    vi.mocked(fetch).mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Timed out', 'AbortError')),
            { once: true },
          );
        }),
    );

    const client = new KavitaClient('https://books.example.com', 'abc123');
    const pending = expect(
      client.saveProgress(
        { libraryId: 1, seriesId: 2, volumeId: 3, chapterId: 4, pageNum: 10 },
        controller.signal,
      ),
    ).rejects.toMatchObject({
      kind: 'network',
      message: 'Kavita did not respond in time.',
    });

    await vi.advanceTimersByTimeAsync(12_000);
    await pending;
  } finally {
    vi.useRealTimers();
  }
});

it('resolves an already-dispatched native saveProgress write when it finishes with 2xx after caller abort', async () => {
  capacitorRuntime.native = true;
  const client = new KavitaClient('https://books.example.com', 'abc123');

  let resolvePost!: (response: {
    status: number;
    headers: Record<string, string>;
    url: string;
    data: string;
  }) => void;
  let markDispatched!: () => void;
  const postDispatched = new Promise<void>((resolve) => {
    markDispatched = resolve;
  });
  vi.mocked(CapacitorHttp.request).mockImplementationOnce(() => {
    markDispatched();
    return new Promise((resolve) => {
      resolvePost = resolve;
    });
  });

  const firstAbort = new AbortController();
  let firstSettled = false;
  const firstUpload = client
    .saveProgress(
      { libraryId: 1, seriesId: 2, volumeId: 3, chapterId: 4, pageNum: 10 },
      firstAbort.signal,
    )
    .then(() => {
      firstSettled = true;
    });

  await postDispatched;
  firstAbort.abort();
  await Promise.resolve();
  await Promise.resolve();
  // Must not settle early while the native HTTP request is still in flight.
  expect(firstSettled).toBe(false);

  resolvePost({ status: 200, headers: {}, url: '', data: '' });
  await expect(firstUpload).resolves.toBeUndefined();
  expect(firstSettled).toBe(true);
});
