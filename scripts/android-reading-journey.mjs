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
export const JOURNEY_BOOK_TITLE = 'Café किताब ぎんこう';
export const JOURNEY_BOOK_AUTHOR = 'Émile प्रेमचंद 紫式部';
export const JOURNEY_BOOK_ID = 'primary:1:1';
export const JOURNEY_CHAPTER_HEADINGS = {
  1: 'अध्याय १ · 第1章 · Café',
  2: 'अध्याय २ · 第2章 · Résumé',
};
export const JOURNEY_LOCALE_PASSES = [
  {
    appLocales: 'en-US',
    lang: 'en',
    expectedOpenLabel: `Open ${JOURNEY_BOOK_TITLE}, by ${JOURNEY_BOOK_AUTHOR}, downloaded for offline reading, 50% complete`,
  },
  {
    appLocales: 'hi-IN',
    lang: 'hi',
    expectedOpenLabel: `${JOURNEY_BOOK_TITLE} खोलें, लेखक ${JOURNEY_BOOK_AUTHOR}, ऑफ़लाइन पढ़ने के लिए डाउनलोड किया गया, 50% पूर्ण`,
  },
  {
    appLocales: 'ja-JP',
    lang: 'ja',
    expectedOpenLabel: `${JOURNEY_BOOK_TITLE} を開く, 著者 ${JOURNEY_BOOK_AUTHOR}, オフライン読書用にダウンロード済み, 50% 完了`,
  },
];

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

