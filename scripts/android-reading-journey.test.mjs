import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCdpClient } from './android-cdp.mjs';
import { openBookLabel } from '../src/lib/a11y/book-labels';
import { reconcileBooksInTransaction } from '../src/lib/database/database';
import { createMemorySqliteDatabase } from '../src/lib/database/fixtures/sqlite-test-adapter';
import { testServer } from '../src/lib/database/fixtures/test-records';
import {
  inspectDownloadedChapterResponse,
  validateEpubArchive,
} from '../src/lib/downloads/epub-validation';
import {
  hasCompleteSeriesSummary,
  mapSeriesToBooks,
  partitionSeriesDelta,
  toSeriesFingerprint,
} from '../src/lib/kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../src/lib/kavita/normalization';
import { resolveContinueReading } from '../src/lib/library/continue-reading';
import { NOTES_BACKUP_VERSION } from '../src/lib/reader/note-meta';
import {
  EXPECTED_BACKUP_VERSION,
  assertLaunchMode,
  attachNetworkMonitor,
  chapterIsolated,
  chapterLinkClick,
  chapterPosition,
  continueReadingNextVolume,
  createExternalPickerReturnCheck,
  createJourneyChapterArchive,
  createJourneyEpub,
  excursionControlsVisible,
  findUiNodeCenterByText,
  followChapterLinkExcursion,
  installCspMonitor,
  isAppWindowFocused,
  isExternalPickerFocused,
  isLaterChapterPosition,
  isSameChapterPosition,
  isOutboundWebViewRequest,
  jumpViaContents,
  mixedFormatSeriesTitle,
  mixedFormatVolumeOneTitle,
  mixedFormatVolumeTwoTitle,
  multiEpubChapterTitle,
  multiEpubPrimaryFileName,
  multiEpubSeriesTitle,
  multiEpubSiblingFileName,
  readSqliteSeriesFingerprints,
  returnFromExcursion,
  rtlBookTitle,
  seriesTitle,
  setReaderFontSize,
  settledChapter,
  startFixture,
  stepBackToChapter,
  styledChapter,
  title,
  triggerManualReaderSync,
  turnUntilBookEnd,
  turnUntilChapter,
  turnUntilMidChapter,
  verticalBookTitle,
  volumeTwoTitle,
  waitForDisconnectedState,
  waitForStableChapterPosition,
  waitForStableCompletionUpload,
  waitForStableMidChapterPosition,
  waitForStablePassageUpload,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.close();
  }
});

