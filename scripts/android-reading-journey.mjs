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
  const journeyProse = [
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.',
    'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt.',
    'Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet, consectetur, adipisci velit, sed quia non numquam eius modi tempora incidunt ut labore et dolore magnam aliquam quaerat voluptatem. Ut enim ad minima veniam, quis nostrum exercitationem ullam corporis suscipit laboriosam, nisi ut aliquid ex ea commodi consequatur.',
    'Quis autem vel eum iure reprehenderit qui in ea voluptate velit esse quam nihil molestiae consequatur, vel illum qui dolorem eum fugiat quo voluptas nulla pariatur. At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident.',
  ];
  const makeExtraParagraphs = (chapterNum, startIdx, endIdx) =>
    Array.from({ length: endIdx - startIdx + 1 }, (_, offset) => {
      const idx = startIdx + offset;
      const body = journeyProse[(idx - 1) % journeyProse.length];
      return `    <p id="ch${chapterNum}-p${idx}">Section ${chapterNum}.${idx}: ${body}</p>`;
    }).join('\n');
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
    <p id="ch1-p1" class="lead inline-hostile-bg packaged-hostile-bg escaped-hostile-bg packaged-local" style="font-style: italic">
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
${makeExtraParagraphs(1, 2, 10)}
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
    <p id="ch2-p1" class="lead">Section 2.1: At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident. Similique sunt in culpa qui officia deserunt mollitia animi, id est laborum et dolorum fuga.</p>
${makeExtraParagraphs(2, 2, 28)}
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
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  const titleName = title;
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
    await web.evaluate(installCspMonitor);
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
    await waitFor('isolated first chapter markup', () => web.evaluate(chapterIsolated(1)));
    await waitFor('manifest stylesheet and embedded font', () => web.evaluate(styledChapter(1)));
    if (fixture.downloads !== 1) throw new Error('Expected one EPUB transfer.');
    assertNoHostileRequests(fixture, 'opening Chapter 1');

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
    await turnUntilChapter(web, 2);
    await waitFor('isolated second chapter markup', () => web.evaluate(chapterIsolated(2)));
    await waitFor('styled second chapter offline', () => web.evaluate(styledChapter(2)));
    assertNoHostileRequests(fixture, 'turning to Chapter 2');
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
    await web.evaluate(installCspMonitor);
    await waitFor('rendered offline cover after restart', () => web.evaluate(renderedCover));
    web.assertNoOfflineRequests('offline restart');
    web.clearOutboundRequests();
    await web.evaluate(
      'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('offline reload navigation', () =>
      web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
    );
    await web.evaluate(installCspMonitor);
    await waitFor('rendered offline cover after reload', () => web.evaluate(renderedCover));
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
    await waitFor('isolated offline chapter after restart', () => web.evaluate(chapterIsolated(2)));
    await waitFor('offline styles restored after restart', () => web.evaluate(styledChapter(2)));
    web.assertNoOfflineRequests('offline reload');
    assertNoHostileRequests(fixture, 'reopening offline after restart');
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
    assertNoHostileRequests(fixture, 'completing reconnect sync');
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
