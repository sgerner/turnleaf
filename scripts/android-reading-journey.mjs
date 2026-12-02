import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import { resolveDeviceSerial } from './android-device.mjs';
import { main as smoke } from './android-smoke.mjs';

const packageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';
const title = 'Turnleaf CI EPUB';
const secondTitle = 'Turnleaf CI Second EPUB';
const key = 'turnleaf-ci-only';
const coverPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
let deviceSerial;
const adb = async (...args) =>
  (
    await promisify(execFile)('adb', [...(deviceSerial ? ['-s', deviceSerial] : []), ...args], {
      timeout: 20_000,
    })
  ).stdout.trim();

async function waitFor(label, check) {
  const end = Date.now() + 30_000;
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
    await delay(250);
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

async function connectWebView() {
  const pid = await waitFor('app process', () => adb('shell', 'pidof', packageName));
  const port = await adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  try {
    const endpoint = await waitFor('debug WebView', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1000),
      });
      const pages = await response.json();
      return pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(endpoint);
    await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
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
          await adb('forward', '--remove', `tcp:${port}`);
        },
      };
    } catch (error) {
      cdp.close();
      throw error;
    }
  } catch (error) {
    await adb('forward', '--remove', `tcp:${port}`);
    throw error;
  }
}

export async function startFixture({ crossOriginRedirects = false, secondBook = false } = {}) {
  const epub = await readFile(
    new URL('../dev/kavita/data/Books/lorem-ipsum.epub', import.meta.url),
  );
  const uploads = [];
  let downloads = 0;
  let covers = 0;
  let coverRedirects = 0;
  let downloadRedirects = 0;
  let progressRedirectIntercepts = 0;
  let cellularBlockedRequests = 0;
  let foreignAuthHeaders = 0;
  let requestCount = 0;
  let inFlightRequests = 0;
  let offline = false;
  let cellularUnreachable = false;
  let redirectCrossOrigin = crossOriginRedirects;
  let onNextProgressRedirect = null;
  const offlineRequests = [];
  const notFoundPaths = [];
  const foreignRequests = [];
  const latestUploadForChapter = (chapterId) => {
    for (let index = uploads.length - 1; index >= 0; index -= 1) {
      if (uploads[index]?.chapterId === chapterId) return uploads[index];
    }
    return null;
  };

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
    if (cellularUnreachable) {
      cellularBlockedRequests += 1;
      request.socket.destroy();
      return;
    }
    const pagesReadForChapter = (chapterId) => latestUploadForChapter(chapterId)?.pageNum ?? 0;
    let body;
    switch (path) {
      case '/api/Health':
        body = { version: '0.0.0-ci' };
        break;
      case '/api/Library/libraries':
        body = [{ id: 1, name: 'Books', type: 2 }];
        break;
      case '/api/Series/v2':
        body = [
          {
            id: 1,
            libraryId: 1,
            name: title,
            format: 3,
            pages: 2,
            pagesRead: pagesReadForChapter(1),
          },
          ...(secondBook
            ? [
                {
                  id: 2,
                  libraryId: 1,
                  name: secondTitle,
                  format: 3,
                  pages: 2,
                  pagesRead: pagesReadForChapter(2),
                },
              ]
            : []),
        ];
        break;
      case '/api/Series/series-detail': {
        const seriesId = Number(requestUrl.searchParams.get('seriesId') ?? '1');
        const bookTitle = seriesId === 2 ? secondTitle : title;
        const chapterId = seriesId === 2 ? 2 : 1;
        body = {
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: chapterId,
                  volumeId: seriesId,
                  title: bookTitle,
                  titleName: bookTitle,
                  pages: 2,
                  pagesRead: pagesReadForChapter(chapterId),
                  format: 3,
                  files: [{ id: chapterId, format: 3, extension: '.epub', bytes: epub.length }],
                },
              ],
            },
          ],
        };
        break;
      }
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
      case '/api/Reader/get-progress': {
        const chapterId = Number(requestUrl.searchParams.get('chapterId') ?? '1');
        const seriesId = chapterId === 2 ? 2 : 1;
        body = latestUploadForChapter(chapterId) ?? {
          libraryId: 1,
          seriesId,
          volumeId: seriesId,
          chapterId,
          pageNum: 0,
        };
        break;
      }
      case '/api/Reader/progress': {
        let json = '';
        for await (const chunk of request) json += chunk;
        if (onNextProgressRedirect && requestUrl.searchParams.get('redirected') !== '1') {
          const hook = onNextProgressRedirect;
          onNextProgressRedirect = null;
          progressRedirectIntercepts += 1;
          await hook();
          response
            .writeHead(307, {
              Location: '/api/Reader/progress?redirected=1',
            })
            .end();
          return;
        }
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
    get progressRedirectIntercepts() {
      return progressRedirectIntercepts;
    },
    get cellularBlockedRequests() {
      return cellularBlockedRequests;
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
    setCellularUnreachable(value) {
      cellularUnreachable = value;
    },
    setCrossOriginRedirects(value) {
      redirectCrossOrigin = value;
    },
    interceptNextProgressRedirect(hook) {
      onNextProgressRedirect = hook;
    },
    close() {
      server.close();
      foreignServer.close();
    },
  };
}

