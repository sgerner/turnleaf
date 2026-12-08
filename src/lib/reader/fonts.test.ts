// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createReaderFontLoader,
  getReaderFontFamilyName,
  getReaderFontStack,
  loadReaderFontCss,
  type BundledReaderFont,
  type FontFaceAsset,
} from './fonts';

function makeFakeAssets() {
  const importers = {
    bookNormal: vi.fn(async () => ({ default: '/assets/literata-normal.woff2' })),
    bookItalic: vi.fn(async () => ({ default: '/assets/literata-italic.woff2' })),
    sans: vi.fn(async () => ({ default: '/assets/inter-normal.woff2' })),
    accessible: vi.fn(async () => ({ default: '/assets/atkinson-400.woff2' })),
    dyslexic: vi.fn(async () => ({ default: '/assets/opendyslexic-400.woff2' })),
  };

  const assets: Record<BundledReaderFont, readonly FontFaceAsset[]> = {
    book: [
      {
        family: 'Literata Variable',
        style: 'normal',
        weight: '200 900',
        format: 'woff2-variations',
        unicodeRange: 'U+0000-00FF',
        loadAssetUrl: importers.bookNormal,
      },
      {
        family: 'Literata Variable',
        style: 'italic',
        weight: '200 900',
        format: 'woff2-variations',
        unicodeRange: 'U+0000-00FF',
        loadAssetUrl: importers.bookItalic,
      },
    ],
    sans: [
      {
        family: 'Inter Variable',
        style: 'normal',
        weight: '100 900',
        format: 'woff2-variations',
        loadAssetUrl: importers.sans,
      },
    ],
    accessible: [
      {
        family: 'Atkinson Hyperlegible',
        style: 'normal',
        weight: '400',
        format: 'woff2',
        loadAssetUrl: importers.accessible,
      },
    ],
    dyslexic: [
      {
        family: 'OpenDyslexic',
        style: 'normal',
        weight: '400',
        format: 'woff2',
        loadAssetUrl: importers.dyslexic,
      },
    ],
  };

  return { assets, importers };
}

