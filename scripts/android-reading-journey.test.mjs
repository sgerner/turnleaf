import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBookLabel } from '../src/lib/a11y/book-labels.ts';
import { validateEpubArchive } from '../src/lib/downloads/epub-validation.ts';
import { setLocalePreference } from '../src/lib/i18n/index.svelte.ts';
import { createCdpClient } from './android-cdp.mjs';
import {
  attachNetworkMonitor,
  isOutboundWebViewRequest,
  JOURNEY_BOOK_AUTHOR,
  JOURNEY_BOOK_TITLE,
  JOURNEY_CHAPTER_HEADINGS,
  JOURNEY_LOCALE_PASSES,
  startFixture,
  turnUntilChapter,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
  setLocalePreference('system');
  while (fixtures.length > 0) {
    fixtures.pop()?.close();
  }
});

describe('Android reading journey fixture', () => {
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

  it('serves the valid UTF-8 multilingual EPUB, preserves UTF-8 metadata, and matches openBookLabel across en/hi/ja passes', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const headers = { 'x-api-key': 'turnleaf-ci-only', 'content-type': 'application/json' };
    const seriesResponse = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Series/v2?libraryId=1&pageNumber=1&pageSize=100`,
      { method: 'POST', headers, body: '{}' },
    );
    expect(seriesResponse.status).toBe(200);
    const seriesList = await seriesResponse.json();
    expect(seriesList[0]?.name).toBe(JOURNEY_BOOK_TITLE);

    const detailResponse = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=1`,
      { headers: { 'x-api-key': 'turnleaf-ci-only' } },
    );
    expect(detailResponse.status).toBe(200);
    const detail = await detailResponse.json();
    expect(detail.volumes[0]?.chapters[0]?.title).toBe(JOURNEY_BOOK_TITLE);
    expect(detail.volumes[0]?.chapters[0]?.writers[0]?.name).toBe(JOURNEY_BOOK_AUTHOR);

    const downloadResponse = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      { headers: { 'x-api-key': 'turnleaf-ci-only' } },
    );
    expect(downloadResponse.status).toBe(200);
    const epubBytes = new Uint8Array(await downloadResponse.arrayBuffer());
    await expect(
      validateEpubArchive(epubBytes.length, async (offset, length) =>
        epubBytes.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const view = new DataView(epubBytes.buffer, epubBytes.byteOffset, epubBytes.byteLength);
    let offset = 0;
    let chapter1 = '';
    while (offset + 30 <= epubBytes.length && view.getUint32(offset, true) === 0x04034b50) {
      const method = view.getUint16(offset + 8, true);
      const compressedSize = view.getUint32(offset + 18, true);
      const nameLength = view.getUint16(offset + 26, true);
      const extraLength = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(epubBytes.slice(offset + 30, offset + 30 + nameLength));
      const dataStart = offset + 30 + nameLength + extraLength;
      if (name === 'OEBPS/text/chapter1.xhtml') {
        const rawData = epubBytes.slice(dataStart, dataStart + compressedSize);
        const inflated = method === 8 ? new Uint8Array(inflateRawSync(rawData)) : rawData;
        chapter1 = new TextDecoder().decode(inflated);
        break;
      }
      offset = dataStart + compressedSize;
    }
    expect(chapter1).toContain('अध्याय १');
    expect(chapter1).toContain('ぎんこう');

    await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pageNum: 1, bookScrollId: '/body/div/p[1]' }),
    });
    expect(fixture.uploads).toHaveLength(1);
    fixture.resetForLocalePass();
    expect(fixture.uploads).toHaveLength(0);
    expect(fixture.downloads).toBe(0);
    expect(fixture.requestCount).toBe(0);

    for (const pass of JOURNEY_LOCALE_PASSES) {
      setLocalePreference(pass.lang);
      expect(
        openBookLabel({
          id: 'primary:1:1',
          title: JOURNEY_BOOK_TITLE,
          author: JOURNEY_BOOK_AUTHOR,
          series: JOURNEY_BOOK_TITLE,
          downloadPath: 'books/primary-1-1.epub',
          pages: 2,
          pagesRead: 1,
        }),
      ).toBe(pass.expectedOpenLabel);
    }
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
      if (expression.includes(JOURNEY_CHAPTER_HEADINGS[2])) {
        return page >= 2;
      }
      if (expression.includes('[data-reader-progress]')) {
        return page * 25;
      }
      if (expression.includes('[data-reader-next]')) {
        page += 1;
        return true;
      }
      return false;
    });

    await turnUntilChapter({ evaluate }, 2);
    expect(page).toBe(2);
  });
});
