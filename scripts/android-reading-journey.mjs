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
    return {
      evaluate: (expression) => cdp.evaluate(expression),
      async close() {
        cdp.close();
        await adb('forward', '--remove', `tcp:${port}`);
      },
    };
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

const click = (selector) => `(() => {
  const button = document.querySelector(${JSON.stringify(selector)});
  if (!button || button.disabled) return false;
  button.click();
  return true;
})()`;

const chapter = (number) => `Array.from(document.querySelectorAll('iframe')).some(
  frame => frame.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
)`;

export const readerChapterSnapshot = (number) => `(() => {
  const container = document.querySelector('.epub-container');
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    item => item.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  if (!container || !frame?.contentDocument) return null;
  const viewportRect = container.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  if (viewportRect.width <= 0) return null;
  const visibleParagraphIds = Array.from(frame.contentDocument.querySelectorAll('p[id]'))
    .filter(paragraph => {
      const rects = Array.from(paragraph.getClientRects()).filter(
        rect => rect.width > 0 || rect.height > 0
      );
      return rects.some(rect => {
        const left = frameRect.left - viewportRect.left + rect.left;
        const right = frameRect.left - viewportRect.left + rect.right;
        return right > 0.5 && left < viewportRect.width - 0.5;
      });
    })
    .map(paragraph => paragraph.id);
  const headingRect = frame.contentDocument.querySelector('h1')?.getBoundingClientRect();
  const headingLeft = headingRect ? frameRect.left - viewportRect.left + headingRect.left : 0;
  const headingRight = headingRect ? frameRect.left - viewportRect.left + headingRect.right : 0;
  const headingVisible = Boolean(
    headingRect && headingRight > 0.5 && headingLeft < viewportRect.width - 0.5
  );
  const progressValue = Number(
    document.querySelector('.reader-progress')?.getAttribute('aria-valuenow') ?? NaN
  );
  const bodyWidth = parseFloat(frame.contentDocument.body?.style?.width ?? '');
  const frameWidth = parseFloat(frame.style.width || '');
  return {
    scrollLeft: Math.round(container.scrollLeft),
    viewportWidth: Math.round(bodyWidth || Math.floor(viewportRect.width) || container.clientWidth),
    scrollWidth: Math.round(frameWidth || container.scrollWidth),
    progressValue,
    headingVisible,
    visibleParagraphIds,
  };
})()`;

const readerPositionState = `(() => {
  const container = document.querySelector('.epub-container');
  const heading = Array.from(document.querySelectorAll('iframe'))
    .map(frame => frame.contentDocument?.querySelector('h1')?.textContent ?? '')
    .find(Boolean) ?? '';
  if (!container || !heading) return null;
  const rect = container.getBoundingClientRect();
  return {
    key: \`\${heading}:\${Math.round(container.scrollLeft)}\`,
    height: Math.round(rect.height),
  };
})()`;

const networkOfflineCheck =
  "Capacitor.Plugins.Network.getStatus().then(status => status?.connected === false && status?.connectionType === 'none')";

export async function waitForOfflineState(
  web,
  { fixture = null, settleMs = 350, now = Date.now } = {},
) {
  let disconnectedSince = null;
  let previousRequestCount = -1;
  await waitFor('offline state', async () => {
    const disconnected = Boolean(await web.evaluate(networkOfflineCheck));
    if (!disconnected || (fixture && fixture.inFlightRequests > 0)) {
      disconnectedSince = null;
      previousRequestCount = -1;
      return false;
    }
    if (fixture) {
      const currentRequestCount = fixture.requestCount;
      if (previousRequestCount !== -1 && currentRequestCount !== previousRequestCount) {
        disconnectedSince = null;
        previousRequestCount = currentRequestCount;
        return false;
      }
      previousRequestCount = currentRequestCount;
    }
    const currentTime = now();
    if (disconnectedSince === null) {
      disconnectedSince = currentTime;
      return settleMs <= 0 && !fixture;
    }
    return currentTime - disconnectedSince >= settleMs;
  });
}

export function chapter2Progress(snapshot) {
  const pageIndex = Math.round(snapshot.scrollLeft / snapshot.viewportWidth);
  const pageCount = Math.max(1, Math.round(snapshot.scrollWidth / snapshot.viewportWidth));
  return Math.round(((1 + pageIndex / pageCount) / 2) * 100);
}

function snapshotPageIndex(snapshot) {
  return Math.round(snapshot.scrollLeft / snapshot.viewportWidth);
}

function matchesColumnScrollLeft(snapshot, expectedPageIndex) {
  const expectedScrollLeft = expectedPageIndex * snapshot.viewportWidth;
  const tolerance = Math.max(2, expectedPageIndex * 2);
  return Math.abs(snapshot.scrollLeft - expectedScrollLeft) <= tolerance;
}

