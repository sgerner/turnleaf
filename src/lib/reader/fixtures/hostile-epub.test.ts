// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import fixture from './hostile-epub.xhtml?raw';
import { sanitizeEpubDocument } from '../session';

it('keeps local EPUB content while removing network and executable references', async () => {
  const document = new DOMParser().parseFromString(fixture, 'application/xhtml+xml');

  await sanitizeEpubDocument(document);

  expect(document.querySelector('base')).toBeNull();
  expect(document.querySelector('script, iframe, form, meta[http-equiv="refresh"]')).toBeNull();
  expect(
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  ).toContain("connect-src 'none'");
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

it('inlines sanitized Archive stylesheets with manifest replacementUrls without calling fetch', async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  try {
    const archiveTexts: Record<string, string> = {
      '/OEBPS/styles/reset.css':
        '.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; }',
      '/OEBPS/styles/book.css': [
        '@import "reset.css";',
        '@import "https://attacker.example/remote.css";',
        '@font-face { font-family: "BookFont"; src: url("../fonts/literata.woff2") format("woff2"), url("https://attacker.example/font.woff2"); }',
        '.ornament { background-image: url(../Images/ornament.png); }',
      ].join('\n'),
    };
    const source = {
      archive: {
        getText: vi.fn(async (path: string) => archiveTexts[path]),
        urlCache: {
          '/OEBPS/styles/book.css': 'blob:https://turnleaf.local/raw-css',
          '/OEBPS/fonts/literata.woff2': 'blob:https://turnleaf.local/font-literata',
          '/OEBPS/Images/ornament.png': 'blob:https://turnleaf.local/img-ornament',
        },
      },
      resources: {
        urls: ['styles/book.css', 'fonts/literata.woff2', 'Images/ornament.png'],
        cssUrls: ['styles/book.css'],
        replacementUrls: [
          'blob:https://turnleaf.local/replaced-css',
          'blob:https://turnleaf.local/font-literata',
          'blob:https://turnleaf.local/img-ornament',
        ],
      },
      resolvePath: (href: string) => `/OEBPS/${href.replace(/^\/+/, '')}`,
      sectionHref: 'text/chapter-1.xhtml',
      publisherStyles: true,
    };

    const docWithBlobHref = new DOMParser().parseFromString(
      '<html><head><meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" /><link rel="stylesheet" href="blob:https://turnleaf.local/replaced-css" /></head><body><p>Chapter</p></body></html>',
      'application/xhtml+xml',
    );
    const stylesheetCache = new Map();
    await sanitizeEpubDocument(docWithBlobHref, stylesheetCache, source);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(docWithBlobHref.querySelector('link[rel="stylesheet"]')).toBeNull();
    const inlinedStyle = docWithBlobHref.querySelector('style[data-turnleaf-author-style]');
    expect(inlinedStyle).not.toBeNull();
    expect(inlinedStyle?.getAttribute('media')).toBeNull();
    expect(inlinedStyle?.textContent).toContain('.sr-only');
    expect(inlinedStyle?.textContent).toContain('blob:https://turnleaf.local/font-literata');
    expect(inlinedStyle?.textContent).toContain('blob:https://turnleaf.local/img-ornament');
    expect(inlinedStyle?.textContent).not.toContain('attacker.example');

    const viewportContent =
      docWithBlobHref.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
    expect(viewportContent).toContain('width=device-width');
    expect(viewportContent).not.toContain('user-scalable=no');
    expect(viewportContent).not.toContain('maximum-scale=1');

    const docDisabledPublisher = new DOMParser().parseFromString(
      '<html><head><link rel="stylesheet" href="../styles/book.css" /><style>.lead { font-variant: small-caps; }</style></head><body><p class="lead">Hello</p></body></html>',
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(docDisabledPublisher, stylesheetCache, {
      ...source,
      publisherStyles: false,
    });
    const authorStyles = [
      ...docDisabledPublisher.querySelectorAll('style[data-turnleaf-author-style]'),
    ];
    expect(authorStyles).toHaveLength(2);
    for (const styleNode of authorStyles) {
      expect(styleNode.getAttribute('media')).toBe('not all');
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
