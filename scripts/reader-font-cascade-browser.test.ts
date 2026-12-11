import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { createServer, type ViteDevServer } from 'vite';
import { describe, expect, it, vi } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

interface CdpEvaluator {
  evaluate(expression: string): Promise<unknown>;
  closeBrowser(closeTimeoutMs?: number): Promise<void>;
  close(): void;
}

function createCdpEvaluator(socket: WebSocket, timeoutMs = 25_000): CdpEvaluator {
  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAll = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const onMessage = (event: MessageEvent) => {
    const raw = typeof event.data === 'string' ? event.data : String(event.data ?? '');
    if (!raw) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof payload.id === 'number') {
      const entry = pending.get(payload.id);
      if (!entry) return;
      pending.delete(payload.id);
      clearTimeout(entry.timer);
      entry.resolve(payload);
    }
  };

  const onClose = () => rejectAll(new Error('CDP WebSocket closed before response arrived.'));
  const onError = () => rejectAll(new Error('CDP WebSocket encountered an error.'));

  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', onClose);
  socket.addEventListener('error', onError);

  return {
    async evaluate(expression: string): Promise<unknown> {
      if (closed) throw new Error('CDP client is closed.');
      const id = nextId++;
      const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Timed out waiting for CDP Runtime.evaluate response.'));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(
            JSON.stringify({
              id,
              method: 'Runtime.evaluate',
              params: { expression, returnByValue: true, awaitPromise: true },
            }),
          );
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });

      const rpcError = reply.error as { code?: number; message?: string } | undefined;
      if (rpcError) {
        throw new Error(`CDP evaluation failed (${rpcError.code}): ${rpcError.message}`);
      }
      const result = reply.result as
        | {
            result?: { value?: unknown };
            exceptionDetails?: { text?: string; exception?: { description?: string } };
          }
        | undefined;
      if (result?.exceptionDetails) {
        throw new Error(
          `CDP evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
        );
      }
      return result?.result?.value;
    },

    async closeBrowser(closeTimeoutMs = 2_000): Promise<void> {
      if (!closed && socket.readyState === WebSocket.OPEN) {
        const id = nextId++;
        try {
          await new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error('Timed out waiting for CDP Browser.close response.'));
            }, closeTimeoutMs);
            pending.set(id, { resolve, reject, timer });
            try {
              socket.send(JSON.stringify({ id, method: 'Browser.close' }));
            } catch (error) {
              clearTimeout(timer);
              pending.delete(id);
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        } catch {
          // Expected when Chrome closes the WebSocket immediately while shutting down.
        }
      }
      this.close();
    },

    close() {
      if (closed) return;
      closed = true;
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onError);
      rejectAll(new Error('CDP client closed.'));
      socket.close();
    },
  };
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildTestEpubBase64(entries: ReadonlyArray<readonly [string, string]>): string {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes = Buffer.from(content, 'utf8');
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

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]).toString('base64');
}

function buildCascadeRegressionEpubBase64(): string {
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />
  </rootfiles>
</container>`;

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:cascade-regression-epub</dc:identifier>
    <dc:title>Cascade Regression Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />
    <item id="book-css" href="styles/book.css" media-type="text/css" />
    <item id="chapter-1" href="chapter1.xhtml" media-type="application/xhtml+xml" />
  </manifest>
  <spine>
    <itemref idref="chapter-1" />
  </spine>
</package>`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc"><ol><li><a href="chapter1.xhtml">Chapter 1</a></li></ol></nav>
  </body>
</html>`;

  const bookCss = `
@layer fallback, theme;
@layer theme {
  .layered-prose {
    font-family: 'Gill Sans', sans-serif;
  }
}
@layer fallback {
  section.layered-prose {
    font-family: 'Courier New', monospace;
  }
}

@layer important-winner, important-loser;
@layer important-winner {
  .important-layered-header {
    font-family: 'Palatino Linotype', serif !important;
  }
}
@layer important-loser {
  header.important-layered-header {
    font-family: 'Courier New', monospace !important;
  }
}

@supports (not-a-supported-turnleaf-prop: 1px) {
  section.layered-prose,
  header.important-layered-header {
    font-family: 'InactiveSupportsFont', fantasy !important;
  }
}

@supports not (display: block) {
  section.layered-prose {
    font-family: 'NegatedDisplaySupportsFont', fantasy;
  }
}

#loud-prose {
  font-family: 'Impact', fantasy !important;
}

#chapter-root #callout-box #nested-loud-prose {
  font-family: 'Trebuchet MS', sans-serif !important;
}
`;

  const chapterXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" type="text/css" href="styles/book.css" />
  </head>
  <body>
    <div id="chapter-root">
      <header class="important-layered-header">
        <h2 id="important-layer-h2">Important Layer Heading</h2>
      </header>
      <section class="layered-prose">
        <p id="layered-body">
          Layered body prose with <var id="layered-var">n</var>, <code id="layered-code">const k = 1;</code>, and
          <svg xmlns="http://www.w3.org/2000/svg" id="layered-svg" viewBox="0 0 100 24">
            <text id="layered-svg-text"><tspan id="layered-svg-tspan">Diagram label</tspan></text>
          </svg>
        </p>
        <div class="heading-wrap">
          <hgroup id="layered-hgroup">
            <h3 id="layered-h3">Layered Subheading</h3>
            <p id="layered-subtitle">Layered Subtitle</p>
          </hgroup>
        </div>
      </section>
      <p id="loud-prose">
        Publisher ID important prose with
        <svg xmlns="http://www.w3.org/2000/svg" id="loud-svg" viewBox="0 0 100 24">
          <text id="loud-svg-text">Loud diagram</text>
        </svg>
      </p>
      <aside id="callout-box">
        <p id="nested-loud-prose">Chained ID important prose</p>
      </aside>
    </div>
  </body>
</html>`;

  return buildTestEpubBase64([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', containerXml],
    ['OEBPS/content.opf', opf],
    ['OEBPS/nav.xhtml', navXhtml],
    ['OEBPS/styles/book.css', bookCss],
    ['OEBPS/chapter1.xhtml', chapterXhtml],
  ]);
}

async function waitForDevToolsWsUrl(child: ChildProcess, timeoutMs = 15_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stderrText = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrText}`));
    }, timeoutMs);

    const onData = (chunk: Buffer | string) => {
      stderrText += chunk.toString();
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(stderrText);
      if (match?.[1]) {
        cleanup();
        resolve(match[1]);
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Chrome exited before DevTools was ready (code=${code}, signal=${signal}):\n${stderrText}`,
        ),
      );
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
    };

    child.stderr?.on('data', onData);
    child.on('exit', onExit);
  });
}

async function waitForPageTargetWsUrl(browserWsUrl: string, timeoutMs = 10_000): Promise<string> {
  const parsed = new URL(browserWsUrl);
  const listUrl = `http://${parsed.host}/json/list`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(listUrl, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        const targets = (await res.json()) as Array<{
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = targets.find(
          (target) =>
            target.type === 'page' &&
            typeof target.webSocketDebuggerUrl === 'string' &&
            target.url?.startsWith('http://127.0.0.1:'),
        );
        if (page?.webSocketDebuggerUrl) {
          return page.webSocketDebuggerUrl;
        }
      }
    } catch {
      // Retry until deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for page target at ${listUrl}`);
}

