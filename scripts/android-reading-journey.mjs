import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import { resolveDeviceSerial } from './android-device.mjs';
import { main as smoke } from './android-smoke.mjs';

const packageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';
const title = 'Turnleaf CI EPUB';
const secondTitle = 'Turnleaf CI Second EPUB';
const key = 'turnleaf-ci-only';
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const coverPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

let cachedSampleFont;
function readSampleWoff2Font() {
  if (cachedSampleFont) return cachedSampleFont;
  const archive = readFileSync(
    new URL('../dev/kavita/data/Books/lorem-ipsum.epub', import.meta.url),
  );
  const targetName = 'OEBPS/fonts/turnleaf-sample.woff2';
  let offset = 0;
  while (offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
    const method = archive.readUInt16LE(offset + 8);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLen = archive.readUInt16LE(offset + 26);
    const extraLen = archive.readUInt16LE(offset + 28);
    const name = archive.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === targetName && method === 0) {
      cachedSampleFont = Buffer.from(archive.subarray(dataStart, dataStart + compressedSize));
      return cachedSampleFont;
    }
    offset = dataStart + compressedSize;
  }
  throw new Error(`Could not locate stored ${targetName} in sample EPUB.`);
}

let deviceSerial;
const adb = async (...args) =>
  (
    await promisify(execFile)('adb', [...(deviceSerial ? ['-s', deviceSerial] : []), ...args], {
      timeout: 20_000,
    })
  ).stdout.trim();

function makeStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const checksum = crc32(dataBytes);
    const flags = name === 'mimetype' ? 0 : 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, dataBytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += 30 + nameBytes.length + dataBytes.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

