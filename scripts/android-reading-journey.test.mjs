// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KavitaClient } from '../src/lib/kavita/client';
import { markBookCompleted, saveLocalProgress } from '../src/lib/database/database';
import { flushProgress } from '../src/lib/sync/sync';
import { createCdpClient } from './android-cdp.mjs';
import {
  attachNetworkMonitor,
  isOutboundWebViewRequest,
  startFixture,
  turnUntilChapter,
} from './android-reading-journey.mjs';

const STORAGE_KEY = 'turnleaf_browser_database_v1';

class MemoryStorage {
  values = new Map();
  clear() {
    this.values.clear();
  }
  getItem(key) {
    return this.values.get(key) ?? null;
  }
  removeItem(key) {
    this.values.delete(key);
  }
  setItem(key, value) {
    this.values.set(key, String(value));
  }
}

const book = {
  id: 'server:1:1',
  serverId: 'server',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 1,
  title: 'Turnleaf Journey Fixture',
  author: 'Turnleaf Test',
  series: 'Turnleaf Journey Fixture',
  descriptionHtml: null,
  format: 'epub',
  pages: 2,
  pagesRead: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

describe('Kavita ProgressDto journey fixture contract', () => {
  let fixture;

  beforeEach(async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      localStorage: storage,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        serverConfig: { id: 'server' },
        books: [{ ...book }],
        readingState: {},
        syncQueue: {},
        preferences: {},
      }),
    );
    fixture = await startFixture();
  });

  afterEach(() => {
    fixture?.close();
    vi.unstubAllGlobals();
  });

  it.each([
    { pageNum: 0, bookScrollId: '//body/DocFragment[1]/body/p[1]' },
    { pageNum: 0, bookScrollId: 'epubcfi(/6/2!/4/2)' },
    { pageNum: 3, bookScrollId: null },
  ])('rejects invalid progress payload %o with HTTP 400', async (override) => {
    const response = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: { 'x-api-key': 'turnleaf-ci-only', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        ...override,
      }),
    });
    expect(response.status).toBe(400);
  });

  it('enforces Kavita page-zero unstarted guard while flushProgress bootstraps and completes', async () => {
    const client = new KavitaClient(`http://127.0.0.1:${fixture.port}`, 'turnleaf-ci-only');
    await client.saveProgress({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 0,
      bookScrollId: '//body/p[2]',
    });
    expect(await client.getProgress(1)).toMatchObject({ pageNum: 0, bookScrollId: null });

    await saveLocalProgress(book, 'epubcfi(/6/2!/4/4)', '//body/p[2]', 0.25, 0);
    await flushProgress(client, 'server');
    expect(await client.getProgress(1)).toMatchObject({ pageNum: 0, bookScrollId: '//body/p[2]' });

    await markBookCompleted(book);
    await flushProgress(client, 'server');
    expect(await client.getProgress(1)).toMatchObject({ pageNum: 2, bookScrollId: null });
  });
});

