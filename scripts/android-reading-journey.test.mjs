import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCdpClient } from './android-cdp.mjs';
import { validateEpubArchive } from '../src/lib/downloads/epub-validation';
import {
  assertLaunchMode,
  attachNetworkMonitor,
  cancelSystemExportSheet,
  chapterIsolated,
  chapterPosition,
  completeSystemExportSheet,
  createJourneyEpub,
  installCspMonitor,
  isLaterChapterPosition,
  isSameChapterPosition,
  isOutboundWebViewRequest,
  journeyExpressions,
  parseUiNodes,
  startFixture,
  styledChapter,
  turnUntilChapter,
  turnUntilMidChapter,
  waitForStableChapterPosition,
  waitForStablePassageUpload,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.close();
  }
});

const FORBIDDEN_CHROME_74_SYNTAX = [
  { label: 'optional chaining (?.)', pattern: /\?\./ },
  { label: 'nullish coalescing (??)', pattern: /\?\?/ },
  { label: 'logical assignment (||=, &&=, ??=)', pattern: /(?:\|\||&&|\?\?)=/ },
  { label: 'String.prototype.replaceAll', pattern: /\.replaceAll\s*\(/ },
  { label: 'Array/String.prototype.at', pattern: /\.at\s*\(/ },
  { label: 'Object.hasOwn', pattern: /\bObject\.hasOwn\s*\(/ },
];

describe('Android reading journey WebView expressions', () => {
  it('keeps every Runtime.evaluate expression compatible with Android 10 Chrome 74 WebView', () => {
    const journeySamples = [
      ['hasOnboardingUrlInput', journeyExpressions.hasOnboardingUrlInput()],
      [
        'fillOnboardingCredentials',
        journeyExpressions.fillOnboardingCredentials('http://127.0.0.1:41234', 'turnleaf-ci-only'),
      ],
      ['click', journeyExpressions.click('[data-book-open]')],
      ['clickByText', journeyExpressions.clickByText('#reader-annotations', 'Export Markdown')],
      ['hasCachedCoverImage', journeyExpressions.hasCachedCoverImage()],
      ['hasCatalogBookCard', journeyExpressions.hasCatalogBookCard()],
      ['renderedCover', journeyExpressions.renderedCover()],
      ['retryDownloadReady', journeyExpressions.retryDownloadReady()],
      ['chapter', journeyExpressions.chapter(1)],
      ['selectChapterHeading', journeyExpressions.selectChapterHeading(1)],
      ['hasMarkdownCopyFallback', journeyExpressions.hasMarkdownCopyFallback('Turnleaf CI EPUB')],
      ['hasSavedNoteExportConfirmation', journeyExpressions.hasSavedNoteExportConfirmation()],
      ['networkStatus', journeyExpressions.networkStatus()],
      ['readerProgressValue', journeyExpressions.readerProgressValue()],
      ['hasReaderProgressAtLeast', journeyExpressions.hasReaderProgressAtLeast(50)],
      [
        'hasDownloadedBookProgress',
        journeyExpressions.hasDownloadedBookProgress('Turnleaf CI EPUB', 50),
      ],
      [
        'hasDownloadedBookAnyProgress',
        journeyExpressions.hasDownloadedBookAnyProgress('Turnleaf CI EPUB'),
      ],
      ['hasTextSizeSlider', journeyExpressions.hasTextSizeSlider()],
      ['setTextSizeSlider', journeyExpressions.setTextSizeSlider(34)],
      ['hasChapterParagraphFontSize', journeyExpressions.hasChapterParagraphFontSize(2, '34px')],
    ];

    expect(journeySamples.map(([name]) => name).sort()).toEqual(
      Object.keys(journeyExpressions).sort(),
    );

    const samples = [
      ...journeySamples,
      ['chapterIsolated', chapterIsolated(1)],
      ['chapterPosition', chapterPosition(2)],
      ['installCspMonitor', installCspMonitor],
      ['styledChapter', styledChapter(1)],
    ];

    for (const [name, expression] of samples) {
      for (const { label, pattern } of FORBIDDEN_CHROME_74_SYNTAX) {
        expect(expression, `${name} must not use ${label}`).not.toMatch(pattern);
      }
      expect(
        () => new Function(`return (${expression});`),
        `${name} must parse as a valid JavaScript expression`,
      ).not.toThrow();
    }
  });

  it('evaluates chapter, selection, note export, cover, and progress checks safely against DOM state', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div class="book-card">
        <button type="button" data-book-open>Open</button>
      </div>
      <div id="reader-annotations">
        <p role="status">Export canceled. Copy the Markdown from the field below.</p>
        <textarea readonly># Notes for Turnleaf CI EPUB</textarea>
      </div>
      <div class="reader-progress" aria-valuenow="50"></div>
    </body></html>`);
    const { document, Event: DomEvent } = dom.window;
    const runExpr = (expr) =>
      new Function('document', 'Event', `return (${expr});`)(document, DomEvent);

    expect(runExpr(journeyExpressions.hasCatalogBookCard())).toBe(true);
    expect(runExpr(journeyExpressions.renderedCover())).toBe(false);
    expect(runExpr(journeyExpressions.retryDownloadReady())).toBe(false);
    expect(runExpr(journeyExpressions.chapter(1))).toBe(false);
    expect(runExpr(journeyExpressions.selectChapterHeading(1))).toBe(false);
    expect(runExpr(journeyExpressions.hasMarkdownCopyFallback('Turnleaf CI EPUB'))).toBe(true);
    expect(runExpr(journeyExpressions.hasSavedNoteExportConfirmation())).toBe(false);
    expect(runExpr(journeyExpressions.readerProgressValue())).toBe(50);
    expect(runExpr(journeyExpressions.hasReaderProgressAtLeast(50))).toBe(true);

    const retryButton = document.createElement('button');
    retryButton.textContent = 'Retry download';
    document.body.appendChild(retryButton);
    expect(runExpr(journeyExpressions.retryDownloadReady())).toBe(true);

    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    frame.contentDocument.body.innerHTML = '<h1>Chapter 1</h1><p>First page text.</p>';

    expect(runExpr(journeyExpressions.chapter(1))).toBe(true);
    expect(runExpr(journeyExpressions.chapter(2))).toBe(false);
    expect(runExpr(journeyExpressions.selectChapterHeading(1))).toBe(true);
    expect(frame.contentWindow.getSelection().toString()).toBe('Chapter 1');

    document.querySelector('#reader-annotations').innerHTML =
      '<p role="status">Highlight saved.</p><p role="status">Saved notes as Turnleaf-CI-EPUB-notes.md.</p>';
    expect(runExpr(journeyExpressions.hasSavedNoteExportConfirmation())).toBe(true);

    const nav = document.createElement('nav');
    nav.setAttribute('inert', '');
    nav.innerHTML = '<button type="button" aria-label="Next page">Turn forward</button>';
    document.body.appendChild(nav);
    let nextClicks = 0;
    nav.querySelector('button').addEventListener('click', () => {
      nextClicks += 1;
    });
    expect(runExpr(journeyExpressions.click('[aria-label="Next page"]'))).toBe(false);
    expect(runExpr(journeyExpressions.clickByText('nav', 'Turn forward'))).toBe(false);
    expect(nextClicks).toBe(0);

    nav.removeAttribute('inert');
    expect(runExpr(journeyExpressions.click('[aria-label="Next page"]'))).toBe(true);
    expect(runExpr(journeyExpressions.clickByText('nav', 'Turn forward'))).toBe(true);
    expect(nextClicks).toBe(2);
  });
});

describe('Android system export sheet helpers', () => {
  it('waits for slow activity resume after KEYCODE_BACK without sending a duplicate back press', async () => {
    let checks = 0;
    let backPresses = 0;
    await cancelSystemExportSheet({
      checkResumed: async () => {
        checks += 1;
        // 1st check: sheet has opened (not resumed).
        // 2nd check: before first KEYCODE_BACK (not resumed).
        // 3rd-5th checks: ActivityManager still transitioning on API 29.
        // 6th check: MainActivity resumed.
        return checks >= 6;
      },
      sendBack: async () => {
        backPresses += 1;
      },
      settleAttempts: 6,
      settleIntervalMs: 1,
    });

    expect(backPresses).toBe(1);
  });

  it('taps the DocumentsUI Save button once and waits for MainActivity to resume', async () => {
    let checks = 0;
    const tapped = [];
    const xml = `
      <hierarchy rotation="0">
        <node text="Cancel" resource-id="android:id/button2" enabled="true" bounds="[40,1600][240,1720]" />
        <node text="SAVE" resource-id="android:id/button1" enabled="true" bounds="[760,1600][1000,1720]" />
      </hierarchy>
    `;

    expect(parseUiNodes(xml)).toHaveLength(2);

    await completeSystemExportSheet({
      checkResumed: async () => {
        checks += 1;
        return checks >= 5;
      },
      readUiXml: async () => xml,
      tap: async (node) => {
        tapped.push(node);
      },
      settleAttempts: 5,
      settleIntervalMs: 1,
    });

    expect(tapped).toHaveLength(1);
    expect(tapped[0]).toMatchObject({
      resourceId: 'android:id/button1',
      centerX: 880,
      centerY: 1660,
    });
  });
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
    documentElement: {
      outerHTML: `<html><head></head><body><h1>Chapter ${chapter}</h1>${bodyHtml}</body></html>`,
    },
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
    const web = {
      evaluate: async (expression) => {
        if (expression === chapterPosition(2)) return positions.shift() ?? laterPage;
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
    const path = '/DocFragment[2]/body/p[2]';
    const uploads = [{ chapterId: 1, pageNum: 1, bookScrollId: `//body${path}` }];

    await expect(waitForStablePassageUpload(uploads, 0, path)).resolves.toEqual(uploads[0]);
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

    await turnUntilChapter({ evaluate }, 2);
    expect(page).toBe(2);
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
});