const click = (selector) => `(() => {
  const button = document.querySelector(${JSON.stringify(selector)});
  if (!button || button.disabled) return false;
  button.click();
  return true;
})()`;

const clickOpenBook = (bookTitle) => `(() => {
  const expected = ${JSON.stringify(`Open ${bookTitle}`)};
  const button = Array.from(document.querySelectorAll('[data-book-open]')).find((candidate) => {
    const label = candidate.getAttribute('aria-label') ?? '';
    return label === expected || label.startsWith(expected + ', ');
  });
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

const renderedCovers = (count) => `(() => {
  const images = Array.from(document.querySelectorAll('[data-book-index] img'));
  return images.length >= ${count} && images.every((image) => image.complete && image.naturalWidth > 0);
})()`;

const retryDownloadReady = `Array.from(document.querySelectorAll('button')).some(
  button => !button.disabled && button.textContent?.trim() === 'Retry download'
)`;

async function returnToLibrary(web, label = 'return to library control') {
  await waitFor(label, async () => {
    if (!(await web.evaluate("Boolean(document.querySelector('.reader-shell'))"))) return true;
    if (await web.evaluate(click('[aria-label="Back to library"]'))) {
      return !(await web.evaluate("Boolean(document.querySelector('.reader-shell'))"));
    }
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
}

async function waitForDisconnectedSettled(web, fixture, expectedInFlight = 0) {
  let previousRequestCount = -1;
  await waitFor('disconnected state', async () => {
    const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (
      status?.connected !== false ||
      status?.connectionType !== 'none' ||
      fixture.inFlightRequests !== expectedInFlight
    ) {
      previousRequestCount = -1;
      return false;
    }
    const currentRequestCount = fixture.requestCount;
    const settled = currentRequestCount === previousRequestCount;
    previousRequestCount = currentRequestCount;
    return settled;
  });
}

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
    fixture = await startFixture({ crossOriginRedirects: true, secondBook: true });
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
    await waitFor('submit onboarding', () => web.evaluate(click('button[type=submit]')));

    await waitFor('catalog book cards', () =>
      web.evaluate("document.querySelectorAll('[data-book-index]').length === 2"),
    );
    await waitFor('blocked cross-origin cover redirects', () => fixture.coverRedirects >= 2);
    await waitFor('attempt redirected EPUB download', () => web.evaluate(clickOpenBook(title)));
    await waitFor('blocked cross-origin EPUB redirect', () => web.evaluate(retryDownloadReady));
    if (fixture.downloadRedirects !== 1) {
      throw new Error('Expected one cross-origin EPUB redirect check.');
    }
    if (await web.evaluate(renderedCovers(1))) {
      throw new Error('Expected cross-origin cover redirect to not render.');
    }
    assertRedirectIsolation(fixture);

    fixture.setCrossOriginRedirects(false);
    await waitFor('refresh library for online covers', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor('rendered online covers', () => web.evaluate(renderedCovers(2)));
    if (fixture.covers !== 2)
      throw new Error(`Expected 2 cached cover transfers, got ${fixture.covers}.`);

    // Download second book online, return to Library, then download first book online.
    await waitFor('open second catalog book online', () =>
      web.evaluate(clickOpenBook(secondTitle)),
    );
    await waitFor('downloaded second book first chapter', () => web.evaluate(chapter(1)));
    await returnToLibrary(web, 'return to library after second download');
    await waitFor('open first catalog book online', () => web.evaluate(clickOpenBook(title)));
    await waitFor('downloaded first chapter', () => web.evaluate(chapter(1)));
    if (fixture.downloads !== 2) {
      throw new Error(`Expected 2 EPUB transfers, got ${fixture.downloads}.`);
    }

    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    await waitForDisconnectedSettled(web, fixture, 0);
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;

    // Read book 1 to chapter 2 (50%) offline, then unmount Reader back to Library.
    await turnUntilChapter(web, 2);
    await waitFor('reader position in the second chapter for book 1', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) >= 50',
      ),
    );
    await returnToLibrary(web, 'return to library after offline book 1 read');
    await waitFor('saved offline progress for book 1', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );

    // Read book 2 to chapter 2 (50%) offline so sync_queue holds [chapterId 1, chapterId 2] in order.
    await waitFor('open second book offline', () => web.evaluate(clickOpenBook(secondTitle)));
    await waitFor('second book chapter 1 offline', () => web.evaluate(chapter(1)));
    await turnUntilChapter(web, 2);
    await waitFor('reader position in the second chapter for book 2', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) >= 50',
      ),
    );
    await returnToLibrary(web, 'return to library after offline book 2 read');
    await waitFor('saved offline progress for book 2', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${secondTitle}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered offline covers before restart', () => web.evaluate(renderedCovers(2)));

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
    await waitFor('rendered offline covers after restart', () => web.evaluate(renderedCovers(2)));
    web.assertNoOfflineRequests('offline restart');
    web.clearOutboundRequests();
    await web.evaluate(
      'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('offline reload navigation', () =>
      web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
    );
    await waitFor('rendered offline covers after reload', () => web.evaluate(renderedCovers(2)));
    await waitFor('offline catalog book 1', () => web.evaluate(clickOpenBook(title)));
    await waitFor('offline passage restored after restart', () => web.evaluate(chapter(2)));
    web.assertNoOfflineRequests('offline reload');
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent authenticated requests offline (${offlineRequestsBeforeRestart} before restart): ${fixture.offlineRequests.join(', ')}.`,
      );
    }

    // 1. Bring up cellular while home LAN Kavita is unreachable over cellular so Turnleaf marks kavitaUnreachable.
    fixture.setCellularUnreachable(true);
    fixture.setOffline(false);
    await adb('shell', 'svc', 'data', 'enable');
    await waitFor('cellular transport and LAN unreachable probe', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'cellular' && fixture.cellularBlockedRequests >= 1;
    });

    // 2. Configure captive portal 503 so Wi-Fi joins as unvalidated LAN Wi-Fi (connected: false, connectionType: 'wifi'),
    // and intercept the first /api/Reader/progress POST to drop Wi-Fi mid-307-redirect before hop 2 can dispatch.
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

    fixture.interceptNextProgressRedirect(async () => {
      await waitFor('unvalidated Wi-Fi handover before mid-redirect disconnect', async () => {
        const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
        return status?.connectionType === 'wifi' && status?.connected === false;
      });
      await adb('shell', 'svc', 'wifi', 'disable');
      await adb('shell', 'svc', 'data', 'disable');
      await waitForDisconnectedSettled(web, fixture, 1);
      await delay(300);
      fixture.setOffline(true);
    });
    fixture.setCellularUnreachable(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'disable');

    await waitFor(
      'mid-upload 307 redirect disconnect settled',
      () => fixture.progressRedirectIntercepts === 1 && fixture.inFlightRequests === 0,
    );
    await returnToLibrary(web, 'unmount Reader after mid-redirect disconnect');
    await waitFor('library cards visible after mid-redirect disconnect', () =>
      web.evaluate("document.querySelectorAll('[data-book-index]').length === 2"),
    );
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent authenticated requests during offline redirect/unmount: ${fixture.offlineRequests.join(', ')}.`,
      );
    }
    if (fixture.uploads.slice(uploadCount).length !== 0) {
      throw new Error('Expected interrupted 307 progress upload to remain queued until reconnect.');
    }

    // 3. Reconnect on unvalidated LAN Wi-Fi and verify ordered [1, 2] retry drain + latest progress on reopen.
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi state', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    await waitFor('both queued passages drained in order on unvalidated Wi-Fi', () => {
      const drained = fixture.uploads.slice(uploadCount);
      return (
        drained.length >= 2 &&
        drained[0]?.chapterId === 1 &&
        drained[0]?.bookScrollId?.includes('DocFragment[2]') &&
        drained[1]?.chapterId === 2 &&
        drained[1]?.bookScrollId?.includes('DocFragment[2]')
      );
    });
    const syncNetworkStatus = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (syncNetworkStatus?.connectionType !== 'wifi' || syncNetworkStatus?.connected !== false) {
      throw new Error(
        `Expected unvalidated Wi-Fi during reconnect sync, got ${JSON.stringify(syncNetworkStatus)}.`,
      );
    }
    await waitFor('saved passage after reconnect for both books', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]')) &&
         Boolean(document.querySelector('[aria-label="Open ${secondTitle}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered covers after reconnect', () => web.evaluate(renderedCovers(2)));

    // Reopen book 1 on unvalidated LAN Wi-Fi and verify Chapter 2 (50%) is preserved.
    await waitFor('reopen book 1 after reconnect sync', () => web.evaluate(clickOpenBook(title)));
    await waitFor('latest passage preserved on reopen', () => web.evaluate(chapter(2)));
    await returnToLibrary(web, 'return to library after reopen verification');
    await waitFor('rendered covers at end of journey', () => web.evaluate(renderedCovers(2)));

    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent authenticated requests offline: ${fixture.offlineRequests.join(', ')}.`,
      );
    }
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
    if (deviceSerial) {
      const crashes = await adb('logcat', '-d', '-b', 'crash', '-t', '80').catch(() => '');
      if (crashes) console.error(crashes);
    }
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
    if (cleanupError) console.error(cleanupError.message);
    throw journeyError;
  }
  if (cleanupError) throw cleanupError;
  console.log('Android reading journey passed: connect, download, read, restart offline, sync.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    console.error(error);
    process.exitCode ??= 1;
  });
}