export function matchesRestoredMidChapter(saved, candidate) {
  if (!saved || !candidate || candidate.viewportWidth <= 0 || saved.viewportWidth <= 0) {
    return false;
  }
  const savedPageIndex = snapshotPageIndex(saved);
  const candidatePageIndex = snapshotPageIndex(candidate);
  return (
    candidatePageIndex === savedPageIndex &&
    matchesColumnScrollLeft(candidate, savedPageIndex) &&
    candidate.progressValue === saved.progressValue &&
    !candidate.headingVisible &&
    candidate.visibleParagraphIds.length > 0 &&
    candidate.visibleParagraphIds.join(',') === saved.visibleParagraphIds.join(',')
  );
}

export function matchesAdvancedMidChapter(restored, candidate) {
  if (!restored || !candidate || candidate.viewportWidth <= 0 || restored.viewportWidth <= 0) {
    return false;
  }
  const expectedPageIndex = snapshotPageIndex(restored) + 1;
  return (
    snapshotPageIndex(candidate) === expectedPageIndex &&
    matchesColumnScrollLeft(candidate, expectedPageIndex) &&
    Math.abs(candidate.progressValue - chapter2Progress(candidate)) <= 1 &&
    candidate.progressValue >= restored.progressValue &&
    candidate.visibleParagraphIds.length > 0 &&
    candidate.visibleParagraphIds.join(',') !== restored.visibleParagraphIds.join(',')
  );
}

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

    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    await waitForOfflineState(web, { fixture });
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;
    // The outer reader margins change how many pages a chapter needs on each device.
    const turnNextPage = async (label) => {
      let before = await waitFor(`${label} (before)`, () => web.evaluate(readerPositionState));
      await waitFor(`${label} (click)`, () => web.evaluate(click('[aria-label="Next page"]')));
      let heightChangedAt = 0;
      let retriedAfterResize = false;
      return waitFor(`${label} (relocated)`, async () => {
        const after = await web.evaluate(readerPositionState);
        if (!after) return false;
        if (after.key !== before.key) return after.key;
        if (!retriedAfterResize && after.height !== before.height) {
          if (!heightChangedAt) {
            heightChangedAt = Date.now();
          } else if (Date.now() - heightChangedAt >= 300) {
            retriedAfterResize = true;
            before = after;
            await web.evaluate(click('[aria-label="Next page"]'));
          }
        }
        return false;
      });
    };
    for (let step = 0; step < 36 && !(await web.evaluate(chapter(2))); step += 1) {
      await turnNextPage(`advance toward second chapter (${step + 1})`);
    }
    await waitFor('second chapter', () => web.evaluate(chapter(2)));
    await turnNextPage('advance into second chapter page 2');
    await turnNextPage('advance into second chapter page 3');
    const savedMidChapter = await waitFor(
      'mid-chapter reader position in the second chapter',
      async () => {
        const snapshot = await web.evaluate(readerChapterSnapshot(2));
        if (!snapshot) return false;
        const midChapter =
          snapshot.scrollWidth >= snapshot.viewportWidth * 4 &&
          snapshot.scrollLeft >= snapshot.viewportWidth * 2 &&
          Math.abs(snapshot.progressValue - chapter2Progress(snapshot)) <= 1 &&
          snapshot.progressValue > 50 &&
          !snapshot.headingVisible &&
          snapshot.visibleParagraphIds.length > 0;
        return midChapter ? snapshot : false;
      },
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
    await waitFor('offline catalog book', () => web.evaluate(click('[data-book-open]')));
    let lastRestoredSnapshot = null;
    const restoredMidChapter = await waitFor(
      'mid-chapter offline passage restored after restart',
      async () => {
        const snapshot = await web.evaluate(readerChapterSnapshot(2));
        if (!snapshot || snapshot.visibleParagraphIds.length === 0 || snapshot.progressValue <= 0) {
          return false;
        }
        lastRestoredSnapshot = snapshot;
        return matchesRestoredMidChapter(savedMidChapter, snapshot) ? snapshot : false;
      },
    ).catch((error) => {
      if (lastRestoredSnapshot) {
        throw new Error(
          `Offline reopen rewound mid-chapter position: expected ${JSON.stringify(savedMidChapter)}, got ${JSON.stringify(lastRestoredSnapshot)}.`,
          { cause: error },
        );
      }
      throw error;
    });
    await turnNextPage('advance one page after offline restore');
    const advancedAfterRestore = await waitFor('next column after offline restore', async () => {
      const snapshot = await web.evaluate(readerChapterSnapshot(2));
      return matchesAdvancedMidChapter(restoredMidChapter, snapshot) ? snapshot : false;
    });
    if (advancedAfterRestore.progressValue < restoredMidChapter.progressValue) {
      throw new Error('Expected next page after offline restore to preserve forward progress.');
    }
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
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi state', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    await waitFor('queued mid-chapter passage uploaded after reconnect on unvalidated Wi-Fi', () =>
      fixture.uploads
        .slice(uploadCount)
        .some(
          (progress) =>
            progress.chapterId === 1 &&
            /^\/\/body\/DocFragment\[2\]\/body\/p\[\d+\]$/.test(progress.bookScrollId ?? ''),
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
