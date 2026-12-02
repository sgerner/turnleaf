import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import {
  REDACTED_DIAGNOSTIC_FILES,
  attachNetworkMonitor,
  captureFailureDiagnostics,
  click,
  connectWebView,
  isOutboundWebViewRequest,
  reconnectEmulatorWifi,
  redactDiagnostics,
  setEmulatorOffline,
  startFixture,
  turnUntilChapter,
  waitFor,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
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