export function createJourneyEpub(hostileBaseUrl) {
  const sampleFont = readSampleWoff2Font();
  const sampleWav = Buffer.alloc(44 + 800, 0x80);
  sampleWav.write('RIFF', 0, 'ascii');
  sampleWav.writeUInt32LE(36 + 800, 4);
  sampleWav.write('WAVE', 8, 'ascii');
  sampleWav.write('fmt ', 12, 'ascii');
  sampleWav.writeUInt32LE(16, 16);
  sampleWav.writeUInt16LE(1, 20);
  sampleWav.writeUInt16LE(1, 22);
  sampleWav.writeUInt32LE(8000, 24);
  sampleWav.writeUInt32LE(8000, 28);
  sampleWav.writeUInt16LE(1, 32);
  sampleWav.writeUInt16LE(8, 34);
  sampleWav.write('data', 36, 'ascii');
  sampleWav.writeUInt32LE(800, 40);
  const sampleWavDataUrl = `data:audio/wav;base64,${sampleWav.toString('base64')}`;
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;
  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:uuid:8f14e45f-ceea-4c9a-b1a5-turnleaf-sample</dc:identifier>
    <dc:title>Sample Lorem Ipsum</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Turnleaf</dc:creator>
    <meta property="dcterms:modified">2026-09-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="book-css" href="styles/book.css" media-type="text/css"/>
    <item id="sample-font" href="fonts/turnleaf-sample.woff2" media-type="font/woff2"/>
    <item id="local-png" href="images/local.png" media-type="image/png"/>
    <item id="local-wav" href="audio/chime.wav" media-type="audio/wav"/>
    <item id="chapter1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter2" href="text/chapter2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="chapter1"/>
    <itemref idref="chapter2"/>
  </spine>
</package>
`;
  const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head>
    <title>Table of Contents</title>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>Table of Contents</h1>
      <ol>
        <li><a href="text/chapter1.xhtml">Chapter 1</a></li>
        <li><a href="text/chapter2.xhtml">Chapter 2</a></li>
      </ol>
    </nav>
  </body>
</html>
`;
  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:8f14e45f-ceea-4c9a-b1a5-turnleaf-sample"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle>
    <text>Sample Lorem Ipsum</text>
  </docTitle>
  <navMap>
    <navPoint id="navpoint-1" playOrder="1">
      <navLabel><text>Chapter 1</text></navLabel>
      <content src="text/chapter1.xhtml"/>
    </navPoint>
    <navPoint id="navpoint-2" playOrder="2">
      <navLabel><text>Chapter 2</text></navLabel>
      <content src="text/chapter2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>
`;
  const bookCss = `@import url('${hostileBaseUrl}/packaged-import.css');
@\\69 mport '${hostileBaseUrl}/escaped-packaged-import.css';
@font-face {
  font-family: 'TurnleafSample';
  src: url('../fonts/turnleaf-sample.woff2') format('woff2'), url('${hostileBaseUrl}/hostile-font.woff2') format('woff2');
  font-weight: 400 700;
  font-style: normal;
}
h1 {
  font-family: 'TurnleafSample', Georgia, serif;
  letter-spacing: 0.04em;
  border-bottom: 2px solid rgb(180, 83, 9);
}
p.lead {
  border-left: 3px solid rgb(180, 83, 9);
  padding-left: 0.75em;
}
.packaged-local {
  background-image: url('../images/local.png');
}
.packaged-hostile-bg {
  background-image: url('${hostileBaseUrl}/packaged-bg.png');
}
.escaped-hostile-bg {
  background-image: \\75 rl('${hostileBaseUrl}/escaped-bg.png');
}
`;
  const chapter1Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter 1</title>
    <base href="${hostileBaseUrl}/base/" />
    <link rel="stylesheet" href="${hostileBaseUrl}/remote.css" />
    <link rel="stylesheet" href="../styles/book.css" />
    <meta http-equiv="refresh" content="0;url=${hostileBaseUrl}/redirect" />
    <style>
      @import url('${hostileBaseUrl}/inline-import.css');
      .inline-hostile-bg {
        background-image: url('${hostileBaseUrl}/inline-bg.png');
      }
    </style>
  </head>
  <body onload="fetch('${hostileBaseUrl}/onload')">
    <script>fetch('${hostileBaseUrl}/script');</script>
    <iframe src="${hostileBaseUrl}/frame"></iframe>
    <form action="${hostileBaseUrl}/form"></form>
    <h1>Chapter 1</h1>
    <p class="lead inline-hostile-bg packaged-hostile-bg escaped-hostile-bg packaged-local" style="font-style: italic">
      Lorem ipsum dolor sit amet, consectetur adipiscing elit.
      <a id="internal-link" href="chapter2.xhtml">Next chapter</a>
      <a id="remote-link" href="${hostileBaseUrl}/leave">Leave</a>
      <img id="local-img" src="../images/local.png" alt="" width="1" height="1" />
      <img id="embedded-img" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" alt="" width="1" height="1" />
      <img id="hostile-img" src="${hostileBaseUrl}/img-src.png" alt="" width="1" height="1" />
      <img id="hostile-srcset" srcset="${hostileBaseUrl}/img-srcset.png 1x, ../images/local.png 2x" alt="" width="1" height="1" />
      <svg width="1" height="1"><image id="hostile-svg" href="${hostileBaseUrl}/svg-image.png" width="1" height="1" /></svg>
      <audio id="local-audio" preload="auto" src="../audio/chime.wav"></audio>
      <audio id="embedded-audio" preload="auto" src="${sampleWavDataUrl}"></audio>
      <audio id="hostile-audio" src="${hostileBaseUrl}/audio-src.mp3"></audio>
      <video id="hostile-video" src="${hostileBaseUrl}/video-src.mp4" poster="${hostileBaseUrl}/video-poster.png" width="1" height="1"></video>
    </p>
    <p>Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.</p>
  </body>
</html>
`;
  const chapter2Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter 2</title>
    <link rel="stylesheet" href="../styles/book.css" />
  </head>
  <body>
    <h1>Chapter 2</h1>
    <p class="lead">At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident.</p>
    <p>Ut aut reiciendis voluptatibus maiores alias consequatur aut perferendis doloribus asperiores repellat. The end.</p>
  </body>
</html>
`;

  return makeStoredZip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', containerXml],
    ['OEBPS/content.opf', contentOpf],
    ['OEBPS/nav.xhtml', navXhtml],
    ['OEBPS/toc.ncx', tocNcx],
    ['OEBPS/styles/book.css', bookCss],
    ['OEBPS/fonts/turnleaf-sample.woff2', sampleFont],
    ['OEBPS/images/local.png', ONE_PIXEL_PNG],
    ['OEBPS/audio/chime.wav', sampleWav],
    ['OEBPS/text/chapter1.xhtml', chapter1Xhtml],
    ['OEBPS/text/chapter2.xhtml', chapter2Xhtml],
  ]);
}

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
  let epub = Buffer.alloc(0);
  const offlineRequests = [];
  const hostileRequests = [];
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
    if (path.startsWith('/hostile/')) {
      hostileRequests.push(path);
      response.writeHead(204).end();
      return;
    }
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
      case '/api/Account/refresh-account':
        body = { id: 1, username: 'reader' };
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
      case '/api/Image/chapter-cover':
      case '/api/Image/volume-cover':
      case '/api/Image/series-cover':
        if (redirectCrossOrigin) {
          coverRedirects += 1;
          response
            .writeHead(302, {
              Location: `${foreignOrigin}${path}${requestUrl.search}`,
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
  const port = server.address().port;
  epub = createJourneyEpub(`http://127.0.0.1:${port}/hostile`);
  return {
    port,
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
    hostileRequests,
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

export const chapterPosition = (number) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  const doc = frame?.contentDocument;
  const win = frame?.contentWindow;
  if (!doc || !win) return null;
  const container = frame.closest('.epub-container');
  const containerRect = container?.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  const width = Math.max(
    1,
    doc.body.clientWidth || doc.documentElement.clientWidth || frame.clientWidth || win.innerWidth,
  );
  const height = Math.max(
    1,
    container?.clientHeight || doc.documentElement.clientHeight || frame.clientHeight || win.innerHeight,
  );
  const viewportLeft = containerRect?.left ?? 0;
  const viewportTop = containerRect?.top ?? 0;
  const viewportRight = containerRect?.right ?? width;
  const viewportBottom = containerRect?.bottom ?? height;
  const contentOffset = Math.max(
    container?.scrollLeft ?? 0,
    containerRect ? containerRect.left - frameRect.left : 0,
    win.scrollX,
    doc.scrollingElement?.scrollLeft ?? 0,
    doc.body.scrollLeft,
  );
  const paragraphs = Array.from(doc.body.children).filter(element => element.localName === 'p');
  const visibleParagraphIndex = paragraphs.findIndex(paragraph =>
    Array.from(paragraph.getClientRects()).some(rect =>
      frameRect.left + rect.right > viewportLeft &&
      frameRect.left + rect.left < viewportRight &&
      frameRect.top + rect.bottom > viewportTop &&
      frameRect.top + rect.top < viewportBottom
    )
  ) + 1;
  const progress = Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'));
  return {
    chapter: ${number},
    pageIndex: Math.max(0, Math.round(contentOffset / width)),
    paragraphIndex: visibleParagraphIndex,
    passage: paragraphs[visibleParagraphIndex - 1]?.textContent?.trim().replace(/\\s+/g, ' ').slice(0, 80) ?? '',
    progress: Number.isFinite(progress) ? progress : null,
  };
})()`;

export function isLaterChapterPosition(start, position) {
  return Boolean(
    start &&
    position &&
    position.chapter === start.chapter &&
    position.paragraphIndex > 0 &&
    (position.pageIndex > start.pageIndex ||
      position.paragraphIndex > start.paragraphIndex ||
      position.passage !== start.passage),
  );
}

export function isSameChapterPosition(expected, actual) {
  return Boolean(
    expected &&
    actual &&
    expected.chapter === actual.chapter &&
    expected.pageIndex === actual.pageIndex &&
    expected.paragraphIndex === actual.paragraphIndex &&
    expected.passage === actual.passage &&
    expected.progress === actual.progress,
  );
}

export async function waitForStableMidChapterPosition(web, number, start) {
  let candidate = null;
  let consecutiveSamples = 0;
  return waitFor(`stable mid-chapter position in chapter ${number}`, async () => {
    const position = await web.evaluate(chapterPosition(number));
    if (!isLaterChapterPosition(start, position) || position.progress < start.progress) {
      candidate = null;
      consecutiveSamples = 0;
      return false;
    }
    if (isSameChapterPosition(candidate, position)) {
      consecutiveSamples += 1;
    } else {
      candidate = position;
      consecutiveSamples = 1;
    }
    return consecutiveSamples >= 4 ? position : false;
  });
}

export async function waitForStableChapterPosition(web, number, expected) {
  let consecutiveSamples = 0;
  return waitFor(`stable restored position in chapter ${number}`, async () => {
    const position = await web.evaluate(chapterPosition(number));
    consecutiveSamples = isSameChapterPosition(expected, position) ? consecutiveSamples + 1 : 0;
    return consecutiveSamples >= 4 ? position : false;
  });
}

export async function waitForStablePassageUpload(uploads, startIndex, expectedPath) {
  let previousPayload = null;
  let consecutiveSamples = 0;
  return waitFor('stable upload of the restored passage', () => {
    const recent = uploads.slice(startIndex);
    const progress = [...recent].reverse().find((entry) => entry?.chapterId === 1);
    if (
      !progress ||
      progress.chapterId !== 1 ||
      typeof progress.bookScrollId !== 'string' ||
      !progress.bookScrollId.includes(expectedPath)
    ) {
      previousPayload = null;
      consecutiveSamples = 0;
      return false;
    }
    const payload = JSON.stringify(progress);
    consecutiveSamples = payload === previousPayload ? consecutiveSamples + 1 : 1;
    previousPayload = payload;
    return consecutiveSamples >= 4 ? progress : false;
  });
}

export const chapterIsolated = (number) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  if (!frame || frame.getAttribute('sandbox') !== 'allow-same-origin') return false;
  const doc = frame.contentDocument;
  const csp = doc?.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
  if (
    !csp.includes("connect-src 'none'") ||
    !csp.includes("script-src 'none'") ||
    !csp.includes("form-action 'none'") ||
    !csp.includes("img-src 'self' data: blob:") ||
    !csp.includes("media-src 'self' data: blob:")
  ) {
    return false;
  }
  return !doc.documentElement.outerHTML.includes('/hostile/');
})()`;

