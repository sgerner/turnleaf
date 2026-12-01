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
  let offline = false;
  let redirectCrossOrigin = crossOriginRedirects;
  let remoteProgress = null;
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
        body = remoteProgress ?? uploads.at(-1) ?? emptyProgress;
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
    offlineRequests,
    notFoundPaths,
    foreignRequests,
    setOffline(value) {
      offline = value;
    },
    setCrossOriginRedirects(value) {
      redirectCrossOrigin = value;
    },
    setRemoteProgress(value) {
      remoteProgress = value;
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

export const visibleParagraph = (snippet) => `(() => {
  const container = document.querySelector('.epub-container') ?? document.querySelector('.reader-viewport');
  if (!container) return false;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0) return false;
  return Array.from(document.querySelectorAll('iframe')).some((frame) => {
    const doc = frame.contentDocument;
    if (!doc) return false;
    const frameRect = frame.getBoundingClientRect();
    return Array.from(doc.querySelectorAll('p')).some((paragraph) => {
      if (!paragraph.textContent?.includes(${JSON.stringify(snippet)})) return false;
      return Array.from(paragraph.getClientRects()).some((rect) => {
        if (rect.width <= 0 && rect.height <= 0) return false;
        const left = frameRect.left + rect.left;
        const right = frameRect.left + rect.right;
        return right > containerRect.left + 1 && left < containerRect.right - 1;
      });
    });
  });
})()`;

export const activeThemeCssIncludes = (expectedSnippet) => `(() => {
  const frames = Array.from(document.querySelectorAll('iframe'));
  return frames.some((frame) => {
    const doc = frame.contentDocument;
    if (!doc) return false;
    const styles = doc.querySelectorAll('#epubjs-inserted-css-turnleaf');
    if (styles.length !== 1) return false;
    return Boolean(styles[0]?.textContent?.includes(${JSON.stringify(expectedSnippet)}));
  });
})()`;

export async function applyReaderAppearance(
  web,
  { fontSizes = [24, 30, 34], lineHeight, margin, paragraphSpacing, publisherStyles } = {},
) {
  await waitFor('open appearance panel', async () => {
    if (await web.evaluate("Boolean(document.querySelector('#reader-appearance'))")) return true;
    if (await web.evaluate(click('[aria-controls="reader-appearance"]'))) return false;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
  const finalFontSize = fontSizes.at(-1);
  await web.evaluate(`(() => {
    const panel = document.querySelector('#reader-appearance');
    if (!panel) return false;
    const setSlider = (label, values) => {
      const input = panel.querySelector('input[aria-label=' + JSON.stringify(label) + ']');
      if (!input) throw new Error('Missing slider: ' + label);
      for (const value of values) {
        input.value = String(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setSlider('Text size', ${JSON.stringify(fontSizes)});
    ${lineHeight === undefined ? '' : `setSlider('Line height', [${JSON.stringify(lineHeight)}]);`}
    ${margin === undefined ? '' : `setSlider('Page margins', [${JSON.stringify(margin)}]);`}
    ${paragraphSpacing === undefined ? '' : `setSlider('Paragraph spacing', [${JSON.stringify(paragraphSpacing)}]);`}
    ${
      typeof publisherStyles === 'boolean'
        ? `(() => {
      const label = Array.from(panel.querySelectorAll('label')).find((item) =>
        item.textContent?.includes('Respect publisher formatting'),
      );
      const checkbox = label?.querySelector('input[type="checkbox"]');
      if (!checkbox) throw new Error('Missing publisher formatting toggle');
      if (checkbox.checked !== ${JSON.stringify(publisherStyles)}) {
        checkbox.checked = ${JSON.stringify(publisherStyles)};
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })();`
        : ''
    }
    return true;
  })()`);
  if (finalFontSize !== undefined) {
    await waitFor(`#291 theme CSS (${finalFontSize}px)`, () =>
      web.evaluate(activeThemeCssIncludes(`font-size: ${finalFontSize}px !important;`)),
    );
  }
  if (margin !== undefined) {
    await waitFor(`outer reader margin (${margin}px)`, () =>
      web.evaluate(
        `document.querySelector('.reader-shell')?.style.getPropertyValue('--reader-margin') === '${margin}px'`,
      ),
    );
  }
  await waitFor('close appearance panel', async () => {
    if (!(await web.evaluate("Boolean(document.querySelector('#reader-appearance'))"))) return true;
    await web.evaluate(click('#reader-appearance button[title="Close"]'));
    return false;
  });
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
    await web.evaluate(click('button[type=submit]'));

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
    fixture.setRemoteProgress({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[1]/body/p[4]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    });
    await waitFor('catalog book', () => web.evaluate(click('[data-book-open]')));
    await waitFor('downloaded first chapter', () => web.evaluate(chapter(1)));
    if (fixture.downloads !== 1) throw new Error('Expected one EPUB transfer.');
    await waitFor('restored remote XPath passage in chapter 1', () =>
      web.evaluate(visibleParagraph('Nemo enim ipsam voluptatem')),
    );

    // Reflow through #291 coalesced appearance controls and verify the XPath-anchored passage
    // stays visible past page 1 while #epubjs-inserted-css-turnleaf updates in place.
    await applyReaderAppearance(web, {
      fontSizes: [24, 28, 30],
      lineHeight: 2.0,
      margin: 48,
      paragraphSpacing: 1.2,
      publisherStyles: false,
    });
    await waitFor('XPath passage preserved after #291 appearance reflow', async () => {
      const visible = await web.evaluate(visibleParagraph('Nemo enim ipsam voluptatem'));
      const progress = await web.evaluate(
        "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
      );
      return visible && Number.isFinite(progress) && progress > 0;
    });

    // Verify broken mid-session XPath preflight keeps the active chapter and #291 theme CSS intact.
    fixture.setRemoteProgress({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[2]/body/p[99]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    });
    await waitFor('trigger mid-session sync', async () => {
      if (
        await web.evaluate(
          'Boolean(document.querySelector(\'[aria-labelledby="reader-sync-confirm-title"]\'))',
        )
      ) {
        return true;
      }
      if (await web.evaluate(click('[aria-label="Sync latest reading position"]'))) return false;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('confirm broken sync target', () =>
      web.evaluate(`(() => {
        const dialog = document.querySelector('[aria-labelledby="reader-sync-confirm-title"]');
        const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find((button) =>
          button.textContent?.includes('Go to latest'),
        );
        if (!confirm) return false;
        confirm.click();
        return true;
      })()`),
    );
    await waitFor('broken XPath preflight error dialog', () =>
      web.evaluate(
        "Boolean(document.querySelector('#reader-error-description')?.textContent?.includes('could not be opened'))",
      ),
    );
    await waitFor('dismiss preflight error dialog', async () => {
      if (!(await web.evaluate("Boolean(document.querySelector('#reader-error-description'))"))) {
        return true;
      }
      await web.evaluate(click('[aria-labelledby="reader-error-title"] button'));
      return false;
    });
    if (!(await web.evaluate(visibleParagraph('Nemo enim ipsam voluptatem')))) {
      throw new Error('Expected broken XPath preflight to preserve active Chapter 1 passage.');
    }
    fixture.setRemoteProgress(null);

    disabledNetwork = true;
    await adb('shell', 'svc', 'wifi', 'disable');
    await adb('shell', 'svc', 'data', 'disable');
    await waitFor('disconnected state', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connected === false && status?.connectionType === 'none';
    });
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;

    // Close and reopen offline to confirm the resolved XPath local CFI and #291 appearance persisted in SQLite.
    await waitFor('return to library after XPath reflow', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('offline catalog book after XPath reflow', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor('offline reopen restores XPath CFI and #291 appearance', async () => {
      const visible = await web.evaluate(visibleParagraph('Nemo enim ipsam voluptatem'));
      const styled = await web.evaluate(activeThemeCssIncludes('font-size: 30px !important;'));
      const progress = await web.evaluate(
        "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
      );
      return visible && styled && Number.isFinite(progress) && progress > 0;
    });

    // The outer reader margins and #291 typography change how many pages a chapter needs on each device.
    await turnUntilChapter(web, 2);
    // Advance one page deeper inside multi-page Chapter 2 and reflow via #291 slider (30px -> 34px)
    // so local progress persistence is verified through the #291 appearance/reflow path across cold restart.
    await waitFor('advance into second page of chapter 2', () =>
      web.evaluate(click('[aria-label="Next page"]')),
    );
    await waitFor('reader position past start of second chapter', () =>
      web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow")) > 50',
      ),
    );
    await applyReaderAppearance(web, { fontSizes: [32, 34] });
    await waitFor('reader position preserved in chapter 2 after #291 reflow', async () => {
      const inSecondChapter = await web.evaluate(chapter(2));
      const styled = await web.evaluate(activeThemeCssIncludes('font-size: 34px !important;'));
      const progress = await web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow"))',
      );
      return inSecondChapter && styled && Number.isFinite(progress) && progress > 50;
    });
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
    await waitFor('offline passage and #291 appearance restored after restart', async () => {
      const inSecondChapter = await web.evaluate(chapter(2));
      const styled = await web.evaluate(activeThemeCssIncludes('font-size: 34px !important;'));
      const marginSet = await web.evaluate(
        "document.querySelector('.reader-shell')?.style.getPropertyValue('--reader-margin') === '48px'",
      );
      const progress = await web.evaluate(
        'Number(document.querySelector(".reader-progress")?.getAttribute("aria-valuenow"))',
      );
      return inSecondChapter && styled && marginSet && Number.isFinite(progress) && progress > 50;
    });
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
    await waitFor('queued passage uploaded after reconnect on unvalidated Wi-Fi', () =>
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
