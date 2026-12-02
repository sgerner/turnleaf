import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import { resolveDeviceSerial } from './android-device.mjs';
import {
  REDACTED_DIAGNOSTIC_FILES,
  canCaptureDeviceDiagnostics,
  isTruthyEnv,
  main as smoke,
  redactDiagnostics,
} from './android-smoke.mjs';

const packageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';
const title = 'Turnleaf CI EPUB';
const key = 'turnleaf-ci-only';
const SCREENSHOT_MAX_BUFFER = 25 * 1024 * 1024;
const execFileAsync = promisify(execFile);
const coverPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
let deviceSerial;
const adb = async (...args) =>
  (
    await execFileAsync('adb', [...(deviceSerial ? ['-s', deviceSerial] : []), ...args], {
      timeout: 20_000,
    })
  ).stdout.trim();

export { REDACTED_DIAGNOSTIC_FILES, redactDiagnostics };

export async function waitFor(label, check, { timeoutMs = 30_000, pollMs = 250 } = {}) {
  const end = Date.now() + timeoutMs;
  let lastError;
  do {
    if (receivedSignal)
      throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
    try {
      const value = await check();
      if (receivedSignal)
        throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(pollMs);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}.`, { cause: lastError });
}

export function isOutboundWebViewRequest(rawUrl, appOrigin = 'https://localhost') {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return url.origin !== appOrigin;
  } catch {
    return false;
  }
}

export async function attachNetworkMonitor(cdp, { appOrigin = 'https://localhost' } = {}) {
  const outboundRequests = [];
  const unsubscribe = cdp.on('Network.requestWillBeSent', (params) => {
    const url = params?.request?.url;
    if (isOutboundWebViewRequest(url, appOrigin)) {
      outboundRequests.push(url);
    }
  });
  try {
    await cdp.send('Network.enable');
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return {
    outboundRequests,
    clear() {
      outboundRequests.length = 0;
    },
    assertNoOfflineRequests(context = 'offline reload') {
      if (outboundRequests.length > 0) {
        throw new Error(
          `Turnleaf emitted outbound WebView requests during ${context}: ${outboundRequests.join(', ')}.`,
        );
      }
    },
    dispose: unsubscribe,
  };
}

export async function connectWebView({
  adbRunner = adb,
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
  waitForImpl = waitFor,
  openTimeoutMs = 5_000,
  targetPackageName = packageName,
} = {}) {
  const pid = await waitForImpl('app process', () =>
    adbRunner('shell', 'pidof', targetPackageName),
  );
  const port = await adbRunner('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  let socket;
  try {
    const endpoint = await waitForImpl('debug WebView', async () => {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1000),
      });
      const pages = await response.json();
      return pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl;
    });
    socket = new WebSocketImpl(endpoint);
    await once(socket, 'open', { signal: AbortSignal.timeout(openTimeoutMs) });
    const cdp = createCdpClient(socket);
    try {
      const network = await attachNetworkMonitor(cdp);
      return {
        evaluate: (expression) => cdp.evaluate(expression),
        outboundRequests: network.outboundRequests,
        clearOutboundRequests: () => network.clear(),
        assertNoOfflineRequests: (context) => network.assertNoOfflineRequests(context),
        async close() {
          network.dispose();
          cdp.close();
          await adbRunner('forward', '--remove', `tcp:${port}`);
        },
      };
    } catch (error) {
      cdp.close();
      throw error;
    }
  } catch (error) {
    try {
      socket?.close();
    } catch {
      // Ignore errors closing an unopened or failed WebSocket handle.
    }
    await adbRunner('forward', '--remove', `tcp:${port}`);
    throw error;
  }
}

export async function startFixture({ crossOriginRedirects = false } = {}) {
  const epub = await readFile(
    new URL('../dev/kavita/data/Books/lorem-ipsum.epub', import.meta.url),
  );
  const uploads = [];
  let downloads = 0;
  let covers = 0;
  let coverRedirects = 0;
  let downloadRedirects = 0;
  let foreignAuthHeaders = 0;
  let requestCount = 0;
  let inFlightRequests = 0;
  let offline = false;
  let redirectCrossOrigin = crossOriginRedirects;
  const offlineRequests = [];
  const notFoundPaths = [];
  const foreignRequests = [];
  const emptyProgress = { libraryId: 1, seriesId: 1, volumeId: 1, chapterId: 1, pageNum: 0 };

  const foreignServer = createServer((request, response) => {
    foreignRequests.push(new URL(request.url, 'http://localhost').pathname);
    if (request.headers['x-api-key']) {
      foreignAuthHeaders += 1;
    }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('foreign');
  });
  foreignServer.listen(0, '127.0.0.1');
  await once(foreignServer, 'listening');
  const foreignPort = foreignServer.address().port;
  const foreignOrigin = `http://127.0.0.1:${foreignPort}`;

  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url, 'http://localhost');
    const path = requestUrl.pathname;
    if (path === '/connectivity-check') {
      response.writeHead(503).end();
      return;
    }
    requestCount += 1;
    inFlightRequests += 1;
    let settled = false;
    const onDone = () => {
      if (settled) return;
      settled = true;
      inFlightRequests -= 1;
    };
    response.once('finish', onDone);
    response.once('close', onDone);
    if (request.headers['x-api-key'] !== key) {
      response.writeHead(401).end();
      return;
    }
    if (offline) {
      offlineRequests.push(path);
      response.writeHead(503).end();
      return;
    }
    const pagesRead = uploads.at(-1)?.pageNum ?? 0;
    let body;
    switch (path) {
      case '/api/Health':
        body = { version: '0.0.0-ci' };
        break;
      case '/api/Library/libraries':
        body = [{ id: 1, name: 'Books', type: 2 }];
        break;
      case '/api/Series/v2':
        body = [{ id: 1, libraryId: 1, name: title, format: 3, pages: 2, pagesRead }];
        break;
      case '/api/Series/series-detail':
        body = {
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 1,
                  volumeId: 1,
                  title,
                  titleName,
                  pages: 2,
                  pagesRead,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: epub.length }],
                },
              ],
            },
          ],
        };
        break;
      case '/api/Image/series-cover':
        if (redirectCrossOrigin) {
          coverRedirects += 1;
          response
            .writeHead(302, {
              Location: `${foreignOrigin}/api/Image/series-cover${requestUrl.search}`,
            })
            .end();
          return;
        }
        covers += 1;
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': coverPng.length,
          })
          .end(coverPng);
        return;
      case '/api/Download/chapter':
        if (redirectCrossOrigin) {
          downloadRedirects += 1;
          response
            .writeHead(302, {
              Location: `${foreignOrigin}/api/Download/chapter${requestUrl.search}`,
            })
            .end();
          return;
        }
        downloads += 1;
        response
          .writeHead(200, {
            'Content-Type': 'application/epub+zip',
            'Content-Length': epub.length,
          })
          .end(epub);
        return;
      case '/api/Reader/get-progress':
        body = uploads.at(-1) ?? emptyProgress;
        break;
      case '/api/Reader/progress': {
        let json = '';
        for await (const chunk of request) json += chunk;
        try {
          uploads.push(JSON.parse(json));
          body = {};
        } catch {
          response.writeHead(400).end();
          return;
        }
        break;
      }
      default:
        notFoundPaths.push(path);
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  const titleName = title;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    foreignPort,
    uploads,
    get downloads() {
      return downloads;
    },
    get covers() {
      return covers;
    },
    get coverRedirects() {
      return coverRedirects;
    },
    get downloadRedirects() {
      return downloadRedirects;
    },
    get foreignAuthHeaders() {
      return foreignAuthHeaders;
    },
    get requestCount() {
      return requestCount;
    },
    get inFlightRequests() {
      return inFlightRequests;
    },
    offlineRequests,
    notFoundPaths,
    foreignRequests,
    setOffline(value) {
      offline = value;
    },
    setCrossOriginRedirects(value) {
      redirectCrossOrigin = value;
    },
    close() {
      server.close();
      foreignServer.close();
    },
  };
}

