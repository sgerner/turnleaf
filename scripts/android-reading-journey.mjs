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
  let catalogSeries = [
    {
      id: 1,
      libraryId: 1,
      volumeId: 1,
      chapterId: 1,
      title,
      pages: 2,
      isbn: '9780000000001',
    },
  ];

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
    const latestProgressForChapter = (chapterId) => {
      for (let index = uploads.length - 1; index >= 0; index -= 1) {
        if (uploads[index]?.chapterId === chapterId) return uploads[index];
      }
      return undefined;
    };
    let body;
    switch (path) {
      case '/api/Health':
        body = { version: '0.0.0-ci' };
        break;
      case '/api/Library/libraries':
        body = [{ id: 1, name: 'Books', type: 2 }];
        break;
      case '/api/Series/v2':
        body = catalogSeries.map((entry) => {
          const progress = latestProgressForChapter(entry.chapterId);
          return {
            id: entry.id,
            libraryId: entry.libraryId ?? 1,
            name: entry.title,
            format: 3,
            pages: entry.pages ?? 2,
            pagesRead: progress?.pageNum ?? 0,
          };
        });
        break;
      case '/api/Series/series-detail': {
        const requestedSeriesId = Number.parseInt(
          requestUrl.searchParams.get('seriesId') ?? '1',
          10,
        );
        const entry =
          catalogSeries.find((item) => item.id === requestedSeriesId) ?? catalogSeries[0];
        if (!entry) {
          response.writeHead(404).end();
          return;
        }
        const progress = latestProgressForChapter(entry.chapterId);
        body = {
          volumes: [
            {
              id: entry.volumeId ?? entry.id,
              chapters: [
                {
                  id: entry.chapterId,
                  volumeId: entry.volumeId ?? entry.id,
                  title: entry.title,
                  titleName: entry.title,
                  pages: entry.pages ?? 2,
                  pagesRead: progress?.pageNum ?? 0,
                  format: 3,
                  ...(entry.isbn ? { isbn: entry.isbn } : {}),
                  files: [
                    {
                      id: entry.chapterId,
                      format: 3,
                      extension: '.epub',
                      bytes: epub.length,
                    },
                  ],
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
        const requestedChapterId = Number.parseInt(
          requestUrl.searchParams.get('chapterId') ?? '1',
          10,
        );
        const matched = latestProgressForChapter(requestedChapterId);
        if (matched) {
          body = matched;
        } else {
          const entry = catalogSeries.find((item) => item.chapterId === requestedChapterId);
          body = entry
            ? {
                libraryId: entry.libraryId ?? 1,
                seriesId: entry.id,
                volumeId: entry.volumeId ?? entry.id,
                chapterId: entry.chapterId,
                pageNum: 0,
              }
            : emptyProgress;
        }
        break;
      }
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
    setSeriesCatalog(nextSeries) {
      catalogSeries = nextSeries.map((entry) => ({ ...entry }));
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

const clickByText = (text) => `(() => {
  const button = Array.from(document.querySelectorAll('button')).find(
    candidate => !candidate.disabled && candidate.textContent?.trim() === ${JSON.stringify(text)}
  );
  if (!button) return false;
  button.click();
  return true;
})()`;

const runAs = (...args) => adb('shell', 'run-as', packageName, ...args);

async function queryTurnleafSqlite(web, statement, values = []) {
  const result = await web.evaluate(
    `Capacitor.Plugins.CapacitorSQLite.query({
      database: 'turnleaf',
      statement: ${JSON.stringify(statement)},
      values: ${JSON.stringify(values)},
      readonly: false,
    })`,
  );
  return result?.values ?? [];
}

async function runTurnleafSqlite(web, statement, values = []) {
  return web.evaluate(
    `Capacitor.Plugins.CapacitorSQLite.run({
      database: 'turnleaf',
      statement: ${JSON.stringify(statement)},
      values: ${JSON.stringify(values)},
      transaction: false,
    })`,
  );
}

async function executeTurnleafSqliteDdl(web, statements) {
  return web.evaluate(
    `Capacitor.Plugins.CapacitorSQLite.execute({
      database: 'turnleaf',
      statements: ${JSON.stringify(statements)},
      transaction: false,
    })`,
  );
}

async function downloadBookOfflineViaMenu(web, idSuffix, label) {
  await waitFor(`open actions for ${label}`, () =>
    web.evaluate(
      click(`article[data-book-id$=${JSON.stringify(idSuffix)}] button[data-book-actions]`),
    ),
  );
  await waitFor(`trigger offline download for ${label}`, () =>
    web.evaluate(clickByText('Download for offline')),
  );
  await waitFor(`completed offline download for ${label}`, () =>
    web.evaluate(
      `Boolean(document.querySelector('article[data-book-id$=${JSON.stringify(idSuffix)}] [aria-label*="downloaded for offline reading"]'))`,
    ),
  );
}

async function verifyPopulatedNativeStorageJourney(fixture, getWeb, setWeb) {
  const book2Title = 'Second CI EPUB';
  const book3Title = 'Retained Notes EPUB';
  const book4Title = 'Pruned Offline EPUB';
  const book5Title = 'Deleted Remap EPUB';

  fixture.setSeriesCatalog([
    { id: 1, libraryId: 1, volumeId: 1, chapterId: 1, title, pages: 2, isbn: '9780000000001' },
    {
      id: 2,
      libraryId: 1,
      volumeId: 2,
      chapterId: 20,
      title: book2Title,
      pages: 2,
      isbn: '9780000000002',
    },
    {
      id: 3,
      libraryId: 1,
      volumeId: 3,
      chapterId: 30,
      title: book3Title,
      pages: 2,
      isbn: '9780000000003',
    },
    {
      id: 4,
      libraryId: 1,
      volumeId: 4,
      chapterId: 40,
      title: book4Title,
      pages: 2,
      isbn: '9780000000004',
    },
    {
      id: 5,
      libraryId: 1,
      volumeId: 5,
      chapterId: 50,
      title: book5Title,
      pages: 2,
      isbn: '9780000000005',
    },
  ]);

  let web = getWeb();
  await waitFor('native connectivity settled before populated storage journey', async () => {
    const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    return Boolean(status?.connected && status.connectionType !== 'none');
  });
  await waitFor('all 5 populated catalog cards', async () => {
    if (await web.evaluate("document.querySelectorAll('article[data-book-id]').length === 5")) {
      return true;
    }
    await web.evaluate(click('[aria-label="Refresh library"]'));
    return false;
  });

  await downloadBookOfflineViaMenu(web, ':2:20', book2Title);
  await downloadBookOfflineViaMenu(web, ':4:40', book4Title);
  await downloadBookOfflineViaMenu(web, ':5:50', book5Title);

  // Open Book 3 in Reader to download it, advance to Chapter 2 (50% progress), and save a reader highlight + note.
  await waitFor('open retained-notes book', () =>
    web.evaluate(click('article[data-book-id$=":3:30"] [data-book-open]')),
  );
  await waitFor('retained-notes book Chapter 1', () => web.evaluate(chapter(1)));
  await turnUntilChapter(web, 2);
  await waitFor('open reader notes panel', async () => {
    if (await web.evaluate(click('[aria-label="Notes: highlights and annotations"]'))) return true;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
  await waitFor('populate offline reader note draft', () =>
    web.evaluate(`(() => {
      const textarea = document.querySelector('#reader-annotations textarea');
      if (!textarea) return false;
      textarea.value = 'Offline emulator note';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`),
  );
  await waitFor('submit highlight and note', () =>
    web.evaluate(click('#reader-annotations button[type="submit"]')),
  );
  await waitFor('saved highlight confirmation', () =>
    web.evaluate(
      "document.querySelector('#reader-annotations')?.textContent?.includes('Offline emulator note')",
    ),
  );
  await waitFor('close reader notes panel', () =>
    web.evaluate(click('[aria-label="Close highlights and notes"]')),
  );
  await waitFor('return to library from retained-notes book', async () => {
    if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
  await waitFor('retained-notes card shows downloaded 50% progress', () =>
    web.evaluate(
      `Boolean(document.querySelector('[aria-label="Open ${book3Title}, downloaded for offline reading, 50% complete"]'))`,
    ),
  );

  // Relocate Book 2 into files/books/locked/book-2.epub on Android ext4 so chmod 0555 induces a real partial cleanup failure,
  // and remove Book 5's file on disk ahead of its remap+delete test.
  const listedBookFiles = (await runAs('ls', 'files/books'))
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const book2DiskFile = listedBookFiles.find((name) => name.endsWith('-2-20.epub'));
  const book5DiskFile = listedBookFiles.find((name) => name.endsWith('-5-50.epub'));
  if (!book2DiskFile || !book5DiskFile) {
    throw new Error(
      `Expected downloaded files for series 2 and 5, found: ${listedBookFiles.join(', ')}`,
    );
  }
  await runAs('mkdir', '-p', 'files/books/locked');
  await runAs('mv', `files/books/${book2DiskFile}`, 'files/books/locked/book-2.epub');
  await runTurnleafSqlite(
    web,
    "UPDATE books SET download_path='books/locked/book-2.epub' WHERE series_id=2",
  );
  // Sync UI catalog with Book 2's relocated download_path before arming the remap + partial-cleanup batch.
  await waitFor('refresh library before remap batch', () =>
    web.evaluate(click('[aria-label="Refresh library"]')),
  );
  await waitFor('refresh button idle after pre-remap sync', () =>
    web.evaluate('!document.querySelector(\'[aria-label="Refresh library"]\')?.disabled'),
  );

  await runAs('rm', '-f', `files/books/${book5DiskFile}`);
  await runAs('chmod', '0555', 'files/books/locked');

  // Install a pass-through observer on CapacitorSQLite.query (preserving real native execution) and a 1-shot pause on Filesystem.readdir
  // right after reconcileBooks commits remapped IDs (:1:1 -> :1:101 and :5:50 -> :5:501) so Remove all downloaded books exercises
  // both remapped-to-live (:1:1) and remapped-then-deleted (:5:50) IDs alongside :3:30 and :4:40 in one real SQLiteDBConnection batch.
  await web.evaluate(`(() => {
    const sqlitePlugin = Capacitor.Plugins.CapacitorSQLite;
    if (!window.__origSqliteQuery) {
      window.__origSqliteQuery = sqlitePlugin.query.bind(sqlitePlugin);
      sqlitePlugin.query = function (...args) {
        window.__sqliteQueries = window.__sqliteQueries || [];
        window.__sqliteQueries.push({
          statement: args[0]?.statement,
          values: args[0]?.values,
        });
        return window.__origSqliteQuery(...args);
      };
    }
    window.__sqliteQueries = [];
    const fsPlugin = Capacitor.Plugins.Filesystem;
    const origReaddir = fsPlugin.readdir.bind(fsPlugin);
    window.__reconcilePaused = false;
    const gate = new Promise((resolve) => {
      window.__releasePausedReaddir = resolve;
    });
    let intercepted = false;
    fsPlugin.readdir = async function (...args) {
      if (!intercepted && args[0]?.path === 'books') {
        intercepted = true;
        fsPlugin.readdir = origReaddir;
        window.__reconcilePaused = true;
        await gate;
      }
      return origReaddir(...args);
    };
  })()`);

  fixture.setSeriesCatalog([
    { id: 1, libraryId: 1, volumeId: 1, chapterId: 101, title, pages: 2, isbn: '9780000000001' },
    {
      id: 2,
      libraryId: 1,
      volumeId: 2,
      chapterId: 20,
      title: book2Title,
      pages: 2,
      isbn: '9780000000002',
    },
    {
      id: 5,
      libraryId: 1,
      volumeId: 5,
      chapterId: 501,
      title: book5Title,
      pages: 2,
      isbn: '9780000000005',
    },
  ]);

  await waitFor('reconcileBooks committed before local file scan', async () => {
    if (await web.evaluate('Boolean(window.__reconcilePaused)')) return true;
    await web.evaluate(click('[aria-label="Refresh library"]'));
    return false;
  });

  // Delete the remapped :5:501 row in SQLite so :5:50 exercises a remapped ID whose file AND target row are already deleted.
  await runTurnleafSqlite(web, 'DELETE FROM books WHERE series_id=5');
  await web.evaluate('window.__origConfirm = window.confirm; window.confirm = () => true;');

  await waitFor('open settings for partial cleanup', () =>
    web.evaluate(click('[aria-label="Open settings"]')),
  );
  await waitFor('click Remove all downloaded books', () =>
    web.evaluate(clickByText('Remove all downloaded books')),
  );
  await web.evaluate('window.__releasePausedReaddir?.()');

  await waitFor('settings closed after partial cleanup', () =>
    web.evaluate('!document.querySelector(\'[aria-label="Close settings"]\')'),
  );
  await waitFor('refresh settled after partial cleanup', () =>
    web.evaluate('!document.querySelector(\'[aria-label="Refresh library"]\')?.disabled'),
  );

  const observedLookupQueries = await web.evaluate(
    `(window.__sqliteQueries || []).filter(q => q.statement === 'SELECT 1 FROM books WHERE id=?')`,
  );
  const queriedBookIds = observedLookupQueries.map((entry) => String(entry.values?.[0] ?? ''));
  if (
    !queriedBookIds.some((id) => id.endsWith(':1:1')) ||
    !queriedBookIds.some((id) => id.endsWith(':1:101')) ||
    !queriedBookIds.some((id) => id.endsWith(':5:50')) ||
    !queriedBookIds.some((id) => id.endsWith(':5:501'))
  ) {
    throw new Error(
      `Expected real SQLiteDBConnection remap lookups for :1:1/:1:101 and :5:50/:5:501, got: ${JSON.stringify(queriedBookIds)}`,
    );
  }

  const rowsAfterPartial = await queryTurnleafSqlite(
    web,
    'SELECT id, series_id, chapter_id, download_path, download_status, remote_available, pages_read FROM books ORDER BY series_id',
  );
  if (rowsAfterPartial.length !== 3) {
    throw new Error(
      `Expected 3 surviving SQLite rows after partial cleanup (:1:101, :2:20, :3:30), got ${JSON.stringify(rowsAfterPartial)}`,
    );
  }
  const [row1, row2, row3] = rowsAfterPartial;
  if (
    Number(row1.chapter_id) !== 101 ||
    row1.download_path !== null ||
    row1.download_status !== 'none'
  ) {
    throw new Error(
      `Expected remapped series 1 download_path cleared, got ${JSON.stringify(row1)}`,
    );
  }
  if (
    Number(row2.series_id) !== 2 ||
    row2.download_path !== 'books/locked/book-2.epub' ||
    row2.download_status !== 'available'
  ) {
    throw new Error(
      `Expected locked series 2 download_path preserved, got ${JSON.stringify(row2)}`,
    );
  }
  if (
    Number(row3.series_id) !== 3 ||
    row3.download_path !== null ||
    row3.download_status !== 'none' ||
    Number(row3.remote_available) !== 0 ||
    Number(row3.pages_read) < 1
  ) {
    throw new Error(
      `Expected offline-retained series 3 with progress and cleared download_path, got ${JSON.stringify(row3)}`,
    );
  }
  const savedNoteRows = await queryTurnleafSqlite(
    web,
    "SELECT key, value FROM preferences WHERE key LIKE 'readerAnnotations:%'",
  );
  if (!savedNoteRows.some((item) => String(item.value ?? '').includes('Offline emulator note'))) {
    throw new Error(
      `Expected retained readerAnnotations note in SQLite, got ${JSON.stringify(savedNoteRows)}`,
    );
  }

  const domSnapshotAfterPartial = await web.evaluate(`({
    cardIds: Array.from(document.querySelectorAll('article[data-book-id]')).map(el => el.getAttribute('data-book-id')),
    book1Downloaded: Boolean(document.querySelector('article[data-book-id$=":1:101"] [aria-label*="downloaded for offline reading"]')),
    book2Downloaded: Boolean(document.querySelector('article[data-book-id$=":2:20"] [aria-label*="downloaded for offline reading"]')),
    book3Downloaded: Boolean(document.querySelector('article[data-book-id$=":3:30"] [aria-label*="downloaded for offline reading"]')),
    book3Text: document.querySelector('article[data-book-id$=":3:30"]')?.textContent ?? '',
  })`);
  if (
    domSnapshotAfterPartial.book1Downloaded ||
    !domSnapshotAfterPartial.book2Downloaded ||
    domSnapshotAfterPartial.book3Downloaded ||
    !domSnapshotAfterPartial.book3Text.includes('Notes saved') ||
    domSnapshotAfterPartial.cardIds.some((id) => id?.endsWith(':4:40') || id?.endsWith(':5:50'))
  ) {
    throw new Error(
      `Unexpected Library DOM state after mixed partial cleanup: ${JSON.stringify(domSnapshotAfterPartial)}`,
    );
  }

  // Scenario B: Batch SQLite rollback & retry across force-stop cold restart.
  await runAs('chmod', '0755', 'files/books/locked');
  await downloadBookOfflineViaMenu(web, ':1:101', title);

  // Drop Series 2 from server catalog so :2:20 becomes remote_available=0 (retained only by its download_path).
  fixture.setSeriesCatalog([
    { id: 1, libraryId: 1, volumeId: 1, chapterId: 101, title, pages: 2, isbn: '9780000000001' },
  ]);
  await waitFor('series 2 marked remote_available=0 before rollback test', async () => {
    const rows = await queryTurnleafSqlite(
      web,
      'SELECT remote_available FROM books WHERE series_id=2',
    );
    const idle = await web.evaluate(
      '!document.querySelector(\'[aria-label="Refresh library"]\')?.disabled',
    );
    if (rows.length === 1 && Number(rows[0].remote_available) === 0 && idle) {
      return true;
    }
    if (idle) {
      await web.evaluate(click('[aria-label="Refresh library"]'));
    }
    return false;
  });

  await runAs('mkdir', '-p', 'files/books/hold');
  await runAs('cp', 'files/books/locked/book-2.epub', 'files/books/hold/keep.epub');
  await runAs('chmod', '0555', 'files/books/hold');

  await executeTurnleafSqliteDdl(
    web,
    "CREATE TRIGGER fail_batch_cleanup BEFORE DELETE ON books WHEN OLD.remote_available = 0 BEGIN SELECT RAISE(ABORT, 'injected_sqlite_batch_rollback'); END;",
  );

  await waitFor('open settings for rollback deleteServer test', () =>
    web.evaluate(click('[aria-label="Open settings"]')),
  );
  await waitFor('open Delete server confirmation', () =>
    web.evaluate(clickByText('Delete server')),
  );
  await waitFor('click Delete now with SQLite rollback trigger active', () =>
    web.evaluate(clickByText('Delete now')),
  );
  await waitFor('surfaced SQLite rollback error in Settings', () =>
    web.evaluate("document.body.textContent?.includes('injected_sqlite_batch_rollback')"),
  );

  // Force-stop and cold-restart app to prove real native SQLite rolled back Statement 0 (download_path=NULL) on disk.
  await web.close();
  setWeb(undefined);
  await adb('shell', 'am', 'force-stop', packageName);
  await adb('shell', 'am', 'start', '-W', '-n', `${packageName}/app.turnleaf.reader.MainActivity`);
  web = await connectWebView();
  setWeb(web);
  await waitFor('library restored after rollback cold restart', () =>
    web.evaluate("document.querySelectorAll('article[data-book-id]').length === 3"),
  );

  const rowsAfterRollbackRestart = await queryTurnleafSqlite(
    web,
    'SELECT series_id, download_path, download_status, remote_available FROM books ORDER BY series_id',
  );
  const restartedSeries1 = rowsAfterRollbackRestart.find((r) => Number(r.series_id) === 1);
  const restartedSeries2 = rowsAfterRollbackRestart.find((r) => Number(r.series_id) === 2);
  if (
    !restartedSeries1?.download_path ||
    restartedSeries1.download_status !== 'available' ||
    restartedSeries2?.download_path !== 'books/locked/book-2.epub' ||
    restartedSeries2?.download_status !== 'available'
  ) {
    throw new Error(
      `Expected rolled-back download_path rows preserved across cold restart, got ${JSON.stringify(rowsAfterRollbackRestart)}`,
    );
  }

  // Drop trigger, remove hold lock, and retry batch cleanup via Remove all downloaded books.
  await executeTurnleafSqliteDdl(web, 'DROP TRIGGER IF EXISTS fail_batch_cleanup;');
  await runAs('chmod', '0755', 'files/books/hold');
  await runAs('rm', '-rf', 'files/books/hold');
  await web.evaluate('window.confirm = () => true;');

  await waitFor('open settings for post-rollback retry', () =>
    web.evaluate(click('[aria-label="Open settings"]')),
  );
  await waitFor('click Remove all downloaded books on retry', () =>
    web.evaluate(clickByText('Remove all downloaded books')),
  );
  await waitFor('settings closed after post-rollback retry', () =>
    web.evaluate('!document.querySelector(\'[aria-label="Close settings"]\')'),
  );

  const rowsAfterRetry = await queryTurnleafSqlite(
    web,
    'SELECT series_id, download_path, download_status, remote_available FROM books ORDER BY series_id',
  );
  if (
    rowsAfterRetry.length !== 2 ||
    Number(rowsAfterRetry[0].series_id) !== 1 ||
    rowsAfterRetry[0].download_path !== null ||
    Number(rowsAfterRetry[1].series_id) !== 3 ||
    rowsAfterRetry[1].download_path !== null
  ) {
    throw new Error(
      `Expected series 2 pruned and series 1 & 3 retained without download_path after retry, got ${JSON.stringify(rowsAfterRetry)}`,
    );
  }

  // Scenario C: Residual nested/untracked files + final rmdir('books', false) failure block Delete server before credential/DB removal.
  await runAs('mkdir', '-p', 'files/books/residual/deep');
  await runAs('cp', 'databases/turnleafSQLite.db', 'files/books/residual/deep/untracked.epub');
  await runAs('cp', 'databases/turnleafSQLite.db', 'files/books/residual/untracked-note.txt');
  await runAs('chmod', '0555', 'files/books/residual/deep');

  await waitFor('open settings for residual directory failure check', () =>
    web.evaluate(click('[aria-label="Open settings"]')),
  );
  await waitFor('request Delete server with locked nested directory', () =>
    web.evaluate(clickByText('Delete server')),
  );
  await waitFor('confirm Delete now with locked nested directory', () =>
    web.evaluate(clickByText('Delete now')),
  );
  await waitFor('nested directory failure surfaced before server deletion', () =>
    web.evaluate(
      "document.body.textContent?.includes('Retry cleanup before deleting this server.')",
    ),
  );
  const residualFilesAfterNestedLock = (await runAs('ls', 'files/books/residual'))
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (residualFilesAfterNestedLock.includes('untracked-note.txt')) {
    throw new Error('Expected untracked-note.txt in unlocked parent subdir to be deleted.');
  }
  const serverRowsAfterNestedFailure = await queryTurnleafSqlite(
    web,
    'SELECT id FROM server_config',
  );
  if (serverRowsAfterNestedFailure.length !== 1) {
    throw new Error('Expected server_config preserved when nested residual file cleanup failed.');
  }

  // Unlock nested directory so all inner files/subdirs delete, but lock parent `files` (0555) so final rmdir('books', false) fails.
  await runAs('chmod', '0755', 'files/books/residual/deep');
  await runAs('chmod', '0555', 'files');

  await waitFor('request Delete server with final rmdir blocked', () =>
    web.evaluate(clickByText('Delete server')),
  );
  await waitFor('confirm Delete now with final rmdir blocked', () =>
    web.evaluate(clickByText('Delete now')),
  );
  await waitFor('final rmdir failure surfaced before server deletion', () =>
    web.evaluate(
      "document.body.textContent?.includes('Could not remove 1 local download. Retry cleanup before deleting this server.')",
    ),
  );
  const remainingInsideBooks = (await runAs('ls', 'files/books'))
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (remainingInsideBooks.length !== 0) {
    throw new Error(
      `Expected nested residual files/directories removed before final rmdir('books', false), found: ${remainingInsideBooks.join(', ')}`,
    );
  }
  const serverRowsAfterRmdirFailure = await queryTurnleafSqlite(
    web,
    'SELECT id FROM server_config',
  );
  if (serverRowsAfterRmdirFailure.length !== 1) {
    throw new Error("Expected server_config preserved when final rmdir('books', false) failed.");
  }

  // Restore `files` write permission and verify Delete server succeeds cleanly and removes `files/books`.
  await runAs('chmod', '0700', 'files');
  await waitFor('request Delete server after restoring directory permissions', () =>
    web.evaluate(clickByText('Delete server')),
  );
  await waitFor('confirm Delete now after restoring directory permissions', () =>
    web.evaluate(clickByText('Delete now')),
  );
  await waitFor('returned to onboarding after clean server deletion', () =>
    web.evaluate("Boolean(document.querySelector('input[type=url]'))"),
  );
  const filesEntriesAfterDelete = (await runAs('ls', 'files'))
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (filesEntriesAfterDelete.includes('books')) {
    throw new Error(
      `Expected files/books removed after Delete server, found: ${filesEntriesAfterDelete.join(', ')}`,
    );
  }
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
    let previousRequestCount = -1;
    await waitFor('disconnected state', async () => {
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
    await waitFor('offline catalog book', () => web.evaluate(click('[data-book-open]')));
    await waitFor('offline passage restored after restart', () => web.evaluate(chapter(2)));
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
    for (const [settingKey, previousValue] of previousCaptivePortalSettings) {
      if (!previousValue || previousValue === 'null') {
        await adb('shell', 'settings', 'delete', 'global', settingKey);
      } else {
        await adb('shell', 'settings', 'put', 'global', settingKey, previousValue);
      }
    }
    previousCaptivePortalSettings = undefined;
    await adb('shell', 'svc', 'data', 'enable');
    disabledNetwork = false;
    await verifyPopulatedNativeStorageJourney(
      fixture,
      () => web,
      (nextWeb) => {
        web = nextWeb;
      },
    );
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
    if (deviceSerial) {
      cleanup.push([
        'restore app files permissions',
        () => runAs('chmod', '-R', 'u+rwx', 'files').catch(() => undefined),
      ]);
    }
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
    'Android reading journey passed: connect, download, read, restart offline, sync, and native SQLite/Filesystem cleanup.',
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    console.error(error);
    process.exitCode ??= 1;
  });
}