describe('reader bundled fonts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps presets to bundled font families and system fallback stacks while omitting publisher', () => {
    expect(getReaderFontFamilyName('book')).toBe('Literata Variable');
    expect(getReaderFontFamilyName('sans')).toBe('Inter Variable');
    expect(getReaderFontFamilyName('accessible')).toBe('Atkinson Hyperlegible');
    expect(getReaderFontFamilyName('dyslexic')).toBe('OpenDyslexic');
    expect(getReaderFontFamilyName('publisher')).toBeNull();

    expect(getReaderFontStack('book')).toContain("'Literata Variable'");
    expect(getReaderFontStack('book')).toContain('serif');
    expect(getReaderFontStack('sans')).toContain("'Inter Variable'");
    expect(getReaderFontStack('sans')).toContain('sans-serif');
    expect(getReaderFontStack('accessible')).toContain("'Atkinson Hyperlegible'");
    expect(getReaderFontStack('dyslexic')).toContain("'OpenDyslexic'");
    expect(getReaderFontStack('publisher')).toBeNull();

    const tcBook = getReaderFontStack('book', 'zh-Hant');
    expect(tcBook).toContain("'Songti TC'");
    expect(tcBook).toContain("'Noto Serif CJK TC'");
    expect(tcBook!.indexOf("'Songti TC'")).toBeLessThan(tcBook!.indexOf("'Songti SC'"));

    for (const preset of ['sans', 'accessible', 'dyslexic'] as const) {
      const stack = getReaderFontStack(preset, 'zh-Hant');
      expect(stack).toContain("'PingFang TC'");
      expect(stack).toContain("'Noto Sans CJK TC'");
      expect(stack!.indexOf("'PingFang TC'")).toBeLessThan(stack!.indexOf("'PingFang SC'"));
    }
    expect(getReaderFontStack('publisher', 'zh-Hant')).toBeNull();
  });

  it('loads only the requested family on demand and caches blob URLs across calls', async () => {
    const { assets, importers } = makeFakeAssets();
    const fetchImpl = vi.fn(
      async (url: string) =>
        new Response(new Uint8Array([119, 79, 70, 50, url.length]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        }),
    );
    let blobCounter = 0;
    const createdBlobs: Blob[] = [];
    const createObjectUrl = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      blobCounter += 1;
      return `blob:https://turnleaf.local/font-${blobCounter}`;
    });

    const loader = createReaderFontLoader({ assets, fetchImpl, createObjectUrl });

    expect(loader.getCachedFontCss('publisher')).toBe('');
    expect(loader.getCachedFontCss('book')).toBeNull();
    expect(await loader.loadFontCss('publisher')).toBe('');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(importers.bookNormal).not.toHaveBeenCalled();

    const [firstBookCss, secondBookCss] = await Promise.all([
      loader.loadFontCss('book'),
      loader.loadFontCss('book'),
    ]);

    expect(firstBookCss).toBe(secondBookCss);
    expect(loader.getCachedFontCss('book')).toBe(firstBookCss);
    expect(firstBookCss).toContain("font-family: 'Literata Variable';");
    expect(firstBookCss).toContain(
      "src: url('blob:https://turnleaf.local/font-1') format('woff2-variations');",
    );
    expect(firstBookCss).toContain(
      "src: url('blob:https://turnleaf.local/font-2') format('woff2-variations');",
    );
    expect(firstBookCss).toContain('unicode-range: U+0000-00FF;');

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(createObjectUrl).toHaveBeenCalledTimes(2);
    expect(createdBlobs.every((blob) => blob.type === 'font/woff2')).toBe(true);
    expect(importers.sans).not.toHaveBeenCalled();
    expect(importers.accessible).not.toHaveBeenCalled();
    expect(importers.dyslexic).not.toHaveBeenCalled();

    // Cached repeat call reuses existing blob URLs without re-fetching.
    const cachedBookCss = await loader.loadFontCss('book');
    expect(cachedBookCss).toBe(firstBookCss);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(createObjectUrl).toHaveBeenCalledTimes(2);
  });

  it('evicts failed or text/* fallback fetches so fallbacks work immediately and retries can recover', async () => {
    const { assets } = makeFakeAssets();
    let mode: '404' | 'html-fallback' | 'ok' = '404';
    const fetchImpl = vi.fn(async () => {
      if (mode === '404') {
        return new Response(null, { status: 404 });
      }
      if (mode === 'html-fallback') {
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const createObjectUrl = vi.fn(() => 'blob:https://turnleaf.local/dyslexic-1');

    const loader = createReaderFontLoader({ assets, fetchImpl, createObjectUrl });

    expect(await loader.loadFontCss('dyslexic')).toBe('');
    expect(loader.getCachedFontCss('dyslexic')).toBeNull();
    expect(createObjectUrl).not.toHaveBeenCalled();

    mode = 'html-fallback';
    expect(await loader.loadFontCss('dyslexic')).toBe('');
    expect(loader.getCachedFontCss('dyslexic')).toBeNull();
    expect(createObjectUrl).not.toHaveBeenCalled();

    mode = 'ok';
    const recoveredCss = await loader.loadFontCss('dyslexic');
    expect(recoveredCss).toContain("font-family: 'OpenDyslexic';");
    expect(recoveredCss).toContain(
      "src: url('blob:https://turnleaf.local/dyslexic-1') format('woff2');",
    );
    expect(loader.getCachedFontCss('dyslexic')).toBe(recoveredCss);
  });

  it('resolves bundled @fontsource WOFF2 package imports for all four presets', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 });
      }),
    );
    let index = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      index += 1;
      return `blob:http://localhost/bundled-${index}`;
    });

    for (const preset of ['book', 'sans', 'accessible', 'dyslexic'] as const) {
      const css = await loadReaderFontCss(preset);
      expect(css).toContain('@font-face');
      expect(css).toContain('blob:http://localhost/bundled-');
      expect(css).toContain(getReaderFontFamilyName(preset)!);
    }

    expect(requestedUrls.some((url) => url.includes('literata'))).toBe(true);
    expect(requestedUrls.some((url) => url.includes('inter'))).toBe(true);
    expect(requestedUrls.some((url) => url.includes('atkinson-hyperlegible'))).toBe(true);
    expect(requestedUrls.some((url) => url.includes('opendyslexic'))).toBe(true);
    expect(requestedUrls.every((url) => url.endsWith('.woff2'))).toBe(true);
  });

  it('aborts in-flight asset fetches when global fetch or URL.createObjectURL changes while loadAssetUrl is pending', async () => {
    let resolveAssetImport!: (mod: { default: string }) => void;
    const { assets } = makeFakeAssets();
    const delayedAssets: Record<BundledReaderFont, readonly FontFaceAsset[]> = {
      ...assets,
      sans: [
        {
          family: 'Inter Variable',
          style: 'normal',
          weight: '100 900',
          format: 'woff2-variations',
          loadAssetUrl: () =>
            new Promise<{ default: string }>((resolve) => {
              resolveAssetImport = resolve;
            }),
        },
      ],
    };

    const firstFetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );
    const secondFetch = vi.fn(async () => {
      throw new Error('Unexpected fetch in subsequent environment');
    });
    vi.stubGlobal('fetch', firstFetch);

    const loader = createReaderFontLoader({ assets: delayedAssets });
    const pendingCss = loader.loadFontCss('sans');

    vi.stubGlobal('fetch', secondFetch);
    resolveAssetImport({ default: '/assets/inter-normal.woff2' });

    expect(await pendingCss).toBe('');
    expect(firstFetch).not.toHaveBeenCalled();
    expect(secondFetch).not.toHaveBeenCalled();
    expect(loader.getCachedFontCss('sans')).toBeNull();
  });

  it('warms asset module URLs without fetching bytes and evicts rejected asset imports for retry', async () => {
    let shouldFailImport = true;
    const flakyImporter = vi.fn(async () => {
      if (shouldFailImport) {
        throw new Error('Transient module load error');
      }
      return { default: '/assets/atkinson-400.woff2' };
    });
    const { assets, importers } = makeFakeAssets();
    const customAssets: Record<BundledReaderFont, readonly FontFaceAsset[]> = {
      ...assets,
      accessible: [
        {
          family: 'Atkinson Hyperlegible',
          style: 'normal',
          weight: '400',
          format: 'woff2',
          loadAssetUrl: flakyImporter,
        },
      ],
    };
    const fetchImpl = vi.fn(
      async () =>
        new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), {
          status: 200,
          headers: { 'content-type': 'font/woff2' },
        }),
    );
    const createObjectUrl = vi.fn(() => 'blob:https://turnleaf.local/warm-font-1');
    const loader = createReaderFontLoader({ assets: customAssets, fetchImpl, createObjectUrl });

    await loader.warmFontAssets('publisher');
    expect(importers.bookNormal).not.toHaveBeenCalled();
    expect(flakyImporter).not.toHaveBeenCalled();

    // Failed dynamic import is evicted so a subsequent warm/load retries cleanly.
    await loader.warmFontAssets('accessible');
    expect(flakyImporter).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(loader.getCachedFontCss('accessible')).toBeNull();

    shouldFailImport = false;
    await loader.warmFontAssets('accessible');
    expect(flakyImporter).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(loader.getCachedFontCss('accessible')).toBeNull();

    const css = await loader.loadFontCss('accessible');
    expect(css).toContain("font-family: 'Atkinson Hyperlegible';");
    expect(flakyImporter).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
  });
});