describe('Android reading journey fixture', () => {
  const fixtures = [];

  afterEach(() => {
    while (fixtures.length > 0) {
      fixtures.pop()?.close();
    }
  });

  it('serves series covers as PNG with zero 404 responses and enforces the API key', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const unauthorized = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
    );
    expect(unauthorized.status).toBe(401);

    const response = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(fixture.covers).toBe(1);
    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('tracks cross-origin redirect isolation for cover and EPUB endpoints', async () => {
    const fixture = await startFixture({ crossOriginRedirects: true });
    fixtures.push(fixture);

    const coverRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(coverRedirect.status).toBe(302);
    expect(coverRedirect.headers.get('location')).toBe(
      `http://127.0.0.1:${fixture.foreignPort}/api/Image/series-cover?seriesId=1`,
    );

    const downloadRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(downloadRedirect.status).toBe(302);
    expect(downloadRedirect.headers.get('location')).toBe(
      `http://127.0.0.1:${fixture.foreignPort}/api/Download/chapter?chapterId=1`,
    );
    expect(fixture.coverRedirects).toBe(1);
    expect(fixture.downloadRedirects).toBe(1);
    expect(fixture.foreignRequests).toEqual([]);
    expect(fixture.foreignAuthHeaders).toBe(0);

    await fetch(`http://127.0.0.1:${fixture.foreignPort}/probe`);
    expect(fixture.foreignRequests).toEqual(['/probe']);
    expect(fixture.foreignAuthHeaders).toBe(0);

    await fetch(`http://127.0.0.1:${fixture.foreignPort}/probe-auth`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(fixture.foreignRequests).toEqual(['/probe', '/probe-auth']);
    expect(fixture.foreignAuthHeaders).toBe(1);
  });

  it('tracks requestCount and inFlightRequests until request bodies finish', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    expect(fixture.requestCount).toBe(0);
    expect(fixture.inFlightRequests).toBe(0);

    const portalProbe = await fetch(`http://127.0.0.1:${fixture.port}/connectivity-check`);
    expect(portalProbe.status).toBe(503);
    expect(fixture.requestCount).toBe(0);
    expect(fixture.inFlightRequests).toBe(0);

    let releaseBody;
    const bodyGate = new Promise((resolve) => {
      releaseBody = resolve;
    });
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"chapterId":1,'));
        await bodyGate;
        controller.enqueue(new TextEncoder().encode('"pageNum":1}'));
        controller.close();
      },
    });

    const uploadPromise = fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'turnleaf-ci-only',
      },
      body: stream,
      duplex: 'half',
    });

    const deadline = Date.now() + 2_000;
    while (fixture.inFlightRequests === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fixture.requestCount).toBe(1);
    expect(fixture.inFlightRequests).toBe(1);

    releaseBody();
    const response = await uploadPromise;
    expect(response.status).toBe(200);
    expect(fixture.requestCount).toBe(1);
    expect(fixture.inFlightRequests).toBe(0);
    expect(fixture.uploads).toEqual([{ chapterId: 1, pageNum: 1 }]);
  });

  it('flags outbound HTTP/HTTPS WebView requests while allowing bundled Capacitor and blob URLs', () => {
    expect(
      isOutboundWebViewRequest('https://api.github.com/repos/sgerner/turnleaf/releases/latest'),
    ).toBe(true);
    expect(isOutboundWebViewRequest('http://127.0.0.1:41234/api/Series/v2')).toBe(true);
    expect(isOutboundWebViewRequest('http://localhost:5000/api/Health')).toBe(true);
    expect(isOutboundWebViewRequest('https://localhost/index.html')).toBe(false);
    expect(
      isOutboundWebViewRequest('https://localhost/_capacitor_file_/data/user/0/files/cover.png'),
    ).toBe(false);
    expect(isOutboundWebViewRequest('blob:https://localhost/chapter-1')).toBe(false);
    expect(isOutboundWebViewRequest('data:image/png;base64,AAAA')).toBe(false);
  });

  it('enables CDP Network.enable and fails when offline reloads emit HTTP or HTTPS requests', async () => {
    class FakeSocket extends EventTarget {
      sent = [];
      send(raw) {
        const msg = JSON.parse(raw);
        this.sent.push(msg);
        if (msg.method === 'Network.enable') {
          queueMicrotask(() => this.emit({ id: msg.id, result: {} }));
        }
      }
      emit(payload) {
        const event = new Event('message');
        Object.defineProperty(event, 'data', { value: JSON.stringify(payload) });
        this.dispatchEvent(event);
      }
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }

    const socket = new FakeSocket();
    const cdp = createCdpClient(socket);
    const monitor = await attachNetworkMonitor(cdp);
    expect(socket.sent).toEqual([{ id: 1, method: 'Network.enable', params: {} }]);

    socket.emit({
      method: 'Network.requestWillBeSent',
      params: { request: { url: 'https://localhost/index.html' } },
    });
    socket.emit({
      method: 'Network.requestWillBeSent',
      params: { request: { url: 'blob:https://localhost/1' } },
    });
    expect(() => monitor.assertNoOfflineRequests('offline reload')).not.toThrow();

    socket.emit({
      method: 'Network.requestWillBeSent',
      params: { request: { url: 'https://api.github.com/repos/sgerner/turnleaf/releases/latest' } },
    });
    expect(() => monitor.assertNoOfflineRequests('offline reload')).toThrow(
      /outbound WebView requests during offline reload.*api\.github\.com/,
    );

    monitor.clear();
    expect(() => monitor.assertNoOfflineRequests('offline reload')).not.toThrow();
    monitor.dispose();
    cdp.close();
  });

  it('turns across multiple pages in chapter 1 until chapter 2 is visible', async () => {
    let page = 0;
    const evaluate = vi.fn(async (expression) => {
      if (expression.includes("textContent === 'Chapter 2'")) {
        return page >= 2;
      }
      if (expression.includes('.reader-progress')) {
        return page * 25;
      }
      if (expression.includes('Next page')) {
        page += 1;
        return true;
      }
      return false;
    });

    await turnUntilChapter({ evaluate }, 2);
    expect(page).toBe(2);
  });
});
