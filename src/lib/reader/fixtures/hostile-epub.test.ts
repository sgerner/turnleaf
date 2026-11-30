// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import fixture from './hostile-epub.xhtml?raw';
import { sanitizeEpubDocument } from '../session';

afterEach(() => {
  vi.unstubAllGlobals();
});

function parseCspDirectives(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const rawDirective of policy.split(';')) {
    const tokens = rawDirective.trim().split(/\s+/).filter(Boolean);
    const name = tokens[0];
    if (name) directives.set(name, tokens.slice(1));
  }
  return directives;
}

it('aligns parent index.html CSP directives for unpacked EPUB assets while blocking remote images', () => {
  const indexHtml = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
  const parsed = new DOMParser().parseFromString(indexHtml, 'text/html');
  const content =
    parsed.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ??
    '';
  const directives = parseCspDirectives(content);

  expect(directives.get('default-src')).toEqual(["'self'", 'capacitor:']);
  expect(directives.get('connect-src')).toEqual([
    "'self'",
    'capacitor:',
    'blob:',
    'https:',
    'http:',
  ]);
  expect(directives.get('img-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(directives.get('img-src')).not.toContain('https:');
  expect(directives.get('img-src')).not.toContain('http:');
  expect(directives.get('style-src')).toEqual([
    "'self'",
    'capacitor:',
    "'unsafe-inline'",
    'data:',
    'blob:',
  ]);
  expect(directives.get('font-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(directives.get('media-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(directives.get('frame-src')).toEqual(["'self'", 'capacitor:', 'blob:']);
  expect(directives.get('script-src')).toEqual(["'self'"]);
  expect(directives.get('object-src')).toEqual(["'none'"]);
  expect(directives.get('base-uri')).toEqual(["'self'", 'capacitor:']);
  expect(directives.get('form-action')).toEqual(["'none'"]);
});

it('keeps local EPUB content while removing network and executable references', async () => {
  const document = new DOMParser().parseFromString(fixture, 'application/xhtml+xml');

  await sanitizeEpubDocument(document);

  expect(document.querySelector('base')).toBeNull();
  expect(document.querySelector('script, iframe, form, meta[http-equiv="refresh"]')).toBeNull();
  const chapterCsp = parseCspDirectives(
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ??
      '',
  );
  expect(chapterCsp.get('connect-src')).toEqual(["'none'"]);
  expect(chapterCsp.get('base-uri')).toEqual(["'self'", 'capacitor:']);
  expect(chapterCsp.get('font-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(chapterCsp.get('img-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(chapterCsp.get('media-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(chapterCsp.get('style-src')).toEqual([
    "'self'",
    'capacitor:',
    "'unsafe-inline'",
    'data:',
    'blob:',
  ]);
  expect(document.body?.getAttribute('onload')).toBeNull();
  expect(document.querySelector('#internal')?.getAttribute('href')).toBe('chapter-2.xhtml#section');
  expect(document.querySelector('#fragment')?.getAttribute('href')).toBe('#section');
  expect(document.querySelector('#remote')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#encoded')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#scheme-relative')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#file')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#malformed')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#local-image')?.getAttribute('src')).toBe('../Images/cover.jpg');
  expect(document.querySelector('#embedded-image')?.getAttribute('src')).toMatch(
    /^data:image\/png/,
  );
  expect(document.querySelector('#remote-image')?.getAttribute('src')).toBeNull();
  expect(document.querySelector('#remote-srcset')?.getAttribute('srcset')).toBe(
    '../Images/a.jpg 2x',
  );
  expect(document.querySelector('#remote-svg-image')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#remote-video')?.getAttribute('poster')).toBeNull();
  expect(document.querySelector('link[href="styles/book.css"]')).toBeNull();
  expect(document.querySelector('link[href^="https:"]')).toBeNull();
  expect(document.querySelector('style')?.textContent).toContain('../Images/paper.png');
  expect(document.querySelector('style')?.textContent).not.toContain('attacker.example');
});

it('sanitizes a local stylesheet before restoring its safe rules', async () => {
  const chapter = () =>
    new DOMParser().parseFromString(
      '<html><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/book.css" /><link rel="stylesheet" href="styles/book.css" /></head><body /></html>',
      'application/xhtml+xml',
    );
  const document = chapter();
  const anotherChapter = chapter();
  const stylesheetCache = new Map();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          '.cover { background: url(../Images/cover.jpg); } .remote { background: url(https://attacker.example/pixel); }',
          {
            status: 200,
            headers: { 'content-type': 'text/css' },
          },
        ),
    ),
  );

  await Promise.all([
    sanitizeEpubDocument(document, stylesheetCache),
    sanitizeEpubDocument(anotherChapter, stylesheetCache),
  ]);

  expect(fetch).toHaveBeenCalledOnce();
  expect(anotherChapter.querySelectorAll('style')).toHaveLength(2);
  expect(document.querySelector('base')?.getAttribute('href')).toContain('localhost');
  expect(document.querySelector('link[rel="stylesheet"]')).toBeNull();
  expect(document.querySelector('style')?.textContent).toContain('../Images/cover.jpg');
  expect(document.querySelector('style')?.textContent).not.toContain('attacker.example');
  const requested = vi.mocked(fetch).mock.calls[0]?.[0];
  expect(requested instanceof URL ? requested.href : requested).toBe(
    'http://localhost/_capacitor_file/books/book.epub/OEBPS/styles/book.css',
  );
});

it('preserves unpacked blob stylesheets and fonts while recursively sanitizing nested @import rules and stopping cycles', async () => {
  const blobBookCss = 'blob:https://localhost/css-book';
  const blobTypographyCss = 'blob:https://localhost/css-typography';
  const blobPrintCss = 'blob:https://localhost/css-print';
  const blobFontUrl = 'blob:https://localhost/font-crimson-woff2';
  const relativeBase = 'capacitor://localhost/_capacitor_file_/books/book.epub/OEBPS/';

  const responses = new Map<string, string>([
    [
      blobBookCss,
      [
        `@import url("${blobTypographyCss}");`,
        `@import "${blobPrintCss}" screen and (min-width: 40rem);`,
        `@import url("https://attacker.example/evil.css");`,
        `@font-face { font-family: "BookSerif"; src: url("${blobFontUrl}") format("woff2"); }`,
        `.chapter-banner { background-image: url("https://attacker.example/banner.png"); }`,
      ].join('\n'),
    ],
    [
      blobTypographyCss,
      [
        `@import "${blobBookCss}";`,
        `.epigraph { font-style: italic; background: url(//attacker.example/leak.png); }`,
      ].join('\n'),
    ],
    [
      blobPrintCss,
      `.running-head { letter-spacing: 0.08em !important; color: #111111 !important; }`,
    ],
    [
      `${relativeBase}styles/inline-import.css`,
      `@import "nested/ornament.css";\n.dropcap { font-weight: 700; }`,
    ],
    [
      `${relativeBase}styles/nested/ornament.css`,
      `@import "../inline-import.css";\n.ornament { text-align: center; background: url("https://attacker.example/ornament.png"); }`,
    ],
  ]);

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const href = input instanceof URL ? input.href : String(input);
    const body = responses.get(href);
    if (body === undefined) return new Response('', { status: 404 });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/css' } });
  });
  vi.stubGlobal('fetch', fetchMock);

  const chapter = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="${relativeBase}" /><style>@import "styles/inline-import.css";</style><link rel="stylesheet" href="${blobBookCss}" /></head><body><p class="epigraph">Opening quote</p></body></html>`,
    'application/xhtml+xml',
  );

  await sanitizeEpubDocument(chapter);

  expect(chapter.querySelector('base')?.getAttribute('href')).toBe(relativeBase);
  expect(chapter.querySelector('link[rel="stylesheet"]')).toBeNull();
  const combinedCss = [...chapter.querySelectorAll('style')]
    .map((style) => style.textContent ?? '')
    .join('\n');

  expect(combinedCss).toContain(`url("${blobFontUrl}")`);
  expect(combinedCss).toContain('.epigraph { font-style: italic; background: none; }');
  expect(combinedCss).toContain('@media screen and (min-width: 40rem)');
  expect(combinedCss).toContain(
    '.running-head { letter-spacing: 0.08em !important; color: #111111; }',
  );
  expect(combinedCss).toContain('.dropcap { font-weight: 700; }');
  expect(combinedCss).toContain('.ornament { text-align: center; background: none; }');
  expect(combinedCss).not.toContain('@import');
  expect(combinedCss).not.toContain('attacker.example');

  const requestedUrls = fetchMock.mock.calls.map(([arg]) =>
    arg instanceof URL ? arg.href : String(arg),
  );
  expect(requestedUrls).toEqual([
    `${relativeBase}styles/inline-import.css`,
    `${relativeBase}styles/nested/ornament.css`,
    blobBookCss,
    blobTypographyCss,
    blobPrintCss,
  ]);
});

it('retains #epubjs-inserted-css-turnleaf and CSSOM style sheets while removing empty publisher <style> tags', async () => {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  try {
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write(
      '<!doctype html><html><head>' +
        '<style id="epubjs-inserted-css-turnleaf"></style>' +
        '<style id="cssom-only"></style>' +
        '<style id="empty-publisher"></style>' +
        '<style id="remote-only">@import url("https://attacker.example/remote.css");</style>' +
        '<style id="kept-publisher">.scene-break { text-align: center; }</style>' +
        '</head><body><p class="scene-break">* * *</p></body></html>',
    );
    chapterDoc.close();

    const turnleafStyle = chapterDoc.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement;
    turnleafStyle.sheet!.insertRule('body { color: rgb(12, 34, 56) !important; }', 0);
    const turnleafTextSetter = vi.spyOn(turnleafStyle, 'textContent', 'set');

    const cssomOnlyStyle = chapterDoc.getElementById('cssom-only') as HTMLStyleElement;
    cssomOnlyStyle.sheet!.insertRule('p { margin-bottom: 1em; }', 0);
    const cssomTextSetter = vi.spyOn(cssomOnlyStyle, 'textContent', 'set');

    const keptPublisherStyle = chapterDoc.getElementById('kept-publisher') as HTMLStyleElement;
    const keptTextSetter = vi.spyOn(keptPublisherStyle, 'textContent', 'set');

    await sanitizeEpubDocument(chapterDoc);

    expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')).toBe(turnleafStyle);
    expect(turnleafStyle.sheet?.cssRules).toHaveLength(1);
    expect(turnleafTextSetter).not.toHaveBeenCalled();

    expect(chapterDoc.getElementById('cssom-only')).toBe(cssomOnlyStyle);
    expect(cssomOnlyStyle.sheet?.cssRules).toHaveLength(1);
    expect(cssomTextSetter).not.toHaveBeenCalled();

    expect(chapterDoc.getElementById('kept-publisher')).toBe(keptPublisherStyle);
    expect(keptTextSetter).not.toHaveBeenCalled();

    expect(chapterDoc.getElementById('empty-publisher')).toBeNull();
    expect(chapterDoc.getElementById('remote-only')).toBeNull();

    const detachedXhtml = new DOMParser().parseFromString(
      '<html><head><style></style><style>@import "https://attacker.example/evil.css";</style><style id="epubjs-inserted-css-turnleaf"></style></head><body><p>Body text</p></body></html>',
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(detachedXhtml);
    expect(detachedXhtml.querySelectorAll('style')).toHaveLength(1);
    expect(detachedXhtml.getElementById('epubjs-inserted-css-turnleaf')).not.toBeNull();

    const emptyPublisherXhtml = new DOMParser().parseFromString(
      '<html><head><style></style></head><body><p>Body text</p></body></html>',
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(emptyPublisherXhtml);
    const serialized = new XMLSerializer().serializeToString(emptyPublisherXhtml);
    expect(serialized).not.toContain('<style');
    expect(serialized).toContain('<p>Body text</p>');
  } finally {
    frame.remove();
  }
});