export const click = (selector) => `(() => {
  const button = document.querySelector(${JSON.stringify(selector)});
  if (!button || button.disabled) return false;
  button.click();
  return true;
})()`;

const chapter = (number) => `Array.from(document.querySelectorAll('iframe')).some(
  frame => frame.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
)`;

export async function turnUntilChapter(web, number) {
  const targetChapter = chapter(number);
  for (let turn = 0; turn < 20; turn += 1) {
    if (await web.evaluate(targetChapter)) return;
    const previousProgress = await web.evaluate(
      "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
    );
    if (!(await web.evaluate(click('[aria-label="Next page"]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    await waitFor(`chapter ${number} page turn`, async () => {
      if (await web.evaluate(targetChapter)) return true;
      const nextProgress = await web.evaluate(
        "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
      );
      return Number.isFinite(previousProgress) && nextProgress > previousProgress;
    });
  }
  throw new Error(`Could not reach chapter ${number} after 20 page turns.`);
}

const renderedCover = `(() => {
  const image = document.querySelector('[data-book-open]')?.parentElement?.querySelector('img');
  return Boolean(image && image.complete && image.naturalWidth > 0);
})()`;

const retryDownloadReady = `Array.from(document.querySelectorAll('button')).some(
  button => !button.disabled && button.textContent?.trim() === 'Retry download'
)`;

let receivedSignal;

function throwIfInterrupted() {
  if (receivedSignal) throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
}

function assertRedirectIsolation(fixture) {
  if (fixture.foreignRequests.length > 0 || fixture.foreignAuthHeaders > 0) {
    throw new Error(
      `Cross-origin redirect received ${fixture.foreignRequests.length} request(s) and ${fixture.foreignAuthHeaders} x-api-key header(s).`,
    );
  }
}

const webViewDiagnosticExpression = `(async () => {
  let networkStatus = null;
  try {
    networkStatus = (await Capacitor?.Plugins?.Network?.getStatus?.()) ?? null;
  } catch {
    networkStatus = null;
  }
  const controls = Array.from(document.querySelectorAll('button, input[type="checkbox"]')).map(
    (element) => ({
      tag: element.tagName.toLowerCase(),
      type: element.getAttribute('type') || undefined,
      disabled: Boolean(element.disabled),
      checked: element.tagName === 'INPUT' ? Boolean(element.checked) : undefined,
      label:
        element.getAttribute('aria-label') ||
        element.textContent?.trim()?.slice(0, 120) ||
        undefined,
    }),
  );
  const notices = Array.from(document.querySelectorAll('[role="alert"], [role="status"]'))
    .map((element) => element.textContent?.trim())
    .filter(Boolean);
  return {
    href: window.location.href,
    title: document.title,
    readyState: document.readyState,
    navigatorOnLine: navigator.onLine,
    networkStatus,
    notices,
    controls,
  };
})()`;

export async function setEmulatorOffline({ adbRunner = adb, web, fixture, waitForImpl = waitFor }) {
  await adbRunner('shell', 'svc', 'data', 'disable');
  await adbRunner('shell', 'svc', 'wifi', 'disable');
  let previousRequestCount = -1;
  await waitForImpl('disconnected state', async () => {
    const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (status?.connected !== false || status?.connectionType !== 'none') {
      previousRequestCount = -1;
      return false;
    }
    if (!fixture) return true;
    if (fixture.inFlightRequests > 0) {
      previousRequestCount = -1;
      return false;
    }
    const currentRequestCount = fixture.requestCount;
    const settled = currentRequestCount === previousRequestCount;
    previousRequestCount = currentRequestCount;
    return settled;
  });
}

export async function reconnectEmulatorWifi({
  adbRunner = adb,
  web,
  waitForImpl = waitFor,
  expectUnvalidated = true,
}) {
  await adbRunner('shell', 'svc', 'wifi', 'enable');
  await waitForImpl(expectUnvalidated ? 'unvalidated Wi-Fi state' : 'online state', async () => {
    const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    return expectUnvalidated
      ? status?.connectionType === 'wifi' && status?.connected === false
      : status?.connected === true;
  });
}

export async function captureFailureDiagnostics({
  diagnosticsDir = process.env.ANDROID_DIAGNOSTICS_DIR,
  serial = deviceSerial,
  web,
  fixture,
  error,
  allowAttachedDevice = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE),
  includeScreenshot = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT),
  execFileImpl = execFileAsync,
  logger = console,
} = {}) {
  const allowDeviceCapture = canCaptureDeviceDiagnostics(serial, { allowAttachedDevice });
  if (serial && !allowDeviceCapture) return;

  const serialArgs = allowDeviceCapture ? ['-s', serial] : [];
  const runAdbText = async (...args) =>
    allowDeviceCapture
      ? redactDiagnostics(
          (
            await execFileImpl('adb', [...serialArgs, ...args], {
              timeout: 20_000,
              maxBuffer: 10 * 1024 * 1024,
            }).catch(() => ({ stdout: '' }))
          ).stdout.trim(),
        )
      : '';

  const crashes = await runAdbText('logcat', '-d', '-b', 'crash', '-t', '80');
  if (crashes) logger.error(crashes);

  if (!diagnosticsDir) return;
  const targetDir = resolve(diagnosticsDir);
  await mkdir(targetDir, { recursive: true });

  let webViewSnapshot = { connected: false };
  if (web && allowDeviceCapture) {
    try {
      const state = await web.evaluate(webViewDiagnosticExpression);
      webViewSnapshot = { connected: true, state };
    } catch (evaluationError) {
      webViewSnapshot = {
        connected: false,
        evaluationError: redactDiagnostics(evaluationError?.message ?? evaluationError),
      };
    }
  }

  const [fullLogcat, connectivity] = await Promise.all([
    runAdbText('logcat', '-d', '-t', '500'),
    runAdbText('shell', 'dumpsys', 'connectivity'),
  ]);

  const summaryPayload = {
    serial: serial ?? null,
    packageName,
    error: redactDiagnostics(error?.stack || error?.message || error),
    cause: error?.cause
      ? redactDiagnostics(error.cause?.stack || error.cause?.message || error.cause)
      : null,
    fixture: fixture
      ? {
          uploadsCount: fixture.uploads.length,
          downloads: fixture.downloads,
          covers: fixture.covers,
          coverRedirects: fixture.coverRedirects,
          downloadRedirects: fixture.downloadRedirects,
          offlineRequests: fixture.offlineRequests,
          notFoundPaths: fixture.notFoundPaths,
          foreignRequests: fixture.foreignRequests,
          foreignAuthHeaders: fixture.foreignAuthHeaders,
        }
      : null,
    webView: webViewSnapshot,
  };

  await Promise.all([
    writeFile(join(targetDir, 'crash-logcat.txt'), `${crashes}\n`, 'utf8'),
    writeFile(join(targetDir, 'logcat.txt'), `${fullLogcat}\n`, 'utf8'),
    writeFile(join(targetDir, 'connectivity.txt'), `${connectivity}\n`, 'utf8'),
    writeFile(
      join(targetDir, 'webview-state.json'),
      `${redactDiagnostics(JSON.stringify(summaryPayload, null, 2))}\n`,
      'utf8',
    ),
  ]);

  if (allowDeviceCapture && includeScreenshot) {
    const screenshot = await execFileImpl('adb', [...serialArgs, 'exec-out', 'screencap', '-p'], {
      encoding: 'buffer',
      timeout: 20_000,
      maxBuffer: SCREENSHOT_MAX_BUFFER,
    }).catch(() => null);
    if (screenshot?.stdout?.length) {
      await writeFile(join(targetDir, 'screencap.png'), Buffer.from(screenshot.stdout));
    }
  }
}

