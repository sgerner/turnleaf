// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import fixture from './hostile-epub.xhtml?raw';
import { sanitizeEpubDocument, syncDocumentFontStyles } from '../session';

it('keeps local EPUB content while removing network and executable references', async () => {
  const document = new DOMParser().parseFromString(fixture, 'application/xhtml+xml');

  await sanitizeEpubDocument(document);

  expect(document.querySelector('base')).toBeNull();
  expect(document.querySelector('script, iframe, form, meta[http-equiv="refresh"]')).toBeNull();
  expect(
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  ).toContain("connect-src 'none'");
  expect(
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  ).toContain("font-src 'self' data: blob:");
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
  vi.unstubAllGlobals();
});

it('strips untrusted data-turnleaf-fonts hooks while preserving safe embedded @font-face and post-sanitization blob: font styles', async () => {
  const document = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head>
      <base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" />
      <style data-turnleaf-fonts="">@font-face { font-family: 'Spoof'; src: url('https://attacker.example/spoof.woff2'); }</style>
      <style>
        @font-face { font-family: 'PublisherSerif'; src: url('../Fonts/publisher.woff2') format('woff2'); }
        @font-face { font-family: 'RemoteFont'; src: url('https://attacker.example/evil.woff2') format('woff2'); }
      </style>
    </head><body data-turnleaf-fonts="spoof"><p>Chapter body</p></body></html>`,
    'application/xhtml+xml',
  );

  await sanitizeEpubDocument(document);

  expect(document.querySelector('style[data-turnleaf-fonts]')).toBeNull();
  expect(document.body?.hasAttribute('data-turnleaf-fonts')).toBe(false);
  const sanitizedBookStyle = document.querySelector('style')?.textContent ?? '';
  expect(sanitizedBookStyle).toContain('../Fonts/publisher.woff2');
  expect(sanitizedBookStyle).not.toContain('attacker.example');

  const injected = syncDocumentFontStyles(
    document,
    "@font-face { font-family: 'Atkinson Hyperlegible'; src: url('blob:http://localhost/font-1') format('woff2'); }",
  );
  expect(injected?.getAttribute('data-turnleaf-fonts')).toBe('');
  expect(document.querySelector('base')?.getAttribute('href')).toBe(
    'http://localhost/_capacitor_file/books/book.epub/OEBPS/',
  );
  expect(
    new URL(
      'blob:http://localhost/font-1',
      document.querySelector('base')?.getAttribute('href') ?? undefined,
    ).href,
  ).toBe('blob:http://localhost/font-1');

  syncDocumentFontStyles(document, '');
  expect(document.querySelector('style[data-turnleaf-fonts]')).toBeNull();
});

it('keeps shell index.html font-src aligned with chapter blob: fonts while blocking remote font origins', () => {
  const indexHtml = readFileSync(resolve(import.meta.dirname, '../../../../index.html'), 'utf8');
  const parsed = new DOMParser().parseFromString(indexHtml, 'text/html');
  const csp =
    parsed.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ??
    '';
  const fontSrcDirective =
    csp
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('font-src ')) ?? '';

  expect(fontSrcDirective).toBe("font-src 'self' data: blob:");
  expect(fontSrcDirective).not.toContain('http:');
  expect(fontSrcDirective).not.toContain('https:');
});
