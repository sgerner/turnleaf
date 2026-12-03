import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateEpubArchive } from '../src/lib/downloads/epub-validation';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import {
  REDACTED_DIAGNOSTIC_FILES,
  attachNetworkMonitor,
  captureFailureDiagnostics,
  chapterIsolated,
  chapterPosition,
  click,
  connectWebView,
  createJourneyEpub,
  installCspMonitor,
  isLaterChapterPosition,
  isSameChapterPosition,
  isOutboundWebViewRequest,
  reconnectEmulatorWifi,
  redactDiagnostics,
  setEmulatorOffline,
  startFixture,
  styledChapter,
  turnUntilChapter,
  turnUntilMidChapter,
  waitFor,
  waitForStableChapterPosition,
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

  it('closes a timed-out WebSocket handle and removes the ADB port forward in connectWebView', async () => {
    const adbCalls = [];
    let closedCount = 0;

    class StalledWebSocket extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
      }
      close() {
        closedCount += 1;
      }
    }

    await expect(
      connectWebView({
        targetPackageName: 'app.turnleaf.reader.debug',
        openTimeoutMs: 15,
        adbRunner: async (...args) => {
          adbCalls.push(args);
          if (args[0] === 'shell' && args[1] === 'pidof') return '7788';
          if (args[0] === 'forward' && args[1] === 'tcp:0') return '49152';
          return '';
        },
        fetchImpl: async () => ({
          json: async () => [
            { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:49152/devtools/page/1' },
          ],
        }),
        WebSocketImpl: StalledWebSocket,
        waitForImpl: async (_label, check) => check(),
      }),
    ).rejects.toThrow();

    expect(closedCount).toBe(1);
    expect(adbCalls).toContainEqual(['forward', '--remove', 'tcp:49152']);
  });

  it('polls button[type=submit], disables data before Wi-Fi, awaits unvalidated Wi-Fi on reconnect, and restores radios', async () => {
    const submitExpression = click('button[type=submit]');
    expect(submitExpression).toContain('"button[type=submit]"');

    let submitAttempts = 0;
    await waitFor(
      'onboarding submit control',
      async () => {
        submitAttempts += 1;
        return submitAttempts >= 3;
      },
      { timeoutMs: 250, pollMs: 5 },
    );
    expect(submitAttempts).toBe(3);

    const adbCommands = [];
    const adbRunner = async (...args) => {
      adbCommands.push(args.join(' '));
      return '';
    };

    let offlinePolls = 0;
    await setEmulatorOffline({
      adbRunner,
      web: {
        evaluate: async () => {
          offlinePolls += 1;
          return offlinePolls < 2
            ? { connected: true, connectionType: 'wifi' }
            : { connected: false, connectionType: 'none' };
        },
      },
      waitForImpl: (label, check) => waitFor(label, check, { timeoutMs: 250, pollMs: 5 }),
    });
    expect(adbCommands.slice(0, 2)).toEqual(['shell svc data disable', 'shell svc wifi disable']);

    let onlinePolls = 0;
    await reconnectEmulatorWifi({
      adbRunner,
      web: {
        evaluate: async () => {
          onlinePolls += 1;
          return onlinePolls < 2
            ? { connected: false, connectionType: 'none' }
            : { connected: false, connectionType: 'wifi' };
        },
      },
      waitForImpl: (label, check) => waitFor(label, check, { timeoutMs: 250, pollMs: 5 }),
    });
    expect(adbCommands).toEqual([
      'shell svc data disable',
      'shell svc wifi disable',
      'shell svc wifi enable',
    ]);
    expect(onlinePolls).toBe(2);

    const cleanupFailures = await runCleanup(
      [
        ['restore Wi-Fi', () => adbRunner('shell', 'svc', 'wifi', 'enable')],
        ['restore mobile data', () => adbRunner('shell', 'svc', 'data', 'enable')],
      ],
      { retryDelayMs: 0 },
    );
    expect(cleanupFailures).toEqual([]);
    expect(adbCommands.slice(-2)).toEqual(['shell svc wifi enable', 'shell svc data enable']);
  });

  it('saves redacted logcat, connectivity, and WebView state snapshots without raw screenshots by default', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'turnleaf-journey-diag-'));
    const fixture = await startFixture();
    fixtures.push(fixture);

    try {
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
      const loggedErrors = [];
      const adbCommands = [];
      const execFileImpl = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        adbCommands.push(subcommand);
        if (subcommand === 'logcat -d -b crash -t 80') {
          return { stdout: 'Crash header x-api-key: turnleaf-ci-only\n', stderr: '' };
        }
        if (subcommand === 'logcat -d -t 500') {
          return {
            stdout:
              'I/CapacitorHttp: {"headers":{"x-api-key":"live-user-key"}} key=turnleaf-ci-only\n',
            stderr: '',
          };
        }
        if (subcommand === 'shell dumpsys connectivity') {
          return {
            stdout:
              'Active default network: 100 WIFI NET_CAPABILITY_VALIDATED x-api-key=leak-key\n',
            stderr: '',
          };
        }
        if (subcommand === 'exec-out screencap -p') {
          return { stdout: pngBytes, stderr: Buffer.alloc(0) };
        }
        return { stdout: '', stderr: '' };
      });

      await captureFailureDiagnostics({
        diagnosticsDir: tempDir,
        serial: 'emulator-5554',
        allowAttachedDevice: false,
        includeScreenshot: false,
        web: {
          evaluate: async () => ({
            href: 'https://localhost/',
            title: 'Turnleaf',
            readyState: 'complete',
            navigatorOnLine: true,
            networkStatus: { connected: true, connectionType: 'wifi' },
            notices: ['Rejected turnleaf-ci-only and x-api-key: inline-secret'],
            controls: [{ tag: 'button', type: 'submit', disabled: false, label: 'Connect' }],
          }),
        },
        fixture,
        error: new Error('Timed out with key turnleaf-ci-only and x-api-key: err-secret'),
        execFileImpl,
        logger: { error: (msg) => loggedErrors.push(msg) },
      });

      const writtenFiles = (await readdir(tempDir)).sort();
      expect(writtenFiles).toEqual([...REDACTED_DIAGNOSTIC_FILES].sort());
      expect(writtenFiles).not.toContain('screencap.png');
      expect(adbCommands).not.toContain('exec-out screencap -p');

      const logcat = await readFile(join(tempDir, 'logcat.txt'), 'utf8');
      const crashLogcat = await readFile(join(tempDir, 'crash-logcat.txt'), 'utf8');
      const connectivity = await readFile(join(tempDir, 'connectivity.txt'), 'utf8');
      const webViewRaw = await readFile(join(tempDir, 'webview-state.json'), 'utf8');

      for (const content of [logcat, crashLogcat, connectivity, webViewRaw, ...loggedErrors]) {
        expect(content).not.toContain('turnleaf-ci-only');
        expect(content).not.toContain('live-user-key');
        expect(content).not.toContain('leak-key');
        expect(content).not.toContain('inline-secret');
        expect(content).not.toContain('err-secret');
      }

      const parsedState = JSON.parse(webViewRaw);
      expect(parsedState.webView.connected).toBe(true);
      expect(parsedState.webView.state.networkStatus).toEqual({
        connected: true,
        connectionType: 'wifi',
      });
      expect(redactDiagnostics('{"x-api-key":"abc"}')).toBe('{"x-api-key":"[REDACTED]"}');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('skips attached-device failure capture unless explicitly opted in and gates raw screenshots separately', async () => {
    const blockedDir = await mkdtemp(join(tmpdir(), 'turnleaf-journey-blocked-'));
    const optedInDir = await mkdtemp(join(tmpdir(), 'turnleaf-journey-optin-'));
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

    try {
      const blockedExec = vi.fn(async () => ({ stdout: '', stderr: '' }));
      const blockedEvaluate = vi.fn(async () => ({}));

      await captureFailureDiagnostics({
        diagnosticsDir: blockedDir,
        serial: 'R5CT123456A',
        allowAttachedDevice: false,
        includeScreenshot: true,
        web: { evaluate: blockedEvaluate },
        error: new Error('physical device failure'),
        execFileImpl: blockedExec,
        logger: { error: () => {} },
      });

      expect(await readdir(blockedDir)).toEqual([]);
      expect(blockedExec).not.toHaveBeenCalled();
      expect(blockedEvaluate).not.toHaveBeenCalled();

      const optedInExec = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        if (subcommand === 'exec-out screencap -p') {
          return { stdout: pngBytes, stderr: Buffer.alloc(0) };
        }
        return { stdout: 'x-api-key: opted-in-secret\n', stderr: '' };
      });

      await captureFailureDiagnostics({
        diagnosticsDir: optedInDir,
        serial: 'R5CT123456A',
        allowAttachedDevice: true,
        includeScreenshot: false,
        error: new Error('physical device redacted diagnostics'),
        execFileImpl: optedInExec,
        logger: { error: () => {} },
      });

      expect((await readdir(optedInDir)).sort()).toEqual([...REDACTED_DIAGNOSTIC_FILES].sort());

      await captureFailureDiagnostics({
        diagnosticsDir: optedInDir,
        serial: 'R5CT123456A',
        allowAttachedDevice: true,
        includeScreenshot: true,
        error: new Error('physical device with local screenshot opt-in'),
        execFileImpl: optedInExec,
        logger: { error: () => {} },
      });

      expect((await readdir(optedInDir)).sort()).toEqual(
        [...REDACTED_DIAGNOSTIC_FILES, 'screencap.png'].sort(),
      );
      const screencap = await readFile(join(optedInDir, 'screencap.png'));
      expect(Buffer.compare(screencap, pngBytes)).toBe(0);
    } finally {
      await rm(blockedDir, { recursive: true, force: true });
      await rm(optedInDir, { recursive: true, force: true });
    }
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
});