function assertNoHostileRequests(fixture, stage) {
  if (fixture.hostileRequests.length > 0) {
    throw new Error(
      `Turnleaf leaked hostile EPUB subresource requests while ${stage}: ${fixture.hostileRequests.join(', ')}.`,
    );
  }
}

export const installCspMonitor = `(() => {
  if (!window.__turnleafCspViolations) {
    window.__turnleafCspViolations = [];
    window.__turnleafBlockedHostileCsp = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      const directive = String(event.effectiveDirective ?? '');
      const blocked = String(event.blockedURI ?? '');
      const entry = \`\${directive}:\${blocked}\`;
      if (blocked.includes('/hostile/') || entry === 'script-src-attr:inline') {
        window.__turnleafBlockedHostileCsp.push(entry);
        return;
      }
      window.__turnleafCspViolations.push(entry);
    });
  }
  return true;
})()`;

export const styledChapter = (number) => `(async () => {
  if ((window.__turnleafCspViolations?.length ?? 0) > 0) {
    throw new Error('CSP violations: ' + window.__turnleafCspViolations.join(', '));
  }
  const matchesBorderPx = (value, expected, dpr) => {
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return false;
    const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const candidates = [
      expected,
      Math.floor(expected * scale) / scale,
      Math.round(expected * scale) / scale,
    ];
    return candidates.some((candidate) => Math.abs(parsed - candidate) <= 0.02);
  };
  for (const frame of document.querySelectorAll('iframe')) {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    const heading = doc?.querySelector('h1');
    const lead = doc?.querySelector('p.lead');
    if (!doc || !win || heading?.textContent !== 'Chapter ${number}' || !lead) continue;
    const headingStyle = win.getComputedStyle(heading);
    const leadStyle = win.getComputedStyle(lead);
    if (
      !matchesBorderPx(headingStyle.borderBottomWidth, 2, win.devicePixelRatio) ||
      !matchesBorderPx(leadStyle.borderLeftWidth, 3, win.devicePixelRatio) ||
      headingStyle.borderBottomColor !== 'rgb(180, 83, 9)' ||
      leadStyle.borderLeftColor !== 'rgb(180, 83, 9)' ||
      !headingStyle.fontFamily.includes('TurnleafSample')
    ) {
      return false;
    }
    await doc.fonts.ready;
    await doc.fonts.load('16px TurnleafSample');
    const fontLoaded = Array.from(doc.fonts).some(
      (face) =>
        face.family.replace(/['"]/g, '') === 'TurnleafSample' && face.status === 'loaded',
    );
    if (!fontLoaded) return false;
    const localAudio = doc.querySelector('#local-audio');
    const embeddedAudio = doc.querySelector('#embedded-audio');
    if (localAudio || embeddedAudio) {
      if (
        !localAudio ||
        !embeddedAudio ||
        !localAudio.getAttribute('src')?.startsWith('blob:') ||
        !embeddedAudio.getAttribute('src')?.startsWith('data:audio/wav;base64,') ||
        localAudio.error !== null ||
        embeddedAudio.error !== null ||
        localAudio.readyState < 1 ||
        embeddedAudio.readyState < 1
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
})()`;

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

