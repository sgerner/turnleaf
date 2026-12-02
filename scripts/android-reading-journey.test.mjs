// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBookLabel } from '../src/lib/a11y/book-labels';
import {
  buildBookArchiveTarget,
  prepareDownloadedEpub,
  validateEpubArchive,
} from '../src/lib/downloads/epub-validation';
import { mapSeriesToBooks } from '../src/lib/kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../src/lib/kavita/normalization';
import { createCdpClient } from './android-cdp.mjs';
import {
  attachNetworkMonitor,
  isOutboundWebViewRequest,
  startFixture,
  turnUntilChapter,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.close();
  }
});

describe('Android reading journey fixture', () => {
  it('serves a multi-EPUB plus PDF chapter that maps to two disambiguated books and unwraps each inner EPUB', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const baseUrl = `http://127.0.0.1:${fixture.port}`;
    const headers = { 'x-api-key': fixture.key };

    const [seriesResponse, detailResponse, downloadResponse] = await Promise.all([
      fetch(`${baseUrl}/api/Series/v2`, { headers }),
      fetch(`${baseUrl}/api/Series/series-detail?seriesId=1`, { headers }),
      fetch(`${baseUrl}/api/Download/chapter?chapterId=1`, { headers }),
    ]);

    expect(downloadResponse.headers.get('content-type')).toBe('application/vnd.comicbook+zip');
    const series = normalizeSeriesPage(await seriesResponse.json())[0];
    const detail = normalizeSeriesDetail(await detailResponse.json());
    const books = mapSeriesToBooks('ci', series, detail);

    expect(books).toHaveLength(2);
    expect(books.map((book) => book.title)).toEqual([fixture.primaryTitle, fixture.companionTitle]);
    expect(openBookLabel(books[0])).toBe(fixture.primaryOpenLabel);
    expect(openBookLabel({ ...books[0], downloadPath: 'books/ci-1-1-1.epub', pagesRead: 1 })).toBe(
      fixture.primaryReadLabel,
    );
    expect(openBookLabel(books[1])).toBe(fixture.companionOpenLabel);
    expect(openBookLabel({ ...books[1], downloadPath: 'books/ci-1-1-2.epub', pagesRead: 1 })).toBe(
      fixture.companionReadLabel,
    );
    expect(books[0]).toMatchObject({
      id: 'ci:1:1:1',
      fileId: 1,
      pages: 2,
      fileSize: fixture.primaryByteSize,
      syncProgress: true,
      multiFileChapter: true,
    });
    expect(books[1]).toMatchObject({
      id: 'ci:1:1:2',
      pages: 2,
      fileSize: fixture.companionByteSize,
      syncProgress: false,
      multiFileChapter: true,
    });

    const outerArchive = new Uint8Array(await downloadResponse.arrayBuffer());
    for (const book of books) {
      const extracted = await prepareDownloadedEpub(
        outerArchive.length,
        async (offset, length) => outerArchive.slice(offset, offset + length),
        buildBookArchiveTarget(book, books),
      );
      expect(extracted).toBeDefined();
      expect(extracted?.length).toBe(book.fileSize);
      await expect(
        validateEpubArchive(extracted.length, async (offset, length) =>
          extracted.slice(offset, offset + length),
        ),
      ).resolves.toBeUndefined();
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
    const chapterResponse = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/chapter-cover?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(chapterResponse.status).toBe(200);
    expect(chapterResponse.headers.get('content-type')).toBe('image/png');
    expect(fixture.covers).toBe(2);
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
