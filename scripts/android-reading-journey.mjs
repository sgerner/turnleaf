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
    <h1>${JOURNEY_CHAPTER_HEADINGS[1]}</h1>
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
    <p>अध्याय १ · ぎんこう · Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.</p>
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
    <h1>${JOURNEY_CHAPTER_HEADINGS[2]}</h1>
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

export async function startFixture({ crossOriginRedirects = false } = {}) {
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
  let epub = Buffer.alloc(0);
  const offlineRequests = [];
  const hostileRequests = [];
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
    const pagesRead = uploads.at(-1)?.pageNum ?? 0;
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
    setCrossOriginRedirects(value) {
      redirectCrossOrigin = value;
    },
    resetForLocalePass({ crossOriginRedirects: nextRedirects = false } = {}) {
      uploads.length = 0;
      downloads = 0;
      covers = 0;
      coverRedirects = 0;
      downloadRedirects = 0;
      foreignAuthHeaders = 0;
      requestCount = 0;
      offline = false;
      offlineRequests.length = 0;
      hostileRequests.length = 0;
      notFoundPaths.length = 0;
      foreignRequests.length = 0;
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

export const chapterPosition = (number) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(candidate => {
    const headingText = candidate.contentDocument?.querySelector('h1')?.textContent?.trim();
    return (
      headingText === ${JSON.stringify(JOURNEY_CHAPTER_HEADINGS[number])} ||
      headingText === 'Chapter ${number}'
    );
  });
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
  const progress = Number(
    document.querySelector('[data-reader-progress], .reader-progress')?.getAttribute('aria-valuenow'),
  );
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
    const progress = uploads.slice(startIndex).at(-1);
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
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent?.trim() === ${JSON.stringify(
      JOURNEY_CHAPTER_HEADINGS[number],
    )}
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
    if (
      !doc ||
      !win ||
      heading?.textContent?.trim() !== ${JSON.stringify(JOURNEY_CHAPTER_HEADINGS[number])} ||
      !lead
    ) {
      continue;
    }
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

export async function turnUntilMidChapter(web, number, initialPosition = null) {
  const positionExpression = chapterPosition(number);
  let previous = initialPosition;
  for (let turn = 0; turn < 20; turn += 1) {
    previous ??= await web.evaluate(positionExpression);
    if (!previous || previous.paragraphIndex < 1) {
      throw new Error(`Could not inspect the visible passage in chapter ${number}.`);
    }
    if (!(await web.evaluate(click('[data-reader-next]')))) {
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
      await web.evaluate(installCspMonitor);
      await waitFor(`onboarding (${pass.appLocales})`, () =>
        web.evaluate("!!document.querySelector('input[type=url]')"),
      );
      await waitFor(`document lang ${pass.lang} (${pass.appLocales})`, async () => {
        const lang = await web.evaluate('document.documentElement.lang');
        return lang === pass.lang;
      });
      const launchMode = await web.evaluate('document.documentElement.dataset.mode');
      if (launchMode !== 'dark') {
        throw new Error(
          `Expected dark launch mode (${pass.appLocales}), received ${String(launchMode)}.`,
        );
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
      await waitFor(`isolated first chapter markup (${pass.appLocales})`, () =>
        web.evaluate(chapterIsolated(1)),
      );
      await waitFor(`manifest stylesheet and embedded font (${pass.appLocales})`, () =>
        web.evaluate(styledChapter(1)),
      );
      if (fixture.downloads !== 1) {
        throw new Error(`Expected one EPUB transfer in ${pass.appLocales}.`);
      }
      assertNoHostileRequests(fixture, `opening Chapter 1 (${pass.appLocales})`);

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
      await waitFor(`isolated second chapter markup (${pass.appLocales})`, () =>
        web.evaluate(chapterIsolated(2)),
      );
      await waitFor(`styled second chapter offline (${pass.appLocales})`, () =>
        web.evaluate(styledChapter(2)),
      );
      assertNoHostileRequests(fixture, `turning to Chapter 2 (${pass.appLocales})`);
      await waitFor(`reader position in the second chapter (${pass.appLocales})`, () =>
        web.evaluate(
          'Number(document.querySelector("[data-reader-progress]")?.getAttribute("aria-valuenow")) >= 50',
        ),
      );
      await web.evaluate(
        `${click('[data-reader-top-reveal]')} || ${click('[data-reader-toggle-controls]')}`,
      );
      await waitFor(`reading appearance control (${pass.appLocales})`, () =>
        web.evaluate(click('[data-reader-appearance]')),
      );
      await waitFor(`text size slider (${pass.appLocales})`, () =>
        web.evaluate(
          `Boolean(document.querySelector('#reader-appearance input[type="range"][min="14"][max="34"]'))`,
        ),
      );
      await web.evaluate(`(() => {
        const slider = document.querySelector('#reader-appearance input[type="range"][min="14"][max="34"]');
        if (!slider) return false;
        slider.value = '34';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return slider.value === '34';
      })()`);
      await waitFor(
        `34px appearance applied before the mid-chapter turn (${pass.appLocales})`,
        () =>
          web.evaluate(`Array.from(document.querySelectorAll('iframe')).some(frame => {
            if (frame.contentDocument?.querySelector('h1')?.textContent?.trim() !== ${JSON.stringify(
              JOURNEY_CHAPTER_HEADINGS[2],
            )}) return false;
            const paragraph = frame.contentDocument.querySelector('p');
            return paragraph && frame.contentWindow.getComputedStyle(paragraph).fontSize === '34px';
          })`),
      );
      await waitFor(`close reading appearance panel (${pass.appLocales})`, () =>
        web.evaluate(click('#reader-appearance > button')),
      );
      const firstChapterPosition = await waitFor(
        `visible first position in Chapter 2 (${pass.appLocales})`,
        async () => {
          const position = await web.evaluate(chapterPosition(2));
          return position?.paragraphIndex > 0 ? position : false;
        },
      );
      await turnUntilMidChapter(web, 2, firstChapterPosition);
      const savedPosition = await waitForStableMidChapterPosition(web, 2, firstChapterPosition);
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
      await web.evaluate(installCspMonitor);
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
      await web.evaluate(installCspMonitor);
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
      await waitFor(`isolated offline chapter after restart (${pass.appLocales})`, () =>
        web.evaluate(chapterIsolated(2)),
      );
      await waitFor(`offline styles restored after restart (${pass.appLocales})`, () =>
        web.evaluate(styledChapter(2)),
      );
      const restoredPosition = await waitForStableChapterPosition(web, 2, savedPosition);
      web.assertNoOfflineRequests(`offline reload (${pass.appLocales})`);
      assertNoHostileRequests(fixture, `reopening offline after restart (${pass.appLocales})`);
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
      const expectedPassagePath = `/DocFragment[${restoredPosition.chapter}]/body/p[${restoredPosition.paragraphIndex}]`;
      await waitForStablePassageUpload(fixture.uploads, uploadCount, expectedPassagePath);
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
      assertNoHostileRequests(fixture, `completing reconnect sync (${pass.appLocales})`);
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