function createJourneyWindow({
  chapter = 1,
  dpr = 1,
  headingBorderWidth = '2px',
  headingBorderColor = 'rgb(180, 83, 9)',
  headingFontFamily = "'TurnleafSample', Georgia, serif",
  leadBorderWidth = '3px',
  leadBorderColor = 'rgb(180, 83, 9)',
  fontStatus = 'loaded',
  csp = "default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:",
  bodyHtml = '',
  localAudio = null,
  embeddedAudio = null,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const heading = { textContent: `Chapter ${chapter}` };
  const lead = {};
  const metaCsp = { getAttribute: (name) => (name === 'content' ? csp : null) };
  const load = vi.fn().mockResolvedValue([]);
  const fonts = Object.assign([{ family: "'TurnleafSample'", status: fontStatus }], {
    ready: Promise.resolve(),
    load,
  });
  const contentDocument = {
    fonts,
    documentElement: new window.DOMParser().parseFromString(
      `<html><head></head><body><h1>Chapter ${chapter}</h1>${bodyHtml}</body></html>`,
      'text/html',
    ).documentElement,
    querySelector: (selector) => {
      if (selector === 'h1') return heading;
      if (selector === 'p.lead') return lead;
      if (selector === 'meta[http-equiv="Content-Security-Policy"]') return metaCsp;
      if (selector === '#local-audio') return localAudio;
      if (selector === '#embedded-audio') return embeddedAudio;
      return null;
    },
  };
  const contentWindow = {
    devicePixelRatio: dpr,
    getComputedStyle: (element) => {
      if (element === heading) {
        return {
          borderBottomWidth: headingBorderWidth,
          borderBottomColor: headingBorderColor,
          fontFamily: headingFontFamily,
        };
      }
      return {
        borderLeftWidth: leadBorderWidth,
        borderLeftColor: leadBorderColor,
      };
    },
  };
  const frame = window.document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  Object.defineProperty(frame, 'contentDocument', { value: contentDocument });
  Object.defineProperty(frame, 'contentWindow', { value: contentWindow });
  window.document.body.appendChild(frame);
  return window;
}

describe('Android reading journey fixture', () => {
  it('captures a chapter page, visible paragraph, and persisted progress', () => {
    const window = new JSDOM('<div class="reader-progress" aria-valuenow="62"></div>', {
      runScripts: 'outside-only',
    }).window;
    const frame = window.document.createElement('iframe');
    window.document.body.append(frame);
    const doc = frame.contentDocument;
    doc.body.innerHTML = '<h1>Chapter 2</h1><p>First passage</p><p>Saved passage text</p>';
    Object.defineProperty(doc.documentElement, 'clientWidth', { configurable: true, value: 100 });
    Object.defineProperty(doc.documentElement, 'clientHeight', { configurable: true, value: 400 });
    doc.documentElement.scrollLeft = 140;
    doc.body.scrollLeft = 140;
    const paragraphs = doc.body.querySelectorAll('p');
    paragraphs[0].getClientRects = () => [];
    paragraphs[1].getClientRects = () => [{ left: 0, right: 80, top: 40, bottom: 80 }];

    expect(window.eval(chapterPosition(2))).toEqual({
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 2,
      passage: 'Saved passage text',
      progress: 62,
    });
    window.close();
  });

  it('requires a later page or paragraph and matches the same restored checkpoint', () => {
    const firstPage = {
      chapter: 2,
      pageIndex: 0,
      paragraphIndex: 1,
      passage: 'First passage',
      progress: 50,
    };
    const laterPage = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 2,
      passage: 'Saved passage',
      progress: 58,
    };

    expect(isLaterChapterPosition(firstPage, firstPage)).toBe(false);
    expect(isLaterChapterPosition(firstPage, laterPage)).toBe(true);
    expect(isSameChapterPosition(laterPage, { ...laterPage })).toBe(true);
    expect(isSameChapterPosition(laterPage, { ...laterPage, paragraphIndex: 1 })).toBe(false);
  });

  it('turns until the Android journey reaches a mid-chapter checkpoint', async () => {
    const firstPage = {
      chapter: 2,
      pageIndex: 0,
      paragraphIndex: 1,
      passage: 'First passage',
      progress: 50,
    };
    const laterPage = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 2,
      passage: 'Saved passage',
      progress: 58,
    };
    const positions = [firstPage, laterPage];
    let reportedSamples = 0;
    const web = {
      evaluate: async (expression) => {
        if (expression === chapterPosition(2)) {
          if (positions.length === 1) expect(reportedSamples).toBe(2);
          return positions.shift() ?? laterPage;
        }
        if (expression === 'document.title') return 'Chapter 2 · page 1 · Turnleaf';
        if (expression.includes('document.title !==')) return ++reportedSamples === 2;
        return true;
      },
    };

    await expect(turnUntilMidChapter(web, 2)).resolves.toEqual(laterPage);
  });

  it('waits through a transient restore checkpoint before accepting the stable position', async () => {
    const expected = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 2,
      passage: 'Saved passage',
      progress: 58,
    };
    const positions = [
      expected,
      { ...expected, progress: 50 },
      expected,
      expected,
      expected,
      expected,
    ];
    let sampleCount = 0;
    const web = {
      evaluate: async () => positions[sampleCount++] ?? expected,
    };

    await expect(waitForStableChapterPosition(web, 2, expected)).resolves.toEqual(expected);
    expect(sampleCount).toBe(6);
  });

  it('waits for the restored passage to remain the latest progress upload', async () => {
    const path = '/body/p[2]';
    const uploads = [{ chapterId: 1, pageNum: 1, bookScrollId: `/${path}` }];

    await expect(waitForStablePassageUpload(uploads, 0, path, 1)).resolves.toEqual(uploads[0]);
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

    for (const coverPath of [
      '/api/Image/chapter-cover?chapterId=1&rev=abc',
      '/api/Image/volume-cover?volumeId=1&rev=abc',
    ]) {
      const perBookResponse = await fetch(`http://127.0.0.1:${fixture.port}${coverPath}`, {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      });
      expect(perBookResponse.status).toBe(200);
      expect(perBookResponse.headers.get('content-type')).toBe('image/png');
    }

    expect(fixture.covers).toBe(3);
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

    fixture.setCrossOriginRedirects(false);
    const sameOriginCoverRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(sameOriginCoverRedirect.status).toBe(302);
    expect(sameOriginCoverRedirect.headers.get('location')).toBe(
      '/cdn/Cover%20[Vol.1].png?edition={abc-123}',
    );
    const followedCover = await fetch(
      `http://127.0.0.1:${fixture.port}${sameOriginCoverRedirect.headers.get('location')}`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(followedCover.status).toBe(200);
    expect(followedCover.headers.get('content-type')).toBe('image/png');

    const sameOriginDownloadRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(sameOriginDownloadRedirect.status).toBe(302);
    expect(sameOriginDownloadRedirect.headers.get('location')).toBe(
      '/cdn/Book%20[Vol.1].epub?edition={abc-123}',
    );
    const followedEpub = await fetch(
      `http://127.0.0.1:${fixture.port}${sameOriginDownloadRedirect.headers.get('location')}`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(followedEpub.status).toBe(200);
    expect(followedEpub.headers.get('content-type')).toBe('application/epub+zip');
    expect(fixture.sameOriginCoverRedirects).toBe(1);
    expect(fixture.sameOriginDownloadRedirects).toBe(1);
    expect(fixture.covers).toBe(1);
    expect(fixture.downloads).toBe(1);
    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('builds a valid styled EPUB containing hostile subresource and escaped CSS vectors and records leaks', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const epub = createJourneyEpub(`http://127.0.0.1:${fixture.port}/hostile`);
    await expect(
      validateEpubArchive(epub.length, async (offset, length) =>
        epub.subarray(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const archiveText = epub.toString('utf8');
    expect(archiveText).toContain('TurnleafSample');
    expect(archiveText).toContain('/hostile/img-src.png');
    expect(archiveText).toContain('/hostile/img-srcset.png');
    expect(archiveText).toContain('/hostile/svg-image.png');
    expect(archiveText).toContain('/hostile/audio-src.mp3');
    expect(archiveText).toContain('/hostile/video-src.mp4');
    expect(archiveText).toContain('/hostile/video-poster.png');
    expect(archiveText).toContain('/hostile/inline-bg.png');
    expect(archiveText).toContain('/hostile/packaged-bg.png');
    expect(archiveText).toContain('/hostile/packaged-import.css');
    expect(archiveText).toContain('/hostile/escaped-packaged-import.css');
    expect(archiveText).toContain('/hostile/escaped-bg.png');
    expect(archiveText).toContain('id="chapter1-link" href="chapter1.xhtml"');
    expect(fixture.hostileRequests).toEqual([]);

    const simulatedLeak = await fetch(`http://127.0.0.1:${fixture.port}/hostile/img-src.png`);
    expect(simulatedLeak.status).toBe(204);
    expect(fixture.hostileRequests).toEqual(['/hostile/img-src.png']);

    const connectivityProbe = await fetch(`http://127.0.0.1:${fixture.port}/connectivity-check`);
    expect(connectivityProbe.status).toBe(503);
    expect(fixture.notFoundPaths).toEqual([]);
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

    await expect(turnUntilChapter({ evaluate }, 2)).resolves.toBeUndefined();
    expect(page).toBe(2);
  });

  it('activates chapter links, Contents jumps, reader font size, excursion probes, and manual Sync', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <button aria-label="Show reading controls"></button>
        <button aria-label="Contents"></button>
        <button aria-label="Text, reading appearance"></button>
        <button data-reader-focus="sync-latest"></button>
        <div id="reader-contents"><button>Chapter 2</button></div>
        <div id="reader-appearance">
          <input aria-label="Text size" value="18" />
          <button aria-label="Close reading appearance"></button>
        </div>
        <div aria-label="Reading excursion controls"></div>
      </body></html>`,
      { runScripts: 'outside-only' },
    );
    const frame = dom.window.document.createElement('iframe');
    dom.window.document.body.appendChild(frame);
    frame.contentDocument.body.innerHTML =
      '<h1>Chapter 2</h1><p style="font-size: 34px"><a id="chapter1-link" href="chapter1.xhtml">Previous</a></p>';

    const linkClicked = vi.fn();
    frame.contentDocument.querySelector('#chapter1-link').addEventListener('click', (event) => {
      event.preventDefault();
      linkClicked();
    });
    const tocClicked = vi.fn();
    dom.window.document
      .querySelector('#reader-contents button')
      .addEventListener('click', tocClicked);
    const syncClicked = vi.fn();
    dom.window.document
      .querySelector('[data-reader-focus="sync-latest"]')
      .addEventListener('click', syncClicked);

    const web = {
      evaluate: async (expression) => dom.window.eval(expression),
    };

    expect(await web.evaluate(excursionControlsVisible)).toBe(true);
    expect(await web.evaluate(chapterLinkClick(2, '#chapter1-link'))).toBe(true);
    expect(linkClicked).toHaveBeenCalledOnce();

    await jumpViaContents(web, 'Chapter 2');
    expect(tocClicked).toHaveBeenCalledOnce();

    await setReaderFontSize(web, 2, 34);
    expect(dom.window.document.querySelector('[aria-label="Text size"]').value).toBe('34');

    await triggerManualReaderSync(web);
    expect(syncClicked).toHaveBeenCalledOnce();

    dom.window.document.querySelector('[aria-label="Reading excursion controls"]').remove();
    expect(await web.evaluate(excursionControlsVisible)).toBe(false);
    dom.window.close();
  });

  it('clicks link, Return, and Previous page triggers once and waits for settled chapter title', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><head><title>Turnleaf CI EPUB · Chapter 1 · page 1 · Turnleaf</title></head><body>
        <button aria-label="Previous page"></button>
      </body></html>`,
      { runScripts: 'outside-only' },
    );
    const frame = dom.window.document.createElement('iframe');
    dom.window.document.body.appendChild(frame);
    frame.contentDocument.body.innerHTML =
      '<h1>Chapter 1</h1><p><a id="internal-link" href="chapter2.xhtml">Jump</a></p>';

    const web = {
      evaluate: async (expression) => dom.window.eval(expression),
    };

    expect(await web.evaluate(settledChapter(1))).toBe(true);
    frame.contentDocument.body.innerHTML = '<h1>Chapter 2</h1>';
    expect(await web.evaluate(settledChapter(2))).toBe(false);
    dom.window.document.title = 'Turnleaf CI EPUB · Chapter 1 · page 1 · Turnleaf';
    frame.contentDocument.body.innerHTML =
      '<h1>Chapter 1</h1><p><a id="internal-link" href="chapter2.xhtml">Jump</a></p>';

    let linkClicks = 0;
    frame.contentDocument.querySelector('#internal-link').addEventListener('click', (event) => {
      event.preventDefault();
      linkClicks += 1;
      frame.contentDocument.body.innerHTML = '<h1>Chapter 2</h1>';
      setTimeout(() => {
        const bar = dom.window.document.createElement('div');
        bar.setAttribute('aria-label', 'Reading excursion controls');
        const returnButton = dom.window.document.createElement('button');
        returnButton.setAttribute('aria-label', 'Return to previous reading location at 15%');
        returnButton.addEventListener('click', () => {
          returnClicks += 1;
          frame.contentDocument.body.innerHTML = '<h1>Chapter 1</h1>';
          setTimeout(() => {
            bar.remove();
            dom.window.document.title = 'Turnleaf CI EPUB · Chapter 1 · page 1 · Turnleaf';
          }, 300);
        });
        bar.appendChild(returnButton);
        dom.window.document.body.appendChild(bar);
        dom.window.document.title = 'Turnleaf CI EPUB · Chapter 2 · page 1 · Turnleaf';
      }, 300);
    });

    let returnClicks = 0;
    let prevClicks = 0;
    dom.window.document
      .querySelector('[aria-label="Previous page"]')
      .addEventListener('click', () => {
        prevClicks += 1;
        frame.contentDocument.body.innerHTML = '<h1>Chapter 1</h1>';
        setTimeout(() => {
          dom.window.document.title = 'Turnleaf CI EPUB · Chapter 1 · page 2 · Turnleaf';
        }, 300);
      });

    await followChapterLinkExcursion(web, 1, '#internal-link', 2);
    expect(linkClicks).toBe(1);
    expect(await web.evaluate(settledChapter(2))).toBe(true);

    await returnFromExcursion(web, 1);
    expect(returnClicks).toBe(1);
    expect(await web.evaluate(settledChapter(1))).toBe(true);

    frame.contentDocument.body.innerHTML = '<h1>Chapter 2</h1>';
    dom.window.document.title = 'Turnleaf CI EPUB · Chapter 2 · page 1 · Turnleaf';
    await stepBackToChapter(web, 1);
    expect(prevClicks).toBe(1);
    expect(await web.evaluate(settledChapter(1))).toBe(true);

    dom.window.close();
  });

  it('serves unauthenticated 503 connectivity checks without recording offline or 404 requests', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    fixture.setOffline(true);
    const check = await fetch(`http://127.0.0.1:${fixture.port}/connectivity-check`);
    expect(check.status).toBe(503);
    expect(fixture.offlineRequests).toEqual([]);
    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('serves a two-volume series, tracks final-page completion uploads, and verifies Volume 2 continuation', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const headers = { 'x-api-key': 'turnleaf-ci-only' };

    const detailBefore = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=1`, {
        headers,
      })
    ).json();
    expect(detailBefore.volumes).toHaveLength(2);
    expect(detailBefore.volumes[0].chapters[0]).toMatchObject({
      id: 1,
      title,
      pages: 2,
      pagesRead: 0,
    });
    expect(detailBefore.volumes[1].chapters[0]).toMatchObject({
      id: 2,
      title: volumeTwoTitle,
      pages: 2,
      pagesRead: 0,
    });

    let progressPercent = 50;
    const web = {
      evaluate: vi.fn(async (expression) => {
        if (expression.includes('.reader-progress')) return progressPercent;
        if (expression.includes('Next page')) {
          progressPercent = Math.min(100, progressPercent + 25);
          return true;
        }
        return false;
      }),
    };
    await expect(turnUntilBookEnd(web)).resolves.toBe(100);

    await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        pageNum: 2,
        bookScrollId: '//body/p[12]',
      }),
    });
    await expect(waitForStableCompletionUpload(fixture.uploads, 0, 2)).resolves.toMatchObject({
      chapterId: 1,
      pageNum: 2,
      bookScrollId: '//body/p[12]',
    });

    const chapterOneProgress = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=1`, {
        headers,
      })
    ).json();
    const chapterTwoProgress = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=2`, {
        headers,
      })
    ).json();
    expect(chapterOneProgress.pageNum).toBe(2);
    expect(chapterTwoProgress.pageNum).toBe(0);

    const dom = new JSDOM(
      `<main>
        <div data-continue-reading-banner>
          <button type="button" data-continue-reading>
            <span>
              <span><span>Continue reading · Next volume</span></span>
              <span data-continue-title>${volumeTwoTitle}</span>
            </span>
          </button>
          <button type="button" data-continue-book-actions></button>
        </div>
        <article>
          <button data-book-open aria-label="Open ${volumeTwoTitle}, 0% complete"></button>
        </article>
      </main>`,
      { runScripts: 'outside-only' },
    );
    expect(dom.window.eval(continueReadingNextVolume(volumeTwoTitle, title))).toBe(true);

    const unfinishedCard = dom.window.document.createElement('button');
    unfinishedCard.setAttribute('data-book-open', '');
    unfinishedCard.setAttribute('aria-label', `Open ${title}, ${seriesTitle}, 50% complete`);
    dom.window.document.querySelector('main').append(unfinishedCard);
    expect(dom.window.eval(continueReadingNextVolume(volumeTwoTitle, title))).toBe(false);
    dom.window.close();

    const reviews = await fetch(`http://127.0.0.1:${fixture.port}/api/Review/all?userId=1`, {
      headers,
    });
    expect(reviews.status).toBe(200);
    expect(await reviews.json()).toEqual([]);

    const seriesJson = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2`, { headers })
    ).json();
    const mappedBooks = mapSeriesToBooks(
      'ci-server',
      normalizeSeriesPage(seriesJson)[0],
      normalizeSeriesDetail(detailBefore),
    );
    expect(mappedBooks).toHaveLength(2);
    const downloadedMidVolumeOne = {
      ...mappedBooks[0],
      downloadPath: 'books/ci-vol1.epub',
      pagesRead: 1,
    };
    expect(openBookLabel(downloadedMidVolumeOne)).toBe(
      `Open ${title}, ${seriesTitle}, downloaded for offline reading, 50% complete, 21 KB`,
    );

    const startPage = {
      chapter: 2,
      pageIndex: 0,
      paragraphIndex: 1,
      passage: 'Start passage',
      progress: 50,
    };
    const midCandidate = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 2,
      passage: 'Mid passage',
      progress: 60,
    };
    const midSamples = [
      { ...midCandidate, progress: 100 },
      midCandidate,
      midCandidate,
      midCandidate,
      midCandidate,
    ];
    let midIdx = 0;
    await expect(
      waitForStableMidChapterPosition(
        { evaluate: async () => midSamples[midIdx++] ?? midCandidate },
        2,
        startPage,
      ),
    ).resolves.toEqual(midCandidate);
    expect(midIdx).toBe(5);
  });

  it('emits created on /api/Series/v2 without lastModifiedUtc, persists series_fingerprints in SQLite, and reconciles delta and manual refreshes', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const rawSeriesRes = await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(rawSeriesRes.status).toBe(200);
    const rawSeries = await rawSeriesRes.json();
    expect(rawSeries).toHaveLength(1);
    expect(rawSeries[0]).toMatchObject({
      id: 1,
      libraryId: 1,
      name: 'Turnleaf CI EPUB Series',
      pages: 4,
      pagesRead: 0,
      created: '2026-09-01T00:00:00Z',
      lastChapterAddedUtc: '2026-09-01T00:00:00Z',
    });
    expect('lastModifiedUtc' in rawSeries[0]).toBe(false);

    const { db, adapter } = await createMemorySqliteDatabase(testServer);
    try {
      const sqliteWeb = {
        evaluate: async (expression) => {
          const fakeWindow = {
            Capacitor: {
              Plugins: {
                CapacitorSQLite: {
                  query: ({ statement, values }) => adapter.query(statement, values),
                },
              },
            },
          };
          return Function('Capacitor', `return (${expression});`)(fakeWindow.Capacitor);
        },
      };

      const fetchSeriesList = async () => {
        const res = await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2?pageNumber=1`, {
          headers: { 'x-api-key': 'turnleaf-ci-only' },
        });
        expect(res.status).toBe(200);
        return normalizeSeriesPage(await res.json(), new Set([1]));
      };
      const fetchSeriesDetail = async (seriesId) => {
        const res = await fetch(
          `http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=${seriesId}`,
          {
            headers: { 'x-api-key': 'turnleaf-ci-only' },
          },
        );
        expect(res.status).toBe(200);
        return normalizeSeriesDetail(await res.json());
      };

      const initialSeries = await fetchSeriesList();
      expect(initialSeries).toHaveLength(1);
      expect(hasCompleteSeriesSummary(initialSeries[0])).toBe(true);

      const initialDetail = await fetchSeriesDetail(1);
      const initialBooks = mapSeriesToBooks(testServer.id, initialSeries[0], initialDetail);
      expect(
        openBookLabel({
          ...initialBooks[0],
          downloadPath: 'books/field-notes.epub',
          pagesRead: 1,
        }),
      ).toBe(
        'Open Turnleaf CI EPUB, Turnleaf CI EPUB Series, downloaded for offline reading, 50% complete, 21 KB',
      );
      await reconcileBooksInTransaction(
        adapter,
        testServer.id,
        initialBooks,
        '2026-09-02T00:00:00.000Z',
        false,
        null,
        {
          seriesFingerprints: [toSeriesFingerprint(initialSeries[0])],
        },
      );

      const storedFingerprints = await readSqliteSeriesFingerprints(sqliteWeb);
      expect(storedFingerprints).toHaveLength(1);
      expect(storedFingerprints[0]).toMatchObject({
        server_id: testServer.id,
        series_id: 1,
        library_id: 1,
        name: 'Turnleaf CI EPUB Series',
        format: 3,
        pages: 4,
        pages_read: 0,
        created: '2026-09-01T00:00:00Z',
        last_chapter_added_utc: '2026-09-01T00:00:00Z',
      });

      // Unchanged automatic delta refresh skips getSeriesDetail
      const detailCountBeforeDelta = fixture.seriesDetailRequests;
      const unchangedSeries = await fetchSeriesList();
      const fingerprintMap = new Map(
        storedFingerprints.map((row) => [
          Number(row.series_id),
          {
            seriesId: Number(row.series_id),
            libraryId: Number(row.library_id),
            name: row.name === null ? undefined : String(row.name),
            format: Number(row.format),
            pages: Number(row.pages),
            pagesRead: row.pages_read === null ? undefined : Number(row.pages_read),
            created: String(row.created),
            latestReadDate: String(row.latest_read_date),
            lastChapterAddedUtc: String(row.last_chapter_added_utc),
            ...(row.cover_token ? { coverToken: String(row.cover_token) } : {}),
          },
        ]),
      );
      const syncState = {
        fingerprints: fingerprintMap,
        seriesIdsWithBooks: new Set([1]),
      };
      const deltaUnchanged = partitionSeriesDelta(unchangedSeries, syncState);
      expect(deltaUnchanged.seriesToFetch).toEqual([]);
      expect([...deltaUnchanged.unchangedSeriesIds]).toEqual([1]);
      expect(deltaUnchanged.allLocalSeriesUnchanged).toBe(true);
      expect(fixture.seriesDetailRequests).toBe(detailCountBeforeDelta);

      // Mutate chapters in series-detail without changing SeriesDto summary fields:
      // delta refresh still sees unchanged summary, while manual bypass refresh fetches series-detail and adds chapter 2
      fixture.setExtraChapter(true);
      const seriesWithExtraChapter = await fetchSeriesList();
      expect(partitionSeriesDelta(seriesWithExtraChapter, syncState).seriesToFetch).toEqual([]);

      const addedDetail = await fetchSeriesDetail(1);
      await reconcileBooksInTransaction(
        adapter,
        testServer.id,
        mapSeriesToBooks(testServer.id, seriesWithExtraChapter[0], addedDetail),
        '2026-09-03T00:00:00.000Z',
        false,
        null,
        {
          seriesFingerprints: [toSeriesFingerprint(seriesWithExtraChapter[0])],
        },
      );
      const booksAfterAdd = (
        await adapter.query(
          'SELECT id, title, remote_available FROM books WHERE server_id = ? ORDER BY id ASC',
          [testServer.id],
        )
      ).values;
      expect(booksAfterAdd.map((row) => row.id)).toEqual([
        'server:1:1',
        'server:1:2',
        'server:1:3',
      ]);

      // Mark chapter 1 downloaded, then delete the added chapter and revise chapter 1 with unchanged SeriesDto summary:
      // manual refresh evicts the deleted chapter, keeps volume 2, and preserves the old download offline when identity changes.
      await adapter.run(
        `UPDATE books SET download_path = 'books/field-notes.epub', download_status = 'available', file_size = 2048 WHERE id = ?`,
        ['server:1:1'],
      );
      fixture.setExtraChapter(false);
      fixture.setChapterTitle('Turnleaf CI EPUB (Revised)');

      const editedSeries = await fetchSeriesList();
      const editedDetail = await fetchSeriesDetail(1);
      const editedBooks = mapSeriesToBooks(testServer.id, editedSeries[0], editedDetail);
      expect(
        openBookLabel({
          ...editedBooks[0],
          downloadPath: 'books/field-notes.epub',
          pagesRead: 1,
        }),
      ).toBe(
        'Open Turnleaf CI EPUB (Revised), Turnleaf CI EPUB Series, downloaded for offline reading, 50% complete, 21 KB',
      );
      await reconcileBooksInTransaction(
        adapter,
        testServer.id,
        editedBooks,
        '2026-09-04T00:00:00.000Z',
        false,
        null,
        {
          seriesFingerprints: [toSeriesFingerprint(editedSeries[0])],
        },
      );

      const booksAfterManualRefresh = (
        await adapter.query(
          'SELECT id, title, download_status, remote_available FROM books WHERE server_id = ? ORDER BY id ASC',
          [testServer.id],
        )
      ).values;
      expect(booksAfterManualRefresh.map((row) => row.id)).toEqual([
        'server:1:1',
        'server:1:1:offline',
        'server:1:2',
      ]);
      expect(booksAfterManualRefresh[0]).toMatchObject({
        id: 'server:1:1',
        title: 'Turnleaf CI EPUB (Revised)',
        download_status: 'none',
        remote_available: 1,
      });
      expect(booksAfterManualRefresh[1]).toMatchObject({
        id: 'server:1:1:offline',
        title: 'Turnleaf CI EPUB',
        download_status: 'available',
        remote_available: 0,
      });

      // Uploading reading progress changes pagesRead on /api/Series/v2 so automatic delta refresh updates series_fingerprints
      const progressRes = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': 'turnleaf-ci-only',
        },
        body: JSON.stringify({ chapterId: 1, pageNum: 1 }),
      });
      expect(progressRes.status).toBe(200);

      const progressedSeries = await fetchSeriesList();
      const deltaProgressed = partitionSeriesDelta(progressedSeries, syncState);
      expect(deltaProgressed.seriesToFetch.map((s) => s.id)).toEqual([1]);

      const progressedDetail = await fetchSeriesDetail(1);
      await reconcileBooksInTransaction(
        adapter,
        testServer.id,
        mapSeriesToBooks(testServer.id, progressedSeries[0], progressedDetail),
        '2026-09-05T00:00:00.000Z',
        false,
        null,
        {
          seriesFingerprints: [toSeriesFingerprint(progressedSeries[0])],
        },
      );
      const updatedFingerprints = await readSqliteSeriesFingerprints(sqliteWeb);
      expect(updatedFingerprints).toHaveLength(1);
      expect(updatedFingerprints[0]).toMatchObject({
        server_id: testServer.id,
        series_id: 1,
        pages: 4,
        pages_read: 1,
      });
    } finally {
      db.close();
    }
  });

  it('gates EPUB downloads until aborted or released and exposes the optional secondary catalog book', async () => {
    const fixture = await startFixture({ gateDownloads: true });
    fixtures.push(fixture);

    fixture.setSecondaryBook(true);
    const seriesResponse = await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(await seriesResponse.json()).toEqual([
      expect.objectContaining({ id: 1, name: seriesTitle }),
      expect.objectContaining({ id: 2, name: 'Zz Pending EPUB' }),
    ]);

    const secondaryDetail = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=2`, {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      })
    ).json();
    expect(secondaryDetail.volumes).toHaveLength(1);
    expect(secondaryDetail.volumes[0].chapters[0]).toMatchObject({
      id: 3,
      volumeId: 3,
      title: 'Zz Pending EPUB',
      pages: 2,
      pagesRead: 0,
    });

    const abortController = new AbortController();
    const cancelledFetch = fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=3`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        signal: abortController.signal,
      },
    );
    const response = await cancelledFetch;
    expect(response.status).toBe(200);
    expect(fixture.gatedDownloads).toBe(1);
    expect(fixture.downloads).toBe(0);
    expect(fixture.inFlightRequests).toBe(1);

    const bodyRead = response.arrayBuffer().catch((error) => error);
    abortController.abort();
    await bodyRead;
    await vi.waitFor(() => {
      expect(fixture.cancelledDownloads).toBe(1);
      expect(fixture.inFlightRequests).toBe(0);
    });
    expect(fixture.downloads).toBe(0);

    const releasedFetch = fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    const releasedResponse = await releasedFetch;
    expect(releasedResponse.status).toBe(200);
    expect(fixture.gatedDownloads).toBe(2);
    const releasedBytesPromise = releasedResponse.arrayBuffer();
    fixture.releaseDownloads();
    const releasedBytes = new Uint8Array(await releasedBytesPromise);
    await expect(
      validateEpubArchive(releasedBytes.length, async (offset, length) =>
        releasedBytes.subarray(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
    expect(fixture.downloads).toBe(1);
    expect(fixture.cancelledDownloads).toBe(1);
  });

  it('serves a mixed-format EPUB-plus-PDF chapter fixture that keeps completion local across SQLite refresh and advances Continue Reading', async () => {
    const fixture = await startFixture({ mixedFormatSeries: true });
    fixtures.push(fixture);
    const headers = { 'x-api-key': 'turnleaf-ci-only' };

    const seriesJson = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2`, { headers })
    ).json();
    const mixedSeriesRaw = seriesJson.find((item) => item.id === 3);
    expect(mixedSeriesRaw).toMatchObject({
      id: 3,
      name: mixedFormatSeriesTitle,
      pages: 322,
      pagesRead: 0,
    });

    const detailJson = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=3`, {
        headers,
      })
    ).json();
    expect(detailJson.volumes).toHaveLength(2);
    expect(detailJson.volumes[0].chapters[0]).toMatchObject({
      id: 4,
      title: mixedFormatVolumeOneTitle,
      pages: 320,
      pagesRead: 12,
    });
    expect(detailJson.volumes[0].chapters[0].files).toHaveLength(2);

    const metadataRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Series/metadata?seriesId=3`,
      { headers },
    );
    expect(metadataRes.status).toBe(200);
    expect(fixture.notFoundPaths).toEqual([]);

    const mapped = mapSeriesToBooks(
      testServer.id,
      normalizeSeriesPage([mixedSeriesRaw])[0],
      normalizeSeriesDetail(detailJson),
    );
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({
      id: `${testServer.id}:3:4`,
      title: mixedFormatVolumeOneTitle,
      pages: 12,
      pagesRead: 0,
      lastReadAt: null,
      multiFileChapter: true,
      syncProgress: false,
      remoteProgressKnown: false,
      remoteReadDateKnown: false,
    });
    expect(mapped[1]).toMatchObject({
      id: `${testServer.id}:3:5`,
      title: mixedFormatVolumeTwoTitle,
      pages: 2,
      pagesRead: 0,
      multiFileChapter: false,
      syncProgress: true,
    });

    const { db, adapter } = await createMemorySqliteDatabase(testServer);
    try {
      await reconcileBooksInTransaction(adapter, testServer.id, mapped);

      // Complete the mixed-format EPUB locally without queuing a Kavita progress upload
      const completedAt = '2026-09-09T12:00:00.000Z';
      db.prepare('UPDATE books SET pages_read = ?, last_read_at = ? WHERE id = ?').run(
        12,
        completedAt,
        mapped[0].id,
      );

      // Reconcile a fresh catalog snapshot from the fixture and verify local completion survives
      const refreshedDetail = await (
        await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=3`, {
          headers,
        })
      ).json();
      const refreshedMapped = mapSeriesToBooks(
        testServer.id,
        normalizeSeriesPage([mixedSeriesRaw])[0],
        normalizeSeriesDetail(refreshedDetail),
      );
      await reconcileBooksInTransaction(adapter, testServer.id, refreshedMapped);

      const storedRows = db
        .prepare(
          'SELECT id, title, pages, pages_read, last_read_at, multi_file_chapter, sync_progress, sort_order, min_number, volume_number FROM books WHERE series_id = 3 ORDER BY chapter_id',
        )
        .all();
      expect(storedRows).toHaveLength(2);
      expect(storedRows[0]).toMatchObject({
        id: mapped[0].id,
        pages: 12,
        pages_read: 12,
        last_read_at: completedAt,
        multi_file_chapter: 1,
        sync_progress: 0,
      });
      expect(storedRows[1]).toMatchObject({
        id: mapped[1].id,
        pages: 2,
        pages_read: 0,
        multi_file_chapter: 0,
        sync_progress: 1,
      });
      expect(db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get()).toEqual({
        count: 0,
      });
      expect(fixture.uploads).toEqual([]);

      const booksForContinueReading = refreshedMapped.map((book, index) => ({
        ...book,
        pagesRead: Number(storedRows[index].pages_read),
        lastReadAt: storedRows[index].last_read_at,
      }));
      expect(resolveContinueReading(booksForContinueReading, false)).toMatchObject({
        source: 'next-volume',
        available: true,
        book: expect.objectContaining({
          id: mapped[1].id,
          title: mixedFormatVolumeTwoTitle,
        }),
      });

      const dom = new JSDOM(
        `<main>
          <div data-continue-reading-banner>
            <button type="button" data-continue-reading>
              <span>
                <span><span>Continue reading · Next volume</span></span>
                <span data-continue-title>${mixedFormatVolumeTwoTitle}</span>
              </span>
            </button>
          </div>
          <article>
            <button data-book-open aria-label="Open ${mixedFormatVolumeTwoTitle}, 0% complete"></button>
          </article>
        </main>`,
        { runScripts: 'outside-only' },
      );
      expect(
        dom.window.eval(
          continueReadingNextVolume(mixedFormatVolumeTwoTitle, mixedFormatVolumeOneTitle),
        ),
      ).toBe(true);
      dom.window.close();
    } finally {
      db.close();
    }
  });

  it('serves a multi-EPUB CBZ chapter fixture whose primary and sibling EPUBs extract and validate cleanly', async () => {
    const fixture = await startFixture({ multiEpubSeries: true });
    fixtures.push(fixture);
    const headers = { 'x-api-key': 'turnleaf-ci-only' };

    const seriesJson = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2`, { headers })
    ).json();
    const multiSeriesRaw = seriesJson.find((item) => item.id === 6);
    expect(multiSeriesRaw).toMatchObject({
      id: 6,
      name: multiEpubSeriesTitle,
      pages: 4,
      pagesRead: 0,
    });

    const detailJson = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=6`, {
        headers,
      })
    ).json();
    expect(detailJson.volumes).toHaveLength(1);
    const chapter = detailJson.volumes[0].chapters[0];
    expect(chapter).toMatchObject({
      id: 8,
      title: multiEpubChapterTitle,
      pages: 4,
    });
    expect(chapter.files).toHaveLength(2);

    const mapped = mapSeriesToBooks(
      testServer.id,
      normalizeSeriesPage([multiSeriesRaw])[0],
      normalizeSeriesDetail(detailJson),
    );
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({
      id: `${testServer.id}:6:8:9`,
      title: `${multiEpubChapterTitle} (Volume-01)`,
      multiFileChapter: true,
    });
    expect(mapped[1]).toMatchObject({
      id: `${testServer.id}:6:8:10`,
      title: `${multiEpubChapterTitle} (Volume-02)`,
      multiFileChapter: true,
    });
    expect(openBookLabel(mapped[0])).toMatch(
      new RegExp(`^Open ${multiEpubChapterTitle} \\(Volume-01\\)`),
    );

    // Same-origin redirect serves the multi-EPUB CBZ archive
    const redirectRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=8`,
      { headers, redirect: 'manual' },
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe(
      '/cdn/MultiEpub%20[Ch.8].cbz?edition={abc-123}',
    );
    const cbzRes = await fetch(
      `http://127.0.0.1:${fixture.port}${redirectRes.headers.get('location')}`,
      { headers },
    );
    expect(cbzRes.status).toBe(200);
    expect(cbzRes.headers.get('content-type')).toBe('application/zip');
    const cbzBytes = new Uint8Array(await cbzRes.arrayBuffer());

    const inspected = await inspectDownloadedChapterResponse(
      cbzBytes.byteLength,
      async (offset, length) => cbzBytes.subarray(offset, offset + length),
      {
        fileName: multiEpubPrimaryFileName,
        expectedByteSize: chapter.files[0].bytes,
        multiEpub: true,
      },
    );
    expect(inspected.kind).toBe('chapter-archive');
    if (inspected.kind !== 'chapter-archive') return;

    const primaryChunks = [];
    const primarySize = await inspected.extractPrimary((chunk) => {
      primaryChunks.push(chunk);
    });
    const primaryBytes = Buffer.concat(primaryChunks);
    expect(primarySize).toBe(chapter.files[0].bytes);
    await expect(
      validateEpubArchive(primaryBytes.byteLength, async (offset, length) =>
        primaryBytes.subarray(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const siblingChunks = [];
    const siblingSize = await inspected.matchAndExtractSibling(
      {
        fileName: multiEpubSiblingFileName,
        expectedByteSize: chapter.files[1].bytes,
        multiEpub: true,
      },
      (chunk) => {
        siblingChunks.push(chunk);
      },
    );
    const siblingBytes = Buffer.concat(siblingChunks);
    expect(siblingSize).toBe(chapter.files[1].bytes);
    await expect(
      validateEpubArchive(siblingBytes.byteLength, async (offset, length) =>
        siblingBytes.subarray(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const metadataRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Series/metadata?seriesId=6`,
      { headers },
    );
    expect(metadataRes.status).toBe(200);
    const progressRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=8`,
      { headers },
    );
    expect(progressRes.status).toBe(200);
    expect(fixture.notFoundPaths).toEqual([]);
  });
});

describe('Android reading journey styledChapter and chapterIsolated probes', () => {
  it('accepts integer-DPR and Pixel 6 fractional-DPR snapped border widths and isolated chapters', async () => {
    const pixel6Window = createJourneyWindow({
      chapter: 1,
      dpr: 2.625,
      headingBorderWidth: '1.90476px',
      leadBorderWidth: '2.66667px',
    });
    expect(await pixel6Window.eval(styledChapter(1))).toBe(true);
    expect(pixel6Window.eval(chapterIsolated(1))).toBe(true);

    const desktopWindow = createJourneyWindow({
      chapter: 2,
      dpr: 1,
      headingBorderWidth: '2px',
      leadBorderWidth: '3px',
    });
    expect(await desktopWindow.eval(styledChapter(2))).toBe(true);
    expect(desktopWindow.eval(chapterIsolated(2))).toBe(true);
  });

  it('accepts inert external-link metadata and rejects live chapter navigation', () => {
    const destination = 'http://127.0.0.1:9999/hostile/leave';
    const metadata = `role="link" data-turnleaf-external-href="${destination}"`;
    const inert = createJourneyWindow({ bodyHtml: `<a ${metadata}>Leave</a>` });
    const live = createJourneyWindow({
      bodyHtml: `<a ${metadata} href="${destination}">Leave</a>`,
    });
    expect(inert.eval(chapterIsolated(1))).toBe(true);
    expect(live.eval(chapterIsolated(1))).toBe(false);
  });

  it('rejects unstyled borders, mismatched colors, or surviving /hostile/ references', async () => {
    const unstyledWindow = createJourneyWindow({
      chapter: 1,
      dpr: 2.625,
      headingBorderWidth: '0px',
      leadBorderWidth: '0px',
    });
    expect(await unstyledWindow.eval(styledChapter(1))).toBe(false);

    const wrongColorWindow = createJourneyWindow({
      chapter: 1,
      dpr: 2.625,
      headingBorderWidth: '1.90476px',
      leadBorderWidth: '2.66667px',
      headingBorderColor: 'rgb(0, 0, 0)',
    });
    expect(await wrongColorWindow.eval(styledChapter(1))).toBe(false);

    const leakedMarkupWindow = createJourneyWindow({
      chapter: 1,
      bodyHtml: '<img src="http://127.0.0.1:9999/hostile/img-src.png" />',
    });
    expect(leakedMarkupWindow.eval(chapterIsolated(1))).toBe(false);

    const missingMediaCspWindow = createJourneyWindow({
      chapter: 1,
      csp: "default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; img-src 'self' data: blob:",
    });
    expect(missingMediaCspWindow.eval(chapterIsolated(1))).toBe(false);

    const readyMediaWindow = createJourneyWindow({
      chapter: 1,
      localAudio: {
        getAttribute: (name) => (name === 'src' ? 'blob:https://localhost/audio-1' : null),
        error: null,
        readyState: 4,
      },
      embeddedAudio: {
        getAttribute: (name) => (name === 'src' ? 'data:audio/wav;base64,UklGRg==' : null),
        error: null,
        readyState: 4,
      },
    });
    expect(await readyMediaWindow.eval(styledChapter(1))).toBe(true);

    const blockedMediaWindow = createJourneyWindow({
      chapter: 1,
      localAudio: {
        getAttribute: (name) => (name === 'src' ? 'blob:https://localhost/audio-1' : null),
        error: { code: 4 },
        readyState: 0,
      },
      embeddedAudio: {
        getAttribute: (name) => (name === 'src' ? 'data:audio/wav;base64,UklGRg==' : null),
        error: null,
        readyState: 4,
      },
    });
    expect(await blockedMediaWindow.eval(styledChapter(1))).toBe(false);
  });

  it('surfaces unexpected CSP violations while recording blocked hostile base-uri probes separately', async () => {
    const window = createJourneyWindow();
    window.eval(installCspMonitor);

    const hostileBlock = new window.Event('securitypolicyviolation');
    Object.assign(hostileBlock, {
      effectiveDirective: 'base-uri',
      blockedURI: 'http://127.0.0.1:12345/hostile/base/',
    });
    window.document.dispatchEvent(hostileBlock);
    const hostileInlineHandlerBlock = new window.Event('securitypolicyviolation');
    Object.assign(hostileInlineHandlerBlock, {
      effectiveDirective: 'script-src-attr',
      blockedURI: 'inline',
    });
    window.document.dispatchEvent(hostileInlineHandlerBlock);
    expect(await window.eval(styledChapter(1))).toBe(true);

    const localViolation = new window.Event('securitypolicyviolation');
    Object.assign(localViolation, {
      effectiveDirective: 'style-src-elem',
      blockedURI: 'blob',
    });
    window.document.dispatchEvent(localViolation);

    await expect(window.eval(styledChapter(1))).rejects.toThrow(
      'CSP violations: style-src-elem:blob',
    );
  });

  it('verifies cold-boot launch mode matches system prefers-color-scheme from boot-theme.js', async () => {
    const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const bootThemeScript = readFileSync(
      new URL('../public/boot-theme.js', import.meta.url),
      'utf8',
    );

    for (const prefersLight of [true, false]) {
      const dom = new JSDOM(indexHtml, {
        url: 'https://localhost/',
        runScripts: 'outside-only',
      });
      dom.window.matchMedia = (query) => ({
        matches: query === '(prefers-color-scheme: light)' ? prefersLight : !prefersLight,
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false;
        },
      });
      dom.window.eval(bootThemeScript);

      const web = {
        evaluate: async (expression) => dom.window.eval(expression),
      };
      await expect(assertLaunchMode(web)).resolves.toBeUndefined();
      expect(dom.window.document.documentElement.dataset.mode).toBe(
        prefersLight ? 'light' : 'dark',
      );

      dom.window.document.documentElement.dataset.mode = prefersLight ? 'dark' : 'light';
      await expect(assertLaunchMode(web)).rejects.toThrow(
        `Expected ${prefersLight ? 'light' : 'dark'} launch mode, received ${prefersLight ? 'dark' : 'light'}.`,
      );
      dom.window.close();
    }
  });

  it('serves /api/Series/metadata in startFixture with zero unexpected notFoundPaths', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const baseUrl = `http://127.0.0.1:${fixture.port}`;
    const headers = { 'x-api-key': 'turnleaf-ci-only' };

    const unauth = await fetch(`${baseUrl}/api/Series/metadata?seriesId=1`);
    expect(unauth.status).toBe(401);

    const defaultRes = await fetch(`${baseUrl}/api/Series/metadata?seriesId=1`, { headers });
    expect(defaultRes.status).toBe(200);
    await expect(defaultRes.json()).resolves.toEqual({
      id: 1,
      seriesId: 1,
      summary: '',
      writers: [],
    });

    fixture.setSeriesMetadata({
      summary: '<p>Journey curated synopsis.</p>',
      writers: [{ name: 'Turnleaf Author' }],
    });
    fixture.setSecondaryBook(true);

    const secondaryRes = await fetch(`${baseUrl}/api/Series/metadata?seriesId=2`, { headers });
    expect(secondaryRes.status).toBe(200);
    await expect(secondaryRes.json()).resolves.toEqual({
      id: 2,
      seriesId: 2,
      summary: '<p>Journey curated synopsis.</p>',
      writers: [{ name: 'Turnleaf Author' }],
    });

    const invalidRes = await fetch(`${baseUrl}/api/Series/metadata?seriesId=0`, { headers });
    expect(invalidRes.status).toBe(400);

    const unknownSeriesRes = await fetch(`${baseUrl}/api/Series/metadata?seriesId=99`, { headers });
    expect(unknownSeriesRes.status).toBe(404);

    expect(fixture.seriesMetadataRequests).toBe(4);
    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('detects when an external Android SAF picker window is focused', () => {
    const pkg = 'app.turnleaf.reader';
    expect(
      isExternalPickerFocused(
        '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
        pkg,
      ),
    ).toBe(true);
    expect(
      isExternalPickerFocused(
        [
          '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
          '  mFocusedApp=ActivityRecord{789 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity t12}',
        ].join('\n'),
        pkg,
      ),
    ).toBe(true);
    expect(
      isExternalPickerFocused(
        [
          '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
          '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
        ].join('\n'),
        pkg,
      ),
    ).toBe(false);
    expect(
      isExternalPickerFocused(
        '  mCurrentFocus=Window{456 u0 app.turnleaf.reader/app.turnleaf.reader.MainActivity}',
        pkg,
      ),
    ).toBe(false);
    expect(isExternalPickerFocused('  mCurrentFocus=null', pkg)).toBe(false);
    expect(isExternalPickerFocused('', pkg)).toBe(false);

    expect(
      isAppWindowFocused(
        [
          '  mCurrentFocus=Window{456 u0 app.turnleaf.reader/app.turnleaf.reader.MainActivity}',
          '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
        ].join('\n'),
        pkg,
      ),
    ).toBe(true);
    expect(
      isAppWindowFocused(
        [
          '  mCurrentFocus=null',
          '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
        ].join('\n'),
        pkg,
      ),
    ).toBe(false);
    expect(
      isAppWindowFocused(
        [
          '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
          '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
        ].join('\n'),
        pkg,
      ),
    ).toBe(false);
  });

  it('avoids stray KEYCODE_BACK presses that close Settings during SAF export cancel transitions', async () => {
    const pkg = 'app.turnleaf.reader';
    const pickerFocused = [
      '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
      '  mFocusedApp=ActivityRecord{789 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity t12}',
    ].join('\n');
    const returningStaleFocus = [
      '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
      '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
    ].join('\n');
    const returningNullFocus = [
      '  mCurrentFocus=null',
      '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
    ].join('\n');
    const appFocused = [
      '  mCurrentFocus=Window{456 u0 app.turnleaf.reader/app.turnleaf.reader.MainActivity}',
      '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
    ].join('\n');

    let clock = 0;
    let backPresses = 0;
    let settingsOpen = true;
    let restoreUnlocked = false;
    const focusFrames = [
      pickerFocused,
      pickerFocused,
      pickerFocused,
      returningStaleFocus,
      returningNullFocus,
      appFocused,
      appFocused,
    ];
    let frameIndex = 0;

    const check = createExternalPickerReturnCheck({
      packageName: pkg,
      readPid: async () => '1234',
      readFocusedWindow: async () => focusFrames[Math.min(frameIndex++, focusFrames.length - 1)],
      sendBack: async () => {
        backPresses += 1;
        // Simulate a stray second back arriving in MainActivity closing Settings.
        if (backPresses > 1) settingsOpen = false;
      },
      isReady: async () => {
        if (!settingsOpen) return false;
        if (!restoreUnlocked) {
          restoreUnlocked = true;
          return false;
        }
        return true;
      },
      backCooldownMs: 1_500,
      now: () => clock,
    });

    // t=0: sends first KEYCODE_BACK to dismiss SAF export picker.
    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    // t=500, 1000: picker still animating out; cooldown prevents a stray second KEYCODE_BACK.
    clock = 500;
    expect(await check()).toBe(false);
    clock = 1_000;
    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    // t=1500: mFocusedApp already returned to Turnleaf while mCurrentFocus lags; must NOT send back.
    clock = 1_500;
    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    // t=1750: mCurrentFocus=null mid-transition; waits without evaluating Settings yet.
    clock = 1_750;
    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    // t=2000: MainActivity focused, notesBackupBusy still clearing on first tick.
    clock = 2_000;
    expect(await check()).toBe(false);

    // t=2250: Settings still open and Restore JSON backup re-enabled.
    clock = 2_250;
    expect(await check()).toBe(true);
    expect(backPresses).toBe(1);
    expect(settingsOpen).toBe(true);
  });

  it('retries KEYCODE_BACK after cooldown when first back only dismisses the SAF keyboard', async () => {
    const pkg = 'app.turnleaf.reader';
    const pickerFocused = [
      '  mCurrentFocus=Window{123 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity}',
      '  mFocusedApp=ActivityRecord{789 u0 com.google.android.documentsui/com.android.documentsui.picker.PickActivity t12}',
    ].join('\n');
    const appFocused = [
      '  mCurrentFocus=Window{456 u0 app.turnleaf.reader/app.turnleaf.reader.MainActivity}',
      '  mFocusedApp=ActivityRecord{789 u0 app.turnleaf.reader/.MainActivity t12}',
    ].join('\n');

    let clock = 0;
    let backPresses = 0;

    const check = createExternalPickerReturnCheck({
      packageName: pkg,
      readPid: async () => '1234',
      readFocusedWindow: async () => (backPresses >= 2 ? appFocused : pickerFocused),
      sendBack: async () => {
        backPresses += 1;
      },
      isReady: async () => true,
      backCooldownMs: 1_500,
      now: () => clock,
    });

    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    clock = 1_000;
    expect(await check()).toBe(false);
    expect(backPresses).toBe(1);

    clock = 1_500;
    expect(await check()).toBe(false);
    expect(backPresses).toBe(2);

    clock = 1_750;
    expect(await check()).toBe(true);
    expect(backPresses).toBe(2);
  });

  it('rejects chapters where h1 loses TurnleafSample font-family and passes when publisher h1 font-family is preserved alongside prose overrides', async () => {
    const overriddenHeadingWindow = createJourneyWindow({
      chapter: 1,
      headingFontFamily: "'Literata Variable', Georgia, serif",
    });
    expect(await overriddenHeadingWindow.eval(styledChapter(1))).toBe(false);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      runScripts: 'outside-only',
    });
    const { window } = dom;
    try {
      const frame = window.document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-same-origin');
      window.document.body.appendChild(frame);
      const doc = frame.contentDocument;
      doc.open();
      doc.write(`<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:" />
        <style>
          h1 {
            font-family: 'TurnleafSample', Georgia, serif;
            letter-spacing: 0.04em;
            border-bottom: 2px solid rgb(180, 83, 9);
          }
          p.lead {
            border-left: 3px solid rgb(180, 83, 9);
            padding-left: 0.75em;
          }
        </style>
        <style id="epubjs-inserted-css-turnleaf">
          :root:root body :is(p, span, div, section, article):not(h1):not(h1 *):not(h2):not(h2 *):not(h3):not(h3 *):not(h4):not(h4 *):not(h5):not(h5 *):not(h6):not(h6 *):not(hgroup):not(hgroup *) {
            font-family: 'Literata Variable', Georgia, serif !important;
          }
        </style>
      </head><body>
        <h1>Chapter 1</h1>
        <p class="lead">Lorem ipsum dolor sit amet.</p>
      </body></html>`);
      doc.close();
      Object.defineProperty(doc, 'fonts', {
        configurable: true,
        value: Object.assign([{ family: "'TurnleafSample'", status: 'loaded' }], {
          ready: Promise.resolve(),
          load: vi.fn().mockResolvedValue([]),
        }),
      });

      expect(window.eval(chapterIsolated(1))).toBe(true);
      expect(await window.eval(styledChapter(1))).toBe(true);
      expect(
        frame.contentWindow.getComputedStyle(doc.querySelector('p.lead')).fontFamily,
      ).toContain('Literata Variable');
    } finally {
      window.close();
    }
  });

  it('finds Android SAF picker UI node centers by text or content-desc and supports remote progress overrides', async () => {
    const sampleXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
      <hierarchy rotation="0">
        <node index="0" text="Downloads" content-desc="" bounds="[0,100][200,200]" />
        <node index="1" text="turnleaf-saf-restore.json" content-desc="" bounds="[40,300][640,420]" />
        <node index="2" text="" content-desc="Show roots" bounds="[10,20][90,100]" />
      </hierarchy>`;
    expect(findUiNodeCenterByText(sampleXml, 'turnleaf-saf-restore.json')).toEqual({
      x: 340,
      y: 360,
    });
    expect(findUiNodeCenterByText(sampleXml, 'Show roots')).toEqual({ x: 50, y: 60 });
    expect(findUiNodeCenterByText(sampleXml, 'missing.json')).toBeNull();

    const fixture = await startFixture();
    fixtures.push(fixture);
    const override = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 1,
      bookScrollId: '//body/p[2]',
      lastModifiedUtc: '2026-10-05T12:00:00.000Z',
    };
    fixture.setRemoteProgressOverride(1, override);
    const overriddenRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=1`,
      { headers: { 'x-api-key': 'turnleaf-ci-only' } },
    );
    expect(await overriddenRes.json()).toEqual(override);

    fixture.setRemoteProgressOverride(1, null);
    const clearedRes = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=1`,
      { headers: { 'x-api-key': 'turnleaf-ci-only' } },
    );
    expect(await clearedRes.json()).toMatchObject({ chapterId: 1, pageNum: 0 });

    fixture.setNextProgressUploadStatus(503);
    const failedUploadRes = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'turnleaf-ci-only',
      },
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        pageNum: 1,
        bookScrollId: '//body/p[1]',
      }),
    });
    expect(failedUploadRes.status).toBe(503);
    expect(fixture.uploads).toHaveLength(0);

    const nextUploadRes = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'turnleaf-ci-only',
      },
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        pageNum: 1,
        bookScrollId: '//body/p[1]',
      }),
    });
    expect(nextUploadRes.status).toBe(200);
    expect(fixture.uploads).toHaveLength(1);
  });

  it('waits for disconnected state to remain quiet across the full native settle window', async () => {
    const samples = [
      { status: { connected: false, connectionType: 'none' }, inFlight: 0, requests: 10, t: 0 },
      // A late request arriving during teardown resets the quiet settle window.
      { status: { connected: false, connectionType: 'none' }, inFlight: 0, requests: 11, t: 250 },
      // A transient cellular status also resets the quiet settle window.
      {
        status: { connected: false, connectionType: 'cellular' },
        inFlight: 0,
        requests: 11,
        t: 500,
      },
      { status: { connected: false, connectionType: 'none' }, inFlight: 0, requests: 11, t: 750 },
      { status: { connected: false, connectionType: 'none' }, inFlight: 0, requests: 11, t: 1000 },
      { status: { connected: false, connectionType: 'none' }, inFlight: 0, requests: 11, t: 1250 },
    ];
    let index = -1;
    const currentSample = () => samples[Math.min(Math.max(index, 0), samples.length - 1)];
    const fixture = {
      get inFlightRequests() {
        return currentSample().inFlight;
      },
      get requestCount() {
        return currentSample().requests;
      },
    };
    const web = {
      evaluate: async () => {
        index += 1;
        return currentSample().status;
      },
    };

    await waitForDisconnectedState('test disconnected state', web, fixture, {
      settleMs: 500,
      pollMs: 1,
      now: () => currentSample().t,
    });

    expect(index).toBe(5);
  });

  it('matches NOTES_BACKUP_VERSION in the Android journey backup round-trip check', () => {
    expect(EXPECTED_BACKUP_VERSION).toBe(NOTES_BACKUP_VERSION);
  });
});

describe('Android reading journey extended fixtures and direction-aware probes', () => {
  it('builds valid LTR, RTL, and vertical-rl EPUB 3.0 archives and wraps a .cbz chapter archive', async () => {
    const ltrEpub = createJourneyEpub(null, { layout: 'ltr' });
    const rtlEpub = createJourneyEpub(null, { layout: 'rtl' });
    const verticalEpub = createJourneyEpub(null, { layout: 'vertical-rl' });

    for (const archive of [ltrEpub, rtlEpub, verticalEpub]) {
      const inspected = await inspectDownloadedChapterResponse(
        archive.length,
        async (offset, length) => archive.subarray(offset, offset + length),
      );
      expect(inspected.kind).toBe('direct-epub');
      expect(inspected.spineCount).toBe(2);
      await expect(
        validateEpubArchive(archive.length, async (offset, length) =>
          archive.subarray(offset, offset + length),
        ),
      ).resolves.toBeUndefined();
    }

    const rtlText = rtlEpub.toString('utf8');
    expect(rtlText).toContain('page-progression-direction="rtl"');
    expect(rtlText).toContain('dir="rtl"');
    expect(rtlText).toContain('direction: rtl;');

    const verticalText = verticalEpub.toString('utf8');
    expect(verticalText).toContain('page-progression-direction="rtl"');
    expect(verticalText).toContain('writing-mode: vertical-rl;');

    const cbzArchive = createJourneyChapterArchive(ltrEpub, {
      epubEntryName: 'Volume-1.epub',
      companionEntryName: 'Volume-1-Scan.pdf',
    });
    const inspectedCbz = await inspectDownloadedChapterResponse(
      cbzArchive.length,
      async (offset, length) => cbzArchive.subarray(offset, offset + length),
      { fileName: 'Volume-1.epub', expectedByteSize: ltrEpub.length },
    );
    expect(inspectedCbz.kind).toBe('chapter-archive');
    if (inspectedCbz.kind !== 'chapter-archive') {
      throw new Error('Expected chapter-archive inspection result.');
    }
    expect(inspectedCbz.primaryEntrySize).toBe(ltrEpub.length);

    const extractedChunks = [];
    const extractedSize = await inspectedCbz.extractPrimary((chunk) => {
      extractedChunks.push(Buffer.from(chunk));
    });
    const extractedEpub = Buffer.concat(extractedChunks);
    expect(extractedSize).toBe(ltrEpub.length);
    expect(extractedEpub.equals(ltrEpub)).toBe(true);
    await expect(
      validateEpubArchive(extractedEpub.length, async (offset, length) =>
        extractedEpub.subarray(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
  });

  it('serves .cbz archives for multi-file chapters, divergent remote progress, and layout books in startFixture', async () => {
    const fixture = await startFixture({ mixedFormatSeries: true, layoutBooks: true });
    fixtures.push(fixture);
    const baseUrl = `http://127.0.0.1:${fixture.port}`;
    const headers = { 'x-api-key': 'turnleaf-ci-only' };

    const cbzRedirect = await fetch(`${baseUrl}/api/Download/chapter?chapterId=4`, {
      headers,
      redirect: 'manual',
    });
    expect(cbzRedirect.status).toBe(302);
    expect(cbzRedirect.headers.get('location')).toBe('/cdn/Mixed%20[Vol.1].cbz?edition={abc-123}');

    const cbzRes = await fetch(`${baseUrl}${cbzRedirect.headers.get('location')}`, { headers });
    expect(cbzRes.status).toBe(200);
    expect(cbzRes.headers.get('content-type')).toBe('application/vnd.comicbook+zip');
    const cbzBytes = new Uint8Array(await cbzRes.arrayBuffer());
    const inspectedCbz = await inspectDownloadedChapterResponse(
      cbzBytes.length,
      async (offset, length) => cbzBytes.subarray(offset, offset + length),
      { fileName: 'Volume-1.epub' },
    );
    expect(inspectedCbz.kind).toBe('chapter-archive');
    expect(fixture.cbzDownloads).toBe(1);

    fixture.setSameOriginRedirects(false);
    const directCbzRes = await fetch(`${baseUrl}/api/Download/chapter?chapterId=4`, { headers });
    expect(directCbzRes.status).toBe(200);
    expect(directCbzRes.headers.get('content-type')).toBe('application/vnd.comicbook+zip');
    expect(fixture.cbzDownloads).toBe(2);

    const divergentRemote = {
      libraryId: 1,
      seriesId: 2,
      volumeId: 3,
      chapterId: 3,
      pageNum: 2,
      bookScrollId: '//body/p[7]',
      lastModifiedUtc: '2026-12-10T12:00:00Z',
    };
    fixture.setRemoteProgress(3, divergentRemote);
    const progressRes = await fetch(`${baseUrl}/api/Reader/get-progress?chapterId=3`, { headers });
    expect(progressRes.status).toBe(200);
    await expect(progressRes.json()).resolves.toEqual(divergentRemote);

    fixture.setRemoteProgress(3, null);
    const clearedProgressRes = await fetch(`${baseUrl}/api/Reader/get-progress?chapterId=3`, {
      headers,
    });
    await expect(clearedProgressRes.json()).resolves.toMatchObject({ chapterId: 3, pageNum: 0 });

    fixture.setFailProgressUploads(true);
    const failedUploadRes = await fetch(`${baseUrl}/api/Reader/progress`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterId: 3, pageNum: 1 }),
    });
    expect(failedUploadRes.status).toBe(503);
    expect(fixture.failedProgressUploads).toBe(1);
    fixture.setFailProgressUploads(false);

    const seriesList = await (await fetch(`${baseUrl}/api/Series/v2`, { headers })).json();
    expect(seriesList.map((series) => series.name)).toContain(rtlBookTitle);
    expect(seriesList.map((series) => series.name)).toContain(verticalBookTitle);

    const rtlDownload = await fetch(`${baseUrl}/api/Download/chapter?chapterId=6`, { headers });
    expect(rtlDownload.status).toBe(200);
    const rtlBytes = Buffer.from(await rtlDownload.arrayBuffer());
    expect(rtlBytes.toString('utf8')).toContain('dir="rtl"');

    const verticalDownload = await fetch(`${baseUrl}/api/Download/chapter?chapterId=7`, {
      headers,
    });
    expect(verticalDownload.status).toBe(200);
    const verticalBytes = Buffer.from(await verticalDownload.arrayBuffer());
    expect(verticalBytes.toString('utf8')).toContain('writing-mode: vertical-rl;');

    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('computes chapterPosition() across RTL and vertical-rl DOM layouts', () => {
    // RTL with negative scrollLeft (Chromium RTL scroll model without container)
    const rtlScrollWindow = new JSDOM('<div class="reader-progress" aria-valuenow="55"></div>', {
      runScripts: 'outside-only',
    }).window;
    try {
      const frame = rtlScrollWindow.document.createElement('iframe');
      rtlScrollWindow.document.body.append(frame);
      const doc = frame.contentDocument;
      doc.documentElement.setAttribute('dir', 'rtl');
      doc.body.innerHTML = '<h1>Chapter 2</h1><p>الفقرة الأولى</p><p>الفقرة الثانية</p>';
      Object.defineProperty(doc.documentElement, 'clientWidth', { configurable: true, value: 100 });
      Object.defineProperty(doc.documentElement, 'clientHeight', {
        configurable: true,
        value: 400,
      });
      doc.documentElement.scrollLeft = -210;
      doc.body.scrollLeft = -210;
      const paragraphs = doc.body.querySelectorAll('p');
      paragraphs[0].getClientRects = () => [];
      paragraphs[1].getClientRects = () => [{ left: 10, right: 90, top: 40, bottom: 80 }];

      expect(rtlScrollWindow.eval(chapterPosition(2))).toEqual({
        chapter: 2,
        pageIndex: 2,
        paragraphIndex: 2,
        passage: 'الفقرة الثانية',
        progress: 55,
      });
    } finally {
      rtlScrollWindow.close();
    }

    // vertical-rl inside .epub-container with multi-column iframe shifted right as pages advance
    const verticalWindow = new JSDOM(
      '<div class="reader-progress" aria-valuenow="68"></div><div class="epub-container"></div>',
      { runScripts: 'outside-only' },
    ).window;
    try {
      const container = verticalWindow.document.querySelector('.epub-container');
      const frame = verticalWindow.document.createElement('iframe');
      container.append(frame);
      const doc = frame.contentDocument;
      doc.body.style.writingMode = 'vertical-rl';
      doc.body.innerHTML = '<h1>Chapter 2</h1><p>最初の段落</p><p>二番目の段落</p>';
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 300 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
      container.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 400 });
      // 4-page (1200px) vertical-rl frame advanced 2 pages (frame.right = 900 -> offset 600 -> pageIndex 2)
      frame.getBoundingClientRect = () => ({
        left: -300,
        right: 900,
        width: 1200,
        top: 0,
        bottom: 400,
      });
      const paragraphs = doc.body.querySelectorAll('p');
      paragraphs[0].getClientRects = () => [{ left: 1000, right: 1100, top: 20, bottom: 360 }];
      paragraphs[1].getClientRects = () => [{ left: 400, right: 500, top: 20, bottom: 360 }];

      expect(verticalWindow.eval(chapterPosition(2))).toEqual({
        chapter: 2,
        pageIndex: 2,
        paragraphIndex: 2,
        passage: '二番目の段落',
        progress: 68,
      });
    } finally {
      verticalWindow.close();
    }

    // vertical-rl inside .epub-container paginated along the vertical axis (ReaderSession axis='vertical')
    const verticalAxisWindow = new JSDOM(
      '<div class="reader-progress" aria-valuenow="55"></div><div class="epub-container"></div>',
      { runScripts: 'outside-only' },
    ).window;
    try {
      const container = verticalAxisWindow.document.querySelector('.epub-container');
      const frame = verticalAxisWindow.document.createElement('iframe');
      container.append(frame);
      const doc = frame.contentDocument;
      doc.body.style.writingMode = 'vertical-rl';
      doc.body.innerHTML = '<h1>Chapter 2</h1><p>最初の段落</p><p>二番目の段落</p>';
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: 411 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 914 });
      Object.defineProperty(container, 'scrollTop', { configurable: true, value: 914 });
      container.getBoundingClientRect = () => ({ left: 0, right: 411, top: 0, bottom: 914 });
      frame.getBoundingClientRect = () => ({
        left: 0,
        right: 411,
        width: 411,
        top: -914,
        bottom: 2742,
        height: 3656,
      });
      const paragraphs = doc.body.querySelectorAll('p');
      paragraphs[0].getClientRects = () => [{ left: 20, right: 390, top: 10, bottom: 400 }];
      paragraphs[1].getClientRects = () => [{ left: 20, right: 390, top: 940, bottom: 1300 }];

      expect(verticalAxisWindow.eval(chapterPosition(2))).toEqual({
        chapter: 2,
        pageIndex: 1,
        paragraphIndex: 2,
        passage: '二番目の段落',
        progress: 55,
      });
    } finally {
      verticalAxisWindow.close();
    }
  });

  it('reports fixture layout, initial position, and last sampled page/paragraph/progress when stable Chapter 2 checkpoints time out', async () => {
    const startPosition = {
      chapter: 2,
      pageIndex: 0,
      paragraphIndex: 1,
      passage: 'Start paragraph',
      progress: 50,
    };
    const endOfBookSample = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 5,
      passage: 'End paragraph',
      progress: 100,
    };
    const failingWeb = {
      evaluate: vi.fn().mockResolvedValue(endOfBookSample),
    };

    await expect(
      waitForStableMidChapterPosition(failingWeb, 2, startPosition, {
        layout: 'rtl',
        timeoutMs: 30,
        pollMs: 5,
      }),
    ).rejects.toThrow(
      'Timed out waiting for stable mid-chapter position in chapter 2 (rtl layout); initial: page=0, paragraph=1, progress=50; last sampled: page=1, paragraph=5, progress=100.',
    );

    const stableMidSample = {
      chapter: 2,
      pageIndex: 1,
      paragraphIndex: 3,
      passage: 'Middle paragraph',
      progress: 57,
    };
    const stableWeb = {
      evaluate: vi.fn().mockResolvedValue(stableMidSample),
    };
    await expect(
      waitForStableMidChapterPosition(stableWeb, 2, startPosition, {
        layout: 'vertical-rl',
        timeoutMs: 200,
        pollMs: 5,
      }),
    ).resolves.toEqual(stableMidSample);
    expect(stableWeb.evaluate).toHaveBeenCalledTimes(4);

    const mismatchedRestoreWeb = {
      evaluate: vi.fn().mockResolvedValue(startPosition),
    };
    await expect(
      waitForStableChapterPosition(mismatchedRestoreWeb, 2, stableMidSample, {
        layout: 'vertical-rl',
        timeoutMs: 30,
        pollMs: 5,
      }),
    ).rejects.toThrow(
      'Timed out waiting for stable restored position in chapter 2 (vertical-rl layout); expected: page=1, paragraph=3, progress=57; last sampled: page=0, paragraph=1, progress=50.',
    );
  });

  it('ships valid LTR, RTL, vertical-rl, and .cbz sample fixtures under 100 KB total in dev/kavita/data/Books/', async () => {
    const fixtureFiles = [
      { name: 'lorem-ipsum.epub', kind: 'direct-epub' },
      { name: 'sample-rtl.epub', kind: 'direct-epub' },
      { name: 'sample-vertical-rl.epub', kind: 'direct-epub' },
      { name: 'sample-mixed-chapter.cbz', kind: 'chapter-archive' },
    ];
    let totalBytes = 0;
    for (const entry of fixtureFiles) {
      const bytes = readFileSync(
        new URL(`../dev/kavita/data/Books/${entry.name}`, import.meta.url),
      );
      totalBytes += bytes.length;
      const inspected = await inspectDownloadedChapterResponse(
        bytes.length,
        async (offset, length) => bytes.subarray(offset, offset + length),
      );
      expect(inspected.kind).toBe(entry.kind);
      if (inspected.kind === 'chapter-archive') {
        const chunks = [];
        await inspected.extractPrimary((chunk) => {
          chunks.push(Buffer.from(chunk));
        });
        const extracted = Buffer.concat(chunks);
        await expect(
          validateEpubArchive(extracted.length, async (offset, length) =>
            extracted.subarray(offset, offset + length),
          ),
        ).resolves.toBeUndefined();
      }
    }
    expect(totalBytes).toBeLessThan(100 * 1024);
  });
});