async function openWebSocket(wsUrl: string, timeoutMs = 10_000): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`Timed out connecting to CDP WebSocket ${wsUrl}`));
    }, timeoutMs);
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve(socket);
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error(`Failed connecting to CDP WebSocket ${wsUrl}`));
      },
      { once: true },
    );
  });
}

const TRANSIENT_RM_ERROR_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EMFILE', 'ENFILE']);

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

async function terminateProcess(
  child: ChildProcess | null,
  gracefulCloseRequested = false,
): Promise<void> {
  if (!child) return;
  const pid = child.pid;
  const useProcessGroup = process.platform !== 'win32' && typeof pid === 'number' && pid > 0;

  const signalMainProcess = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {
      // Ignore already-terminated child.
    }
  };

  const signalProcessGroup = (signal: NodeJS.Signals) => {
    if (useProcessGroup) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to direct child signal if process group already exited.
      }
    }
    signalMainProcess(signal);
  };

  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (termTimer !== null) clearTimeout(termTimer);
        clearTimeout(killTimer);
        clearTimeout(hardCapTimer);
        child.off('close', finish);
        resolve();
      };

      const termTimer = gracefulCloseRequested
        ? setTimeout(() => {
            signalMainProcess('SIGTERM');
          }, 1_500)
        : null;

      const killTimer = setTimeout(() => {
        signalProcessGroup('SIGKILL');
      }, 3_500);

      const hardCapTimer = setTimeout(() => {
        child.stderr?.destroy();
        finish();
      }, 6_000);

      child.once('close', finish);
      if (!gracefulCloseRequested) {
        signalMainProcess('SIGTERM');
      }
    });
  }

  if (useProcessGroup) {
    const gracefulGroupDeadline = Date.now() + 2_000;
    while (Date.now() < gracefulGroupDeadline && isProcessGroupAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (isProcessGroupAlive(pid)) {
      signalProcessGroup('SIGKILL');
      const forceGroupDeadline = Date.now() + 1_000;
      while (Date.now() < forceGroupDeadline && isProcessGroupAlive(pid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }
}

async function removeUserDataDir(dirPath: string, rmImpl: typeof rm = rm): Promise<void> {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rmImpl(dirPath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
      if (!existsSync(dirPath)) {
        return;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isTransient = typeof code === 'string' && TRANSIENT_RM_ERROR_CODES.has(code);
      if (!isTransient || attempt === maxAttempts - 1) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
  }
}

interface CascadeProbeSnapshot {
  presets: Record<
    string,
    {
      ruleCount: number;
      fonts: Record<string, string>;
    }
  >;
  darkSans: {
    ruleCount: number;
    fonts: Record<string, string>;
  };
  bodyMutation: {
    excludedCssChanged: boolean;
    fonts: Record<string, string>;
  };
  publisher: {
    ruleCount: number;
    hasExcludedStyle: boolean;
    excludedAttrCount: number;
    fonts: Record<string, string>;
  };
  unstyledSans: {
    ruleCount: number;
    hasExcludedStyle: boolean;
    excludedAttrCount: number;
    fonts: Record<string, string>;
  };
}

const chromeBinary = findChromeBinary();

describe('ReaderSession browser CSS cascade regression (Chromium)', () => {
  it.skipIf(!chromeBinary && !process.env.CI)(
    'resolves @layer precedence, ignores false @supports blocks on excluded subtrees nested under prose, and overrides publisher #id !important prose rules in a real browser',
    async () => {
      if (!chromeBinary) {
        throw new Error(
          'Expected Chrome/Chromium binary in CI for browser CSS cascade regression.',
        );
      }

      const epubBase64 = buildCascadeRegressionEpubBase64();
      let server: ViteDevServer | null = null;
      let chrome: ChildProcess | null = null;
      let cdp: CdpEvaluator | null = null;
      const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'turnleaf-cascade-browser-'));

      try {
        server = await createServer({
          root: repoRoot,
          logLevel: 'error',
          server: {
            host: '127.0.0.1',
            port: 0,
            strictPort: false,
          },
        });
        await server.listen();
        const address = server.httpServer?.address();
        if (!address || typeof address === 'string') {
          throw new Error('Expected Vite dev server to bind a TCP port.');
        }
        const pageOrigin = `http://127.0.0.1:${address.port}`;
        const pageUrl = `${pageOrigin}/`;

        chrome = spawn(
          chromeBinary,
          [
            '--headless=new',
            '--no-sandbox',
            '--disable-gpu',
            '--disable-dev-shm-usage',
            '--no-first-run',
            '--no-default-browser-check',
            `--user-data-dir=${userDataDir}`,
            '--remote-debugging-port=0',
            pageUrl,
          ],
          {
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );

        const browserWsUrl = await waitForDevToolsWsUrl(chrome);
        const pageWsUrl = await waitForPageTargetWsUrl(browserWsUrl);
        const socket = await openWebSocket(pageWsUrl);
        cdp = createCdpEvaluator(socket, 25_000);

        const readyDeadline = Date.now() + 10_000;
        let pageReady = false;
        while (Date.now() < readyDeadline) {
          const ready = await cdp.evaluate(
            `window.location.origin === ${JSON.stringify(pageOrigin)} && document.readyState === 'complete' && Boolean(document.body)`,
          );
          if (ready === true) {
            pageReady = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (!pageReady) {
          throw new Error(`Timed out waiting for Vite page at ${pageUrl}`);
        }

        const snapshot = (await cdp.evaluate(`(async () => {
          const [{ ReaderSession }, { defaultAppearance }] = await Promise.all([
            import(${JSON.stringify(`${pageOrigin}/src/lib/reader/session.ts`)}),
            import(${JSON.stringify(`${pageOrigin}/src/lib/reader/appearance.ts`)}),
          ]);

          const binary = atob(${JSON.stringify(epubBase64)});
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
          }

          const stage = document.createElement('div');
          stage.style.cssText = 'position:fixed;inset:0;width:720px;height:640px;z-index:99999;';
          document.body.appendChild(stage);

          const probeIds = [
            'important-layer-h2',
            'layered-body',
            'layered-var',
            'layered-code',
            'layered-svg-text',
            'layered-svg-tspan',
            'layered-h3',
            'layered-subtitle',
            'loud-prose',
            'loud-svg-text',
            'nested-loud-prose',
          ];

          const waitForChapterDoc = async () => {
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
              const frame = stage.querySelector('iframe');
              const doc = frame?.contentDocument;
              if (
                doc?.getElementById('nested-loud-prose') &&
                doc.getElementById('epubjs-inserted-css-turnleaf')
              ) {
                return { frame, doc };
              }
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('Timed out waiting for chapter iframe to render.');
          };

          const readFonts = (frame, doc) => {
            const out = {};
            for (const id of probeIds) {
              const el = doc.getElementById(id);
              out[id] = el ? frame.contentWindow.getComputedStyle(el).fontFamily : '';
            }
            return out;
          };

          const session = new ReaderSession(bytes.buffer);
          try {
            await session.open(
              stage,
              null,
              null,
              null,
              { ...defaultAppearance, mode: 'light', publisherStyles: true, fontFamily: 'book' },
              () => {},
              () => {},
            );

            const { frame, doc } = await waitForChapterDoc();
            // Allow stylesheet load & microtasks to settle.
            await new Promise((r) => setTimeout(r, 50));

            const presets = {};
            for (const preset of ['book', 'sans', 'accessible', 'dyslexic']) {
              session.applyAppearance({
                ...defaultAppearance,
                mode: 'light',
                publisherStyles: true,
                fontFamily: preset,
              });
              await new Promise((r) => setTimeout(r, 30));
              const themeEl = doc.getElementById('epubjs-inserted-css-turnleaf');
              presets[preset] = {
                ruleCount: themeEl?.sheet?.cssRules?.length ?? 0,
                fonts: readFonts(frame, doc),
              };
            }

            session.applyAppearance({
              ...defaultAppearance,
              mode: 'dark',
              publisherStyles: true,
              fontFamily: 'sans',
            });
            await new Promise((r) => setTimeout(r, 30));
            const darkSans = {
              ruleCount: doc.getElementById('epubjs-inserted-css-turnleaf')?.sheet?.cssRules?.length ?? 0,
              fonts: readFonts(frame, doc),
            };

            const excludedStyle = doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts');
            const excludedCssBeforeMutation = excludedStyle?.textContent ?? '';
            doc.body.insertBefore(doc.createElement('div'), doc.body.firstChild);
            await new Promise((r) => setTimeout(r, 50));
            const bodyMutation = {
              excludedCssChanged:
                (doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')?.textContent ?? '') !==
                excludedCssBeforeMutation,
              fonts: readFonts(frame, doc),
            };

            session.applyAppearance({
              ...defaultAppearance,
              mode: 'light',
              publisherStyles: true,
              fontFamily: 'publisher',
            });
            await new Promise((r) => setTimeout(r, 30));
            const publisher = {
              ruleCount: doc.getElementById('epubjs-inserted-css-turnleaf')?.sheet?.cssRules?.length ?? 0,
              hasExcludedStyle: Boolean(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')),
              excludedAttrCount: doc.querySelectorAll('[data-turnleaf-excluded-font]').length,
              fonts: readFonts(frame, doc),
            };

            session.applyAppearance({
              ...defaultAppearance,
              mode: 'light',
              publisherStyles: false,
              fontFamily: 'sans',
            });
            await new Promise((r) => setTimeout(r, 30));
            const unstyledSans = {
              ruleCount: doc.getElementById('epubjs-inserted-css-turnleaf')?.sheet?.cssRules?.length ?? 0,
              hasExcludedStyle: Boolean(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')),
              excludedAttrCount: doc.querySelectorAll('[data-turnleaf-excluded-font]').length,
              fonts: readFonts(frame, doc),
            };

            return { presets, darkSans, bodyMutation, publisher, unstyledSans };
          } finally {
            session.destroy();
            stage.remove();
          }
        })()`)) as CascadeProbeSnapshot;

        const expectedPresetFamilies: ReadonlyArray<readonly [string, string]> = [
          ['book', 'Literata Variable'],
          ['sans', 'Inter Variable'],
          ['accessible', 'Atkinson Hyperlegible'],
          ['dyslexic', 'OpenDyslexic'],
        ];

        for (const [preset, expectedFamily] of expectedPresetFamilies) {
          const entry = snapshot.presets[preset]!;
          expect(entry.ruleCount).toBe(19);

          // Prose elements (including publisher #id and chained #a #b #c !important rules) use the reader font.
          expect(entry.fonts['layered-body']).toContain(expectedFamily);
          expect(entry.fonts['loud-prose']).toContain(expectedFamily);
          expect(entry.fonts['loud-prose']).not.toContain('Impact');
          expect(entry.fonts['nested-loud-prose']).toContain(expectedFamily);
          expect(entry.fonts['nested-loud-prose']).not.toContain('Trebuchet MS');

          // Excluded subtrees nested under .layered-prose inherit @layer theme ('Gill Sans')
          // over higher-specificity @layer fallback ('Courier New') and ignore false @supports blocks.
          for (const excludedId of [
            'layered-svg-text',
            'layered-svg-tspan',
            'layered-h3',
            'layered-subtitle',
            'layered-var',
          ]) {
            expect(entry.fonts[excludedId]).toContain('Gill Sans');
            expect(entry.fonts[excludedId]).not.toContain('Courier New');
            expect(entry.fonts[excludedId]).not.toContain('InactiveSupportsFont');
            expect(entry.fonts[excludedId]).not.toContain('NegatedDisplaySupportsFont');
            expect(entry.fonts[excludedId]).not.toContain(expectedFamily);
          }

          // @layer !important inversion: earlier @layer important-winner ('Palatino Linotype')
          // beats later higher-specificity @layer important-loser ('Courier New') and false @supports.
          expect(entry.fonts['important-layer-h2']).toContain('Palatino Linotype');
          expect(entry.fonts['important-layer-h2']).not.toContain('Courier New');
          expect(entry.fonts['important-layer-h2']).not.toContain('InactiveSupportsFont');
          expect(entry.fonts['important-layer-h2']).not.toContain(expectedFamily);

          // Excluded SVG nested under #loud-prose inherits #loud-prose's publisher font ('Impact').
          expect(entry.fonts['loud-svg-text']).toContain('Impact');
          expect(entry.fonts['loud-svg-text']).not.toContain(expectedFamily);

          // UA monospace technical subtree remains intact.
          expect(entry.fonts['layered-code']).toContain('monospace');
          expect(entry.fonts['layered-code']).not.toContain(expectedFamily);
        }

        // Dark mode preserves the same browser-resolved cascade and 24-rule stylesheet invariant.
        expect(snapshot.darkSans.ruleCount).toBe(24);
        expect(snapshot.darkSans.fonts['loud-prose']).toContain('Inter Variable');
        expect(snapshot.darkSans.fonts['layered-svg-tspan']).toContain('Gill Sans');
        expect(snapshot.darkSans.fonts['important-layer-h2']).toContain('Palatino Linotype');
        expect(snapshot.darkSans.fonts['loud-svg-text']).toContain('Impact');

        // Unrelated body child insertion preserves attribute-bucketed excluded fonts without stylesheet churn.
        expect(snapshot.bodyMutation.excludedCssChanged).toBe(false);
        expect(snapshot.bodyMutation.fonts['layered-h3']).toContain('Gill Sans');
        expect(snapshot.bodyMutation.fonts['layered-h3']).not.toContain('Inter Variable');
        expect(snapshot.bodyMutation.fonts['layered-svg-tspan']).toContain('Gill Sans');
        expect(snapshot.bodyMutation.fonts['loud-svg-text']).toContain('Impact');

        // Selecting 'publisher' omits reader font overrides and clears excluded-font rules and attributes.
        expect(snapshot.publisher.ruleCount).toBe(18);
        expect(snapshot.publisher.hasExcludedStyle).toBe(false);
        expect(snapshot.publisher.excludedAttrCount).toBe(0);
        expect(snapshot.publisher.fonts['layered-body']).toContain('Gill Sans');
        expect(snapshot.publisher.fonts['loud-prose']).toContain('Impact');
        expect(snapshot.publisher.fonts['nested-loud-prose']).toContain('Trebuchet MS');
        expect(snapshot.publisher.fonts['important-layer-h2']).toContain('Palatino Linotype');

        // Disabling publisherStyles overrides prose, headings, and unstyled SVG text while keeping code monospace.
        expect(snapshot.unstyledSans.ruleCount).toBe(20);
        expect(snapshot.unstyledSans.hasExcludedStyle).toBe(false);
        expect(snapshot.unstyledSans.excludedAttrCount).toBe(0);
        expect(snapshot.unstyledSans.fonts['layered-body']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['loud-prose']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['nested-loud-prose']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['layered-h3']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['important-layer-h2']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['layered-svg-tspan']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['loud-svg-text']).toContain('Inter Variable');
        expect(snapshot.unstyledSans.fonts['layered-code']).toContain('monospace');
      } finally {
        let gracefulCloseRequested = false;
        if (cdp) {
          await cdp.closeBrowser();
          gracefulCloseRequested = true;
        }
        try {
          await terminateProcess(chrome, gracefulCloseRequested);
        } finally {
          try {
            await server?.close();
          } finally {
            await removeUserDataDir(userDataDir);
          }
        }
      }
    },
    60_000,
  );

  it('retries transient ENOTEMPTY and EBUSY errors when cleaning up Chromium userDataDir', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'turnleaf-cascade-rm-retry-'));
    const defaultProfileDir = path.join(tempDir, 'Default');
    await mkdir(defaultProfileDir, { recursive: true });
    await writeFile(path.join(defaultProfileDir, 'Preferences'), '{}', 'utf8');

    let calls = 0;
    const flakyRm: typeof rm = vi.fn(async (target, options) => {
      calls += 1;
      if (calls === 1) {
        const err = Object.assign(
          new Error(`ENOTEMPTY: directory not empty, rmdir '${defaultProfileDir}'`),
          { code: 'ENOTEMPTY' },
        );
        throw err;
      }
      if (calls === 2) {
        const err = Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${tempDir}'`), {
          code: 'EBUSY',
        });
        throw err;
      }
      await rm(target, options);
    });

    await removeUserDataDir(tempDir, flakyRm);
    expect(calls).toBe(3);
    expect(existsSync(tempDir)).toBe(false);

    const fatalRm: typeof rm = vi.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    await expect(removeUserDataDir(tempDir, fatalRm)).rejects.toThrow('EACCES');
  });

  it.skipIf(process.platform === 'win32')(
    'waits for lingering child processes in the browser process group before removing userDataDir',
    async () => {
      const tempDir = mkdtempSync(path.join(os.tmpdir(), 'turnleaf-cascade-pgid-'));
      const defaultProfileDir = path.join(tempDir, 'Default');
      await mkdir(defaultProfileDir, { recursive: true });

      // Simulate a browser wrapper whose main PID exits while a utility child flushes files into Default/.
      const parent = spawn(
        process.execPath,
        [
          '-e',
          `
            const { spawn } = require('node:child_process');
            const { writeFileSync } = require('node:fs');
            const path = require('node:path');
            const dir = process.argv[1];
            process.on('SIGTERM', () => {
              spawn(
                process.execPath,
                [
                  '-e',
                  'const fs = require("node:fs"); const p = process.argv[1]; setTimeout(() => { fs.writeFileSync(p, "flush"); }, 80); setTimeout(() => process.exit(0), 180);',
                  path.join(dir, 'NetworkPersistentState'),
                ],
                { stdio: 'ignore' },
              );
              process.exit(0);
            });
            process.stderr.write('ready\\n');
            setInterval(() => {}, 1000);
          `,
          defaultProfileDir,
        ],
        {
          detached: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );

      try {
        await new Promise<void>((resolve, reject) => {
          parent.once('error', reject);
          parent.stderr?.once('data', () => resolve());
        });

        const pid = parent.pid!;
        await terminateProcess(parent);
        expect(isProcessGroupAlive(pid)).toBe(false);
      } finally {
        await removeUserDataDir(tempDir);
      }
      expect(existsSync(tempDir)).toBe(false);
    },
  );
});