export async function startFixture({ crossOriginRedirects = false } = {}) {
  const epub = await readFile(
    new URL('../dev/kavita/data/Books/multilingual-utf8.epub', import.meta.url),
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
        body = [
          {
            id: 1,
            libraryId: 1,
            name: JOURNEY_BOOK_TITLE,
            format: 3,
            pages: 2,
            pagesRead,
          },
        ];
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
                  title: JOURNEY_BOOK_TITLE,
                  titleName: JOURNEY_BOOK_TITLE,
                  pages: 2,
                  pagesRead,
                  format: 3,
                  writers: [{ name: JOURNEY_BOOK_AUTHOR }],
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
    response
      .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify(body));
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
    resetForLocalePass({ crossOriginRedirects: nextRedirects = false } = {}) {
      uploads.length = 0;
      downloads = 0;
      covers = 0;
      coverRedirects = 0;
      downloadRedirects = 0;
      requestCount = 0;
      offline = false;
      offlineRequests.length = 0;
      redirectCrossOrigin = nextRedirects;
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

export const chapter = (number) => `Array.from(document.querySelectorAll('iframe')).some(
  frame => frame.contentDocument?.querySelector('h1')?.textContent?.trim() === ${JSON.stringify(
    JOURNEY_CHAPTER_HEADINGS[number],
  )}
)`;

export async function turnUntilChapter(web, number) {
  const targetChapter = chapter(number);
  for (let turn = 0; turn < 20; turn += 1) {
    if (await web.evaluate(targetChapter)) return;
    const previousProgress = await web.evaluate(
      "Number(document.querySelector('[data-reader-progress]')?.getAttribute('aria-valuenow'))",
    );
    if (!(await web.evaluate(click('[data-reader-next]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    await waitFor(`chapter ${number} page turn`, async () => {
      if (await web.evaluate(targetChapter)) return true;
      const nextProgress = await web.evaluate(
        "Number(document.querySelector('[data-reader-progress]')?.getAttribute('aria-valuenow'))",
      );
      return Number.isFinite(previousProgress) && nextProgress > previousProgress;
    });
  }
  throw new Error(`Could not reach chapter ${number} after 20 page turns.`);
}

export const renderedCover = `(() => {
  const image = document.querySelector(${JSON.stringify(
    `article[data-book-id="${JOURNEY_BOOK_ID}"] img`,
  )});
  return Boolean(image && image.complete && image.naturalWidth > 0);
})()`;

export const retryDownloadReady = `(() => {
  const button = document.querySelector('[data-download-retry]');
  const alertText = document.querySelector('[role="alert"]')?.textContent?.trim() ?? '';
  return Boolean(button && !button.disabled && alertText.length > 0);
})()`;

export const savedBookProgress = (expectedOpenLabel) => `(() => {
  const card = document.querySelector(${JSON.stringify(
    `article[data-book-id="${JOURNEY_BOOK_ID}"]`,
  )});
  if (!card) return false;
  const progress = card.querySelector('[role="progressbar"]');
  const openButton = card.querySelector('[data-book-open]');
  return (
    progress?.getAttribute('aria-valuenow') === '50' &&
    openButton?.getAttribute('aria-label') === ${JSON.stringify(expectedOpenLabel)}
  );
})()`;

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

async function returnToLibrary(web, label) {
  await waitFor(label, async () => {
    if (await web.evaluate(click('[data-reader-back]'))) return true;
    await web.evaluate(
      `${click('[data-reader-top-reveal]')} || ${click('[data-reader-toggle-controls]')}`,
    );
    return false;
  });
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
  let configuredAppLocales = false;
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

    const captivePortalSettingKeys = [
      'captive_portal_mode',
      'captive_portal_use_https',
      'captive_portal_http_url',
      'captive_portal_https_url',
      'test_url_expiration_time',
      'test_captive_portal_http_url',
      'test_captive_portal_https_url',
    ];
    const restoreCaptivePortalSettings = async () => {
      if (!previousCaptivePortalSettings) return;
      for (const [settingKey, previousValue] of previousCaptivePortalSettings) {
        if (!previousValue || previousValue === 'null') {
          await adb('shell', 'settings', 'delete', 'global', settingKey);
        } else {
          await adb('shell', 'settings', 'put', 'global', settingKey, previousValue);
        }
      }
      previousCaptivePortalSettings = undefined;
    };

    for (const [passIndex, pass] of JOURNEY_LOCALE_PASSES.entries()) {
      const checkRedirects = passIndex === 0;
      fixture.resetForLocalePass({ crossOriginRedirects: checkRedirects });
      configuredAppLocales = true;
      await smoke({
        packageName,
        apkPath: process.env.ANDROID_APK_PATH,
        installApk: passIndex === 0,
        resetData: true,
        appLocales: pass.appLocales,
        serial: deviceSerial,
      });
      throwIfInterrupted();
      web = await connectWebView();
      await waitFor(`onboarding (${pass.appLocales})`, () =>
        web.evaluate("!!document.querySelector('input[type=url]')"),
      );
      await waitFor(`document lang ${pass.lang} (${pass.appLocales})`, async () => {
        const lang = await web.evaluate('document.documentElement.lang');
        return lang === pass.lang;
      });
      await web.evaluate(`(() => {
        const fill = (selector, value) => {
          const input = document.querySelector(selector);
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        fill('input[type=url]', 'http://127.0.0.1:${fixture.port}');
        fill('#kavita-auth-key', ${JSON.stringify(key)});
      })()`);
      await waitFor(`HTTP consent control (${pass.appLocales})`, () =>
        web.evaluate(click('input[type=checkbox]')),
      );
      await waitFor(`submit onboarding (${pass.appLocales})`, () =>
        web.evaluate(click('button[type=submit]')),
      );

      const bookOpenSelector = `article[data-book-id="${JOURNEY_BOOK_ID}"] [data-book-open]`;
      await waitFor(`catalog book card (${pass.appLocales})`, () =>
        web.evaluate(`Boolean(document.querySelector(${JSON.stringify(bookOpenSelector)}))`),
      );

      if (checkRedirects) {
        await waitFor('blocked cross-origin cover redirect', () => fixture.coverRedirects >= 1);
        await waitFor('attempt redirected EPUB download', () =>
          web.evaluate(click(bookOpenSelector)),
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
          web.evaluate(click('[data-library-refresh]')),
        );
      }

      await waitFor(`rendered online cover (${pass.appLocales})`, () =>
        web.evaluate(renderedCover),
      );
      if (fixture.covers !== 1) {
        throw new Error(`Expected one cached cover transfer in ${pass.appLocales}.`);
      }
      await waitFor(`catalog book (${pass.appLocales})`, () =>
        web.evaluate(click(bookOpenSelector)),
      );
      await waitFor(`downloaded UTF-8 first chapter (${pass.appLocales})`, () =>
        web.evaluate(chapter(1)),
      );
      if (fixture.downloads !== 1) {
        throw new Error(`Expected one EPUB transfer in ${pass.appLocales}.`);
      }

      disabledNetwork = true;
      await adb('shell', 'svc', 'data', 'disable');
      await adb('shell', 'svc', 'wifi', 'disable');
      let previousRequestCount = -1;
      await waitFor(`disconnected state (${pass.appLocales})`, async () => {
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
      const uploadCount = fixture.uploads.length;
      await waitFor(`next-page control (${pass.appLocales})`, () =>
        web.evaluate("Boolean(document.querySelector('[data-reader-next]:not(:disabled)'))"),
      );
      // The outer reader margins change how many pages a chapter needs on each device.
      await turnUntilChapter(web, 2);
      await waitFor(`reader position in the second chapter (${pass.appLocales})`, () =>
        web.evaluate(
          'Number(document.querySelector("[data-reader-progress]")?.getAttribute("aria-valuenow")) >= 50',
        ),
      );
      await returnToLibrary(web, `return to library control (${pass.appLocales})`);
      await waitFor(`saved offline progress and localized label (${pass.appLocales})`, () =>
        web.evaluate(savedBookProgress(pass.expectedOpenLabel)),
      );
      await waitFor(`rendered offline cover before restart (${pass.appLocales})`, () =>
        web.evaluate(renderedCover),
      );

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
      await waitFor(`document lang after restart (${pass.appLocales})`, async () => {
        const lang = await web.evaluate('document.documentElement.lang');
        return lang === pass.lang;
      });
      await waitFor(`rendered offline cover after restart (${pass.appLocales})`, () =>
        web.evaluate(renderedCover),
      );
      web.assertNoOfflineRequests(`offline restart (${pass.appLocales})`);
      web.clearOutboundRequests();
      await web.evaluate(
        'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
      );
      await waitFor(`offline reload navigation (${pass.appLocales})`, () =>
        web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
      );
      await waitFor(`document lang after offline reload (${pass.appLocales})`, async () => {
        const lang = await web.evaluate('document.documentElement.lang');
        return lang === pass.lang;
      });
      await waitFor(`rendered offline cover after reload (${pass.appLocales})`, () =>
        web.evaluate(renderedCover),
      );
      await waitFor(`offline catalog book (${pass.appLocales})`, () =>
        web.evaluate(click(bookOpenSelector)),
      );
      await waitFor(`offline UTF-8 passage restored after restart (${pass.appLocales})`, () =>
        web.evaluate(chapter(2)),
      );
      web.assertNoOfflineRequests(`offline reload (${pass.appLocales})`);
      if (fixture.offlineRequests.length > 0) {
        throw new Error(
          `Turnleaf sent authenticated requests offline in ${pass.appLocales} (${offlineRequestsBeforeRestart} before restart): ${fixture.offlineRequests.join(', ')}.`,
        );
      }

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
      await adb('shell', 'svc', 'wifi', 'enable');
      await waitFor(`unvalidated Wi-Fi state (${pass.appLocales})`, async () => {
        const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
        return status?.connectionType === 'wifi' && status?.connected === false;
      });
      await waitFor(
        `queued passage uploaded after reconnect on unvalidated Wi-Fi (${pass.appLocales})`,
        () =>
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
          `Expected unvalidated Wi-Fi during reconnect sync (${pass.appLocales}), got ${JSON.stringify(syncNetworkStatus)}.`,
        );
      }
      await returnToLibrary(web, `return to library after reconnect (${pass.appLocales})`);
      await waitFor(`saved passage and localized label after reconnect (${pass.appLocales})`, () =>
        web.evaluate(savedBookProgress(pass.expectedOpenLabel)),
      );
      await waitFor(`rendered cover after reconnect (${pass.appLocales})`, () =>
        web.evaluate(renderedCover),
      );
      assertRedirectIsolation(fixture);
      if (fixture.notFoundPaths.length > 0) {
        throw new Error(
          `Fixture returned unexpected 404 responses: ${fixture.notFoundPaths.join(', ')}.`,
        );
      }
      await restoreCaptivePortalSettings();
      await adb('shell', 'svc', 'data', 'enable');
      disabledNetwork = false;
      await web.close();
      web = undefined;
      throwIfInterrupted();
    }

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
    if (configuredAppLocales) {
      cleanup.push([
        'reset per-app locales',
        () => adb('shell', 'cmd', 'locale', 'set-app-locales', packageName, '--locales', ''),
      ]);
    }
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
    `Android reading journey passed across locales (${JOURNEY_LOCALE_PASSES.map((pass) => pass.appLocales).join(', ')}): connect, download, read UTF-8, restart offline, sync.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    console.error(error);
    process.exitCode ??= 1;
  });
}