export async function turnUntilMidChapter(web, number, initialPosition = null) {
  const positionExpression = chapterPosition(number);
  let previous = initialPosition;
  for (let turn = 0; turn < 20; turn += 1) {
    previous ??= await web.evaluate(positionExpression);
    if (!previous || previous.paragraphIndex < 1) {
      throw new Error(`Could not inspect the visible passage in chapter ${number}.`);
    }
    if (!(await web.evaluate(click('[aria-label="Next page"]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    const next = await waitFor(`a later page in chapter ${number}`, async () => {
      const position = await web.evaluate(positionExpression);
      return isLaterChapterPosition(previous, position) ? position : false;
    });
    if (isLaterChapterPosition(previous, next)) return next;
    previous = next;
  }
  throw new Error(`Could not reach a later page in chapter ${number} after 20 page turns.`);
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
    await web.evaluate(installCspMonitor);
    await waitFor('onboarding', () => web.evaluate("!!document.querySelector('input[type=url]')"));
    const launchMode = await web.evaluate('document.documentElement.dataset.mode');
    if (launchMode !== 'dark') {
      throw new Error(`Expected dark launch mode, received ${String(launchMode)}.`);
    }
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
    await waitFor('isolated first chapter markup', () => web.evaluate(chapterIsolated(1)));
    await waitFor('manifest stylesheet and embedded font', () => web.evaluate(styledChapter(1)));
    if (fixture.downloads !== 2) {
      throw new Error(`Expected 2 EPUB transfers, got ${fixture.downloads}.`);
    }
    assertNoHostileRequests(fixture, 'opening Chapter 1');

    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    await waitForDisconnectedSettled(web, fixture, 0);
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;

    // Read book 1 to chapter 2 (50%) offline, then unmount Reader back to Library.
    await turnUntilChapter(web, 2);
    await waitFor('isolated second chapter markup', () => web.evaluate(chapterIsolated(2)));
    await waitFor('styled second chapter offline', () => web.evaluate(styledChapter(2)));
    assertNoHostileRequests(fixture, 'turning to Chapter 2');
    const appearanceButton = '[aria-label="Text, reading appearance"]';
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    await waitFor('reading appearance control', () => web.evaluate(click(appearanceButton)));
    await waitFor('text size slider', () =>
      web.evaluate(
        `Boolean(document.querySelector('#reader-appearance [aria-label="Text size"]'))`,
      ),
    );
    await web.evaluate(`(() => {
      const slider = document.querySelector('#reader-appearance [aria-label="Text size"]');
      if (!slider) return false;
      slider.value = '34';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      return slider.value === '34';
    })()`);
    await waitFor('34px appearance applied before the mid-chapter turn', () =>
      web.evaluate(`Array.from(document.querySelectorAll('iframe')).some(frame => {
        if (frame.contentDocument?.querySelector('h1')?.textContent !== 'Chapter 2') return false;
        const paragraph = frame.contentDocument.querySelector('p');
        return paragraph && frame.contentWindow.getComputedStyle(paragraph).fontSize === '34px';
      })`),
    );
    await waitFor('close reading appearance panel', () =>
      web.evaluate(click('[aria-label="Close reading appearance"]')),
    );
    const firstChapterPosition = await waitFor('visible first position in Chapter 2', async () => {
      const position = await web.evaluate(chapterPosition(2));
      return position?.paragraphIndex > 0 ? position : false;
    });
    await turnUntilMidChapter(web, 2, firstChapterPosition);
    const savedPosition = await waitForStableMidChapterPosition(web, 2, firstChapterPosition);
    await returnToLibrary(web, 'return to library after offline book 1 read');
    await waitFor('saved offline progress for book 1', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label^="Open ${title}, downloaded for offline reading, "]'))`,
      ),
    );

    // Read book 2 to chapter 2 offline so sync_queue holds [chapterId 1, chapterId 2] in order.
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
        `Boolean(document.querySelector('[aria-label^="Open ${secondTitle}, downloaded for offline reading, "]'))`,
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
    await web.evaluate(installCspMonitor);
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
    await waitFor('isolated offline chapter after restart', () => web.evaluate(chapterIsolated(2)));
    await waitFor('offline styles restored after restart', () => web.evaluate(styledChapter(2)));
    const restoredPosition = await waitForStableChapterPosition(web, 2, savedPosition);
    web.assertNoOfflineRequests('offline reload');
    assertNoHostileRequests(fixture, 'reopening offline after restart');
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
    const expectedPassagePath = `/DocFragment[${restoredPosition.chapter}]/body/p[${restoredPosition.paragraphIndex}]`;
    await waitFor('both queued passages drained in order on unvalidated Wi-Fi', () => {
      const drained = fixture.uploads.slice(uploadCount);
      return (
        drained.length >= 2 &&
        drained[0]?.chapterId === 1 &&
        typeof drained[0]?.bookScrollId === 'string' &&
        drained[0].bookScrollId.includes(expectedPassagePath) &&
        drained[1]?.chapterId === 2 &&
        typeof drained[1]?.bookScrollId === 'string' &&
        drained[1].bookScrollId.includes('DocFragment[2]')
      );
    });
    await waitForStablePassageUpload(fixture.uploads, uploadCount, expectedPassagePath);
    const syncNetworkStatus = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (syncNetworkStatus?.connectionType !== 'wifi' || syncNetworkStatus?.connected !== false) {
      throw new Error(
        `Expected unvalidated Wi-Fi during reconnect sync, got ${JSON.stringify(syncNetworkStatus)}.`,
      );
    }
    await waitFor('saved passage after reconnect for both books', () =>
      web.evaluate(
        `Boolean(document.querySelector('[aria-label^="Open ${title}, downloaded for offline reading, "]')) &&
         Boolean(document.querySelector('[aria-label^="Open ${secondTitle}, downloaded for offline reading, "]'))`,
      ),
    );
    await waitFor('rendered covers after reconnect', () => web.evaluate(renderedCovers(2)));
    assertNoHostileRequests(fixture, 'completing reconnect sync');

    // Reopen book 1 on unvalidated LAN Wi-Fi and verify restored mid-chapter position is preserved.
    await waitFor('reopen book 1 after reconnect sync', () => web.evaluate(clickOpenBook(title)));
    await waitFor('latest passage preserved on reopen', () => web.evaluate(chapter(2)));
    await waitFor('isolated chapter preserved on reopen', () => web.evaluate(chapterIsolated(2)));
    await waitFor('styled chapter preserved on reopen', () => web.evaluate(styledChapter(2)));
    await waitForStableChapterPosition(web, 2, restoredPosition);
    assertNoHostileRequests(fixture, 'reopening after reconnect sync');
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