async function run() {
  const onSignal = (signal) => {
    receivedSignal = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let fixture;
  let tunnel;
  let foreignTunnel;
  let web;
  let disabledNetwork = false;
  let previousCaptivePortalSettings;
  let journeyError;
  let cleanupError;
  let journeyPassed = false;
  try {
    deviceSerial = await resolveDeviceSerial({ emulatorOnly: true });
    throwIfInterrupted();
    fixture = await startFixture({ crossOriginRedirects: true });
    throwIfInterrupted();
    tunnel = `tcp:${fixture.port}`;
    await adb('reverse', tunnel, tunnel);
    foreignTunnel = `tcp:${fixture.foreignPort}`;
    await adb('reverse', foreignTunnel, foreignTunnel);
    throwIfInterrupted();
    await smoke({
      packageName,
      apkPath: process.env.ANDROID_APK_PATH,
      resetData: true,
      serial: deviceSerial,
      captureDiagnostics: false,
    });
    throwIfInterrupted();
    web = await connectWebView();
    await waitFor('onboarding', () => web.evaluate("!!document.querySelector('input[type=url]')"));
    await web.evaluate(`(() => {
      const fill = (selector, value) => {
        const input = document.querySelector(selector);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      fill('input[type=url]', 'http://127.0.0.1:${fixture.port}');
      fill('#kavita-auth-key', ${JSON.stringify(key)});
    })()`);
    await waitFor('HTTP consent control', () => web.evaluate(click('input[type=checkbox]')));
    await waitFor('onboarding submit control', () => web.evaluate(click('button[type=submit]')));

    await waitFor('catalog book card', () =>
      web.evaluate("Boolean(document.querySelector('[data-book-open]'))"),
    );
    await waitFor('blocked cross-origin cover redirect', () => fixture.coverRedirects >= 1);
    await waitFor('attempt redirected EPUB download', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor('blocked cross-origin EPUB redirect', () => web.evaluate(retryDownloadReady));
    if (fixture.downloadRedirects !== 1) {
      throw new Error('Expected one cross-origin EPUB redirect check.');
    }
    if (await web.evaluate(renderedCover)) {
      throw new Error('Expected cross-origin cover redirect to not render.');
    }
    assertRedirectIsolation(fixture);

    fixture.setCrossOriginRedirects(false);
    await waitFor('refresh library for online cover', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor('rendered online cover', () => web.evaluate(renderedCover));
    if (fixture.covers !== 1) throw new Error('Expected one cached cover transfer.');
    await waitFor('catalog book', () => web.evaluate(click('[data-book-open]')));
    await waitFor('downloaded first chapter', () => web.evaluate(chapter(1)));
    if (fixture.downloads !== 1) throw new Error('Expected one EPUB transfer.');

    disabledNetwork = true;
    await setEmulatorOffline({ adbRunner: adb, web, fixture, waitForImpl: waitFor });
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;
    // The outer reader margins change how many pages a chapter needs on each device.
    await turnUntilChapter(web, 2);
    await waitFor('reader position in the second chapter', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) >= 50',
      ),
    );
    await waitFor('return to library control', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('saved offline progress', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered offline cover before restart', () => web.evaluate(renderedCover));

    const offlineRequestsBeforeRestart = fixture.offlineRequests.length;
    await web.close();
    web = undefined;
    await adb('shell', 'am', 'force-stop', packageName);
    await adb(
      'shell',
      'am',
      'start',
      '-W',
      '-n',
      `${packageName}/app.turnleaf.reader.MainActivity`,
    );
    web = await connectWebView();
    await waitFor('rendered offline cover after restart', () => web.evaluate(renderedCover));
    web.assertNoOfflineRequests('offline restart');
    web.clearOutboundRequests();
    await web.evaluate(
      'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('offline reload navigation', () =>
      web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
    );
    await waitFor('rendered offline cover after reload', () => web.evaluate(renderedCover));
    await waitFor('offline catalog book', () => web.evaluate(click('[data-book-open]')));
    await waitFor('offline passage restored after restart', () => web.evaluate(chapter(2)));
    web.assertNoOfflineRequests('offline reload');
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent authenticated requests offline (${offlineRequestsBeforeRestart} before restart): ${fixture.offlineRequests.join(', ')}.`,
      );
    }

    const captivePortalSettingKeys = [
      'captive_portal_mode',
      'captive_portal_use_https',
      'captive_portal_http_url',
      'captive_portal_https_url',
      'test_url_expiration_time',
      'test_captive_portal_http_url',
      'test_captive_portal_https_url',
    ];
    previousCaptivePortalSettings = await Promise.all(
      captivePortalSettingKeys.map(async (settingKey) => [
        settingKey,
        await adb('shell', 'settings', 'get', 'global', settingKey),
      ]),
    );
    const deviceEpochSeconds = Number.parseInt(await adb('shell', 'date', '+%s'), 10);
    const expirationMs = String(
      (Number.isFinite(deviceEpochSeconds) ? deviceEpochSeconds : Math.floor(Date.now() / 1000)) *
        1000 +
        300_000,
    );
    const portalHttpUrl = `http://localhost:${fixture.port}/connectivity-check`;
    const portalHttpsUrl = `https://localhost:${fixture.port}/connectivity-check`;
    for (const [settingKey, value] of [
      ['captive_portal_mode', '1'],
      ['captive_portal_use_https', '0'],
      ['test_url_expiration_time', expirationMs],
      ['test_captive_portal_http_url', portalHttpUrl],
      ['test_captive_portal_https_url', portalHttpsUrl],
      ['captive_portal_http_url', portalHttpUrl],
      ['captive_portal_https_url', portalHttpsUrl],
    ]) {
      await adb('shell', 'settings', 'put', 'global', settingKey, value);
    }

    fixture.setOffline(false);
    await reconnectEmulatorWifi({ adbRunner: adb, web, waitForImpl: waitFor });
    await waitFor('queued passage uploaded after reconnect on unvalidated Wi-Fi', () =>
      fixture.uploads
        .slice(uploadCount)
        .some(
          (progress) =>
            progress.chapterId === 1 && progress.bookScrollId?.includes('DocFragment[2]'),
        ),
    );
    const syncNetworkStatus = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (syncNetworkStatus?.connectionType !== 'wifi' || syncNetworkStatus?.connected !== false) {
      throw new Error(
        `Expected unvalidated Wi-Fi during reconnect sync, got ${JSON.stringify(syncNetworkStatus)}.`,
      );
    }
    await waitFor('return to library after reconnect', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('saved passage after reconnect', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered cover after reconnect', () => web.evaluate(renderedCover));
    assertRedirectIsolation(fixture);
    if (fixture.notFoundPaths.length > 0) {
      throw new Error(
        `Fixture returned unexpected 404 responses: ${fixture.notFoundPaths.join(', ')}.`,
      );
    }
    throwIfInterrupted();
    journeyPassed = true;
  } catch (error) {
    journeyError = error;
    await captureFailureDiagnostics({
      serial: deviceSerial,
      web,
      fixture,
      error,
    }).catch(() => {});
  } finally {
    const cleanup = [];
    if (previousCaptivePortalSettings) {
      cleanup.push([
        'restore captive portal settings',
        async () => {
          for (const [settingKey, previousValue] of previousCaptivePortalSettings) {
            if (!previousValue || previousValue === 'null') {
              await adb('shell', 'settings', 'delete', 'global', settingKey);
            } else {
              await adb('shell', 'settings', 'put', 'global', settingKey, previousValue);
            }
          }
        },
      ]);
    }
    if (disabledNetwork) {
      cleanup.push(['restore Wi-Fi', () => adb('shell', 'svc', 'wifi', 'enable')]);
      cleanup.push(['restore mobile data', () => adb('shell', 'svc', 'data', 'enable')]);
    }
    if (web) cleanup.push(['close WebView debugger', () => web.close()]);
    if (foreignTunnel) {
      cleanup.push([
        'remove foreign ADB reverse tunnel',
        () => adb('reverse', '--remove', foreignTunnel),
      ]);
    }
    if (tunnel)
      cleanup.push(['remove ADB reverse tunnel', () => adb('reverse', '--remove', tunnel)]);

    const failures = await runCleanup(cleanup);
    fixture?.close();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    if (failures.length) {
      cleanupError = new Error(
        `${journeyPassed ? 'Reading journey passed, but cleanup failed' : 'Android journey cleanup failed'}: ${failures.join('; ')}`,
      );
    }
  }

  if (journeyError) {
    if (cleanupError) console.error(redactDiagnostics(cleanupError.message));
    throw journeyError;
  }
  if (cleanupError) throw cleanupError;
  console.log('Android reading journey passed: connect, download, read, restart offline, sync.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    console.error(redactDiagnostics(error?.stack || error?.message || error));
    process.exitCode ??= 1;
  });
}
