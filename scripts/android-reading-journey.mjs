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
const key = 'turnleaf-ci-only';
const rotatedKey = 'turnleaf-ci-rotated';
const secureStorageKey = 'turnleaf_server_primary_api_key';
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
  let activeKey = key;
  let version = '0.0.0-ci';
  let redirectCrossOrigin = crossOriginRedirects;
  const offlineRequests = [];
  const unauthorizedRequests = [];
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
    if (offline) {
      offlineRequests.push(path);
      response.writeHead(503).end();
      return;
    }
    if (request.headers['x-api-key'] !== activeKey) {
      unauthorizedRequests.push(path);
      response.writeHead(401).end();
      return;
    }
    const pagesRead = uploads.at(-1)?.pageNum ?? 0;
    let body;
    switch (path) {
      case '/api/Health':
        body = { version };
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
    unauthorizedRequests,
    notFoundPaths,
    foreignRequests,
    setOffline(value) {
      offline = value;
    },
    setApiKey(nextKey, nextVersion = version) {
      activeKey = nextKey;
      version = nextVersion;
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

const click = (selector) => `(() => {
  const button = document.querySelector(${JSON.stringify(selector)});
  if (!button || button.disabled) return false;
  button.click();
  return true;
})()`;

const chapter = (number) => `Array.from(document.querySelectorAll('iframe')).some(
  frame => frame.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
)`;

export async function turnUntilChapter(web, number, direction = 'next') {
  const targetChapter = chapter(number);
  const controlSelector =
    direction === 'previous' ? '[aria-label="Previous page"]' : '[aria-label="Next page"]';
  for (let turn = 0; turn < 20; turn += 1) {
    if (await web.evaluate(targetChapter)) return;
    const previousProgress = await web.evaluate(
      "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
    );
    if (!(await web.evaluate(click(controlSelector)))) {
      throw new Error(`The ${direction}-page control is unavailable.`);
    }
    await waitFor(`chapter ${number} page turn`, async () => {
      if (await web.evaluate(targetChapter)) return true;
      const nextProgress = await web.evaluate(
        "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
      );
      return (
        Number.isFinite(previousProgress) &&
        (direction === 'previous'
          ? nextProgress < previousProgress
          : nextProgress > previousProgress)
      );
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

  async function waitForSecureStorageFlush(expectPresent) {
    await waitFor(
      expectPresent ? 'persisted SecureStorage key' : 'removed SecureStorage key',
      async () => {
        try {
          const xml = await adb(
            'shell',
            'run-as',
            packageName,
            'cat',
            'shared_prefs/WSSecureStorageSharedPreferences.xml',
          );
          const completeXml = xml.includes('</map>') || /<map\s*\/>/.test(xml);
          return completeXml && xml.includes(`name="${secureStorageKey}"`) === expectPresent;
        } catch (error) {
          const output = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}\n${error?.message ?? ''}`;
          if (output.includes('not debuggable')) {
            await delay(500);
            return true;
          }
          return false;
        }
      },
    );
  }

  async function restartApp() {
    if (web) {
      await web.close();
      web = undefined;
    }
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
  }

  async function returnToLibrary(label) {
    await waitFor(label, async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
  }

  async function enterOfflineState(label = 'disconnected state') {
    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    let previousRequestCount = -1;
    await waitFor(label, async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      if (
        status?.connected !== false ||
        status?.connectionType !== 'none' ||
        fixture.inFlightRequests > 0
      ) {
        previousRequestCount = -1;
        return false;
      }
      const currentRequestCount = fixture.requestCount;
      const settled = currentRequestCount === previousRequestCount;
      previousRequestCount = currentRequestCount;
      return settled;
    });
    fixture.setOffline(true);
  }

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

    await enterOfflineState();
    const uploadCount = fixture.uploads.length;
    // The outer reader margins change how many pages a chapter needs on each device.
    await turnUntilChapter(web, 2);
    await waitFor('reader position in the second chapter', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) >= 50',
      ),
    );
    await returnToLibrary('return to library control');
    await waitFor('saved offline progress', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered offline cover before restart', () => web.evaluate(renderedCover));

    // Phase 2: degraded offline startup when saved key is missing from SecureStorage.
    await web.evaluate(
      `Capacitor.Plugins.SecureStorage.internalRemoveItem({ prefixedKey: ${JSON.stringify(secureStorageKey)}, sync: false }).then(() => true)`,
    );
    await waitForSecureStorageFlush(false);
    const offlineRequestsBeforeRestart = fixture.offlineRequests.length;
    await restartApp();
    await waitFor('missing-key alert in degraded offline library', () =>
      web.evaluate(
        `document.querySelector('[data-credential-alert="missing"]') !== null && document.querySelectorAll('.alert').length === 1`,
      ),
    );
    await waitFor('rendered offline cover after restart', () => web.evaluate(renderedCover));
    web.assertNoOfflineRequests('offline restart');
    web.clearOutboundRequests();
    await web.evaluate(
      'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('offline reload navigation', () =>
      web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
    );
    await waitFor('missing-key alert after offline reload', () =>
      web.evaluate(
        `document.querySelector('[data-credential-alert="missing"]') !== null && document.querySelectorAll('.alert').length === 1`,
      ),
    );
    await waitFor('rendered offline cover after reload', () => web.evaluate(renderedCover));
    await waitFor('offline catalog book without saved key', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor('offline passage restored without saved key', () => web.evaluate(chapter(2)));
    web.assertNoOfflineRequests('offline reload');
    await returnToLibrary('return to library from missing-key offline reader');
    await waitFor('missing-key alert after closing offline reader', () =>
      web.evaluate(`document.querySelector('[data-credential-alert="missing"]') !== null`),
    );
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent requests while offline (${offlineRequestsBeforeRestart} before restart): ${fixture.offlineRequests.join(', ')}.`,
      );
    }

    // Phase 3: offline restart with restored stale key, then reconnect on unvalidated Wi-Fi to verify 401 circuit breaker & consolidated alert.
    await web.evaluate(
      `Capacitor.Plugins.SecureStorage.internalSetItem({ prefixedKey: ${JSON.stringify(secureStorageKey)}, data: ${JSON.stringify(JSON.stringify(key))}, sync: false, access: 0 }).then(() => true)`,
    );
    await waitForSecureStorageFlush(true);
    fixture.setApiKey(rotatedKey, '0.0.1-rotated');
    await restartApp();
    await waitFor('offline library with restored stale key', () =>
      web.evaluate(
        `document.querySelector('[data-credential-alert]') === null && Boolean(document.querySelector('[data-book-open]')) && document.body.textContent.includes('No network connection. Showing your saved library.')`,
      ),
    );
    web.assertNoOfflineRequests('offline restart with restored stale key');
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent requests during offline restart: ${fixture.offlineRequests.join(', ')}.`,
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

    fixture.unauthorizedRequests.length = 0;
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi state', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    await waitFor('consolidated rejected-key alert after reconnect on unvalidated Wi-Fi', () =>
      web.evaluate(
        `document.querySelector('[data-credential-alert="rejected"]') !== null && document.querySelectorAll('.alert').length === 1`,
      ),
    );
    await waitFor('rendered cached cover while key is rejected', () => web.evaluate(renderedCover));
    await waitFor('downloaded book while key is rejected', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor('offline passage while key is rejected', () => web.evaluate(chapter(2)));
    await returnToLibrary('return to library while key is rejected');
    await waitFor('consolidated rejected-key alert after closing reader', () =>
      web.evaluate(
        `document.querySelector('[data-credential-alert="rejected"]') !== null && document.querySelectorAll('.alert').length === 1`,
      ),
    );
    const allowedInitial401Paths = new Set(['/api/Series/v2', '/api/Reader/progress']);
    const seenInitial401Paths = new Set();
    const unexpected401 =
      fixture.unauthorizedRequests.length === 0 ||
      fixture.unauthorizedRequests.some((reqPath) => {
        if (!allowedInitial401Paths.has(reqPath) || seenInitial401Paths.has(reqPath)) {
          return true;
        }
        seenInitial401Paths.add(reqPath);
        return false;
      });
    if (unexpected401) {
      throw new Error(
        `Expected at most one initial /api/Series/v2 and/or /api/Reader/progress 401 before circuit breaker tripped, saw: ${fixture.unauthorizedRequests.join(', ') || 'none'}.`,
      );
    }
    if (fixture.uploads.length !== uploadCount) {
      throw new Error('Queued progress uploaded before key rotation.');
    }

    // Phase 4: key rotation in Settings on unvalidated Wi-Fi clears circuit breaker and flushes queued progress.
    await waitFor('recover key in Settings control', () =>
      web.evaluate(click('[data-credential-recover]')),
    );
    await waitFor('replacement API key input', () =>
      web.evaluate("Boolean(document.querySelector('#replacement-api-key'))"),
    );
    await waitFor('submit replacement API key', () =>
      web.evaluate(`(() => {
        const input = document.querySelector('#replacement-api-key');
        if (!input) return false;
        input.value = ${JSON.stringify(rotatedKey)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const submit = input.closest('form')?.querySelector('button[type="submit"]');
        if (!submit || submit.disabled) return false;
        submit.click();
        return true;
      })()`),
    );
    await waitFor('queued passage uploaded after key rotation on unvalidated Wi-Fi', () =>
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
    await waitFor('credential alert cleared and saved passage preserved after key rotation', () =>
      web.evaluate(
        `!document.querySelector('[data-credential-alert]') && Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    await waitFor('rendered cover after reconnect', () => web.evaluate(renderedCover));

    // Phase 5: offline journey 2/3 — disconnect, turn back to chapter 1, verify zero offline requests, reconnect & sync.
    await waitFor('open book for offline journey 2', () => web.evaluate(click('[data-book-open]')));
    await waitFor('restored chapter 2 before offline journey 2', () => web.evaluate(chapter(2)));
    await enterOfflineState('disconnected state (offline journey 2)');
    const uploadCountJourney2 = fixture.uploads.length;
    await turnUntilChapter(web, 1, 'previous');
    await waitFor('reader position in chapter 1 (offline journey 2)', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) < 50',
      ),
    );
    await returnToLibrary('return to library after offline journey 2');
    await waitFor('queued offline progress in library (journey 2)', () =>
      web.evaluate(
        "document.body.textContent.includes('No network connection. Showing your saved library.') && document.body.textContent.includes('1 reading progress update waiting to sync.')",
      ),
    );
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent requests while offline in journey 2: ${fixture.offlineRequests.join(', ')}.`,
      );
    }
    if (fixture.uploads.length !== uploadCountJourney2) {
      throw new Error('Queued progress uploaded while offline in journey 2.');
    }
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi reconnect (journey 2)', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    await waitFor('queued chapter 1 passage uploaded after reconnect (journey 2)', () =>
      fixture.uploads
        .slice(uploadCountJourney2)
        .some(
          (progress) =>
            progress.chapterId === 1 && progress.bookScrollId?.includes('DocFragment[1]'),
        ),
    );
    await waitFor('library online and sync queue drained (journey 2)', () =>
      web.evaluate(
        "!document.body.textContent.includes('No network connection') && !document.body.textContent.includes('waiting to sync')",
      ),
    );

    // Phase 6: offline journey 3/3 — disconnect, turn forward to chapter 2, verify zero offline requests, reconnect & sync.
    await waitFor('open book for offline journey 3', () => web.evaluate(click('[data-book-open]')));
    await waitFor('restored chapter 1 before offline journey 3', () => web.evaluate(chapter(1)));
    await enterOfflineState('disconnected state (offline journey 3)');
    const uploadCountJourney3 = fixture.uploads.length;
    await turnUntilChapter(web, 2, 'next');
    await waitFor('reader position in chapter 2 (offline journey 3)', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) >= 50',
      ),
    );
    await returnToLibrary('return to library after offline journey 3');
    await waitFor('queued offline progress in library (journey 3)', () =>
      web.evaluate(
        `document.body.textContent.includes('No network connection. Showing your saved library.') && document.body.textContent.includes('1 reading progress update waiting to sync.') && Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent requests while offline in journey 3: ${fixture.offlineRequests.join(', ')}.`,
      );
    }
    if (fixture.uploads.length !== uploadCountJourney3) {
      throw new Error('Queued progress uploaded while offline in journey 3.');
    }
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi reconnect (journey 3)', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    await waitFor('queued chapter 2 passage uploaded after reconnect (journey 3)', () =>
      fixture.uploads
        .slice(uploadCountJourney3)
        .some(
          (progress) =>
            progress.chapterId === 1 && progress.bookScrollId?.includes('DocFragment[2]'),
        ),
    );
    await waitFor('library online and sync queue drained (journey 3)', () =>
      web.evaluate(
        `!document.body.textContent.includes('No network connection') && !document.body.textContent.includes('waiting to sync') && Boolean(document.querySelector('[aria-label="Open ${title}, downloaded for offline reading, 50% complete"]'))`,
      ),
    );
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent requests while offline across 3 consecutive journeys: ${fixture.offlineRequests.join(', ')}.`,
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
  console.log(
    'Android reading journey passed: connect, download, missing-key offline startup, 401 gating, rotate key, 3 consecutive offline sync journeys.',
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    if (process.env.GITHUB_ACTIONS) {
      const detail = [error?.message, error?.cause?.message].filter(Boolean).join(' | ');
      console.error(`::error::${detail.replace(/\r?\n/g, ' ')}`);
    }
    console.error(error);
    process.exitCode ??= 1;
  });
}
