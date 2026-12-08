import type { ReaderFontFamily } from './appearance';

export type BundledReaderFont = Exclude<ReaderFontFamily, 'publisher'>;

export interface FontFaceAsset {
  readonly family: string;
  readonly style: 'normal' | 'italic';
  readonly weight: string;
  readonly format: 'woff2' | 'woff2-variations';
  readonly unicodeRange?: string;
  readonly loadAssetUrl: () => Promise<{ default: string }>;
}

export interface ReaderFontLoaderOptions {
  assets?: Readonly<Record<BundledReaderFont, readonly FontFaceAsset[]>> | undefined;
  fetchImpl?: ((input: string) => Promise<Response>) | undefined;
  createObjectUrl?: ((blob: Blob) => string) | undefined;
}

export interface ReaderFontLoader {
  loadFontCss(preset: ReaderFontFamily): Promise<string>;
  getCachedFontCss(preset: ReaderFontFamily): string | null;
  warmFontAssets(preset: ReaderFontFamily): Promise<void>;
}

const LATIN_UNICODE_RANGE =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';

const LATIN_EXT_UNICODE_RANGE =
  'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF';

const READER_FONT_FAMILIES: Readonly<Record<ReaderFontFamily, string | null>> = {
  book: 'Literata Variable',
  sans: 'Inter Variable',
  accessible: 'Atkinson Hyperlegible',
  dyslexic: 'OpenDyslexic',
  publisher: null,
};

const READER_FONT_STACKS: Readonly<Record<ReaderFontFamily, string | null>> = {
  book: "'Literata Variable', 'Iowan Old Style', Georgia, 'Hiragino Mincho ProN', 'Yu Mincho', 'Noto Serif CJK JP', 'Songti SC', 'Noto Serif CJK SC', 'Noto Naskh Arabic', 'Geeza Pro', serif",
  sans: "'Inter Variable', 'Avenir Next', 'Segoe UI', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  accessible:
    "'Atkinson Hyperlegible', Verdana, 'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  dyslexic:
    "'OpenDyslexic', Verdana, 'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  publisher: null,
};

const ZH_HANT_READER_FONT_STACKS: Readonly<Record<ReaderFontFamily, string | null>> = {
  book: "'Literata Variable', 'Iowan Old Style', Georgia, 'Songti TC', 'Noto Serif CJK TC', 'Hiragino Mincho ProN', 'Yu Mincho', 'Noto Serif CJK JP', 'Songti SC', 'Noto Serif CJK SC', 'Noto Naskh Arabic', 'Geeza Pro', serif",
  sans: "'Inter Variable', 'Avenir Next', 'Segoe UI', 'PingFang TC', 'Noto Sans CJK TC', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  accessible:
    "'Atkinson Hyperlegible', Verdana, 'PingFang TC', 'Noto Sans CJK TC', 'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  dyslexic:
    "'OpenDyslexic', Verdana, 'PingFang TC', 'Noto Sans CJK TC', 'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans Arabic', Tahoma, sans-serif",
  publisher: null,
};

function isTraditionalChineseLocale(locale: string | null | undefined): boolean {
  if (!locale) return false;
  const tag = locale.trim().toLowerCase().replaceAll('_', '-');
  return (
    tag === 'zh-hant' ||
    tag.startsWith('zh-hant-') ||
    tag === 'zh-tw' ||
    tag.startsWith('zh-tw-') ||
    tag === 'zh-hk' ||
    tag.startsWith('zh-hk-') ||
    tag === 'zh-mo' ||
    tag.startsWith('zh-mo-')
  );
}

const defaultFontAssets: Readonly<Record<BundledReaderFont, readonly FontFaceAsset[]>> = {
  book: [
    {
      family: 'Literata Variable',
      style: 'normal',
      weight: '200 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/literata/files/literata-latin-ext-wght-normal.woff2'),
    },
    {
      family: 'Literata Variable',
      style: 'normal',
      weight: '200 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/literata/files/literata-latin-wght-normal.woff2'),
    },
    {
      family: 'Literata Variable',
      style: 'italic',
      weight: '200 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/literata/files/literata-latin-ext-wght-italic.woff2'),
    },
    {
      family: 'Literata Variable',
      style: 'italic',
      weight: '200 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/literata/files/literata-latin-wght-italic.woff2'),
    },
  ],
  sans: [
    {
      family: 'Inter Variable',
      style: 'normal',
      weight: '100 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2'),
    },
    {
      family: 'Inter Variable',
      style: 'normal',
      weight: '100 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () => import('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'),
    },
    {
      family: 'Inter Variable',
      style: 'italic',
      weight: '100 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource-variable/inter/files/inter-latin-ext-wght-italic.woff2'),
    },
    {
      family: 'Inter Variable',
      style: 'italic',
      weight: '100 900',
      format: 'woff2-variations',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () => import('@fontsource-variable/inter/files/inter-latin-wght-italic.woff2'),
    },
  ],
  accessible: [
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-400-normal.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-400-normal.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'italic',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-400-italic.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'italic',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-400-italic.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '700',
      format: 'woff2',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-700-normal.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '700',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-700-normal.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'italic',
      weight: '700',
      format: 'woff2',
      unicodeRange: LATIN_EXT_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-700-italic.woff2'),
    },
    {
      family: 'Atkinson Hyperlegible',
      style: 'italic',
      weight: '700',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-700-italic.woff2'),
    },
  ],
  dyslexic: [
    {
      family: 'OpenDyslexic',
      style: 'normal',
      weight: '400',
      format: 'woff2',
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-400-normal.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'italic',
      weight: '400',
      format: 'woff2',
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-400-italic.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'normal',
      weight: '700',
      format: 'woff2',
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-700-normal.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'italic',
      weight: '700',
      format: 'woff2',
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-700-italic.woff2'),
    },
  ],
};

function buildFontFaceRule(face: FontFaceAsset, blobUrl: string): string {
  const lines = [
    '@font-face {',
    `  font-family: '${face.family}';`,
    `  font-style: ${face.style};`,
    '  font-display: swap;',
    `  font-weight: ${face.weight};`,
    `  src: url('${blobUrl}') format('${face.format}');`,
  ];
  if (face.unicodeRange) {
    lines.push(`  unicode-range: ${face.unicodeRange};`);
  }
  lines.push('}');
  return lines.join('\n');
}

export function getReaderFontFamilyName(preset: ReaderFontFamily): string | null {
  return READER_FONT_FAMILIES[preset];
}

export function getReaderFontStack(
  preset: ReaderFontFamily,
  locale?: string | null,
): string | null {
  const effectiveLocale =
    locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : undefined);
  return isTraditionalChineseLocale(effectiveLocale)
    ? ZH_HANT_READER_FONT_STACKS[preset]
    : READER_FONT_STACKS[preset];
}

export function createReaderFontLoader(options: ReaderFontLoaderOptions = {}): ReaderFontLoader {
  const assetMap = options.assets ?? defaultFontAssets;
  const assetUrlCache = new Map<FontFaceAsset, Promise<string | null>>();
  const blobUrlCache = new Map<string, Promise<string | null>>();
  const resolvedCssCache = new Map<BundledReaderFont, string>();
  let lastFetchRef: unknown = undefined;
  let lastObjectUrlRef: unknown = undefined;
  let envGeneration = 0;

  async function resolveAssetUrl(face: FontFaceAsset): Promise<string | null> {
    const existing = assetUrlCache.get(face);
    if (existing) return existing;

    const request = face
      .loadAssetUrl()
      .then((mod) => (typeof mod?.default === 'string' && mod.default ? mod.default : null))
      .catch(() => null);

    assetUrlCache.set(face, request);
    const resolved = await request;
    if (resolved === null && assetUrlCache.get(face) === request) {
      assetUrlCache.delete(face);
    }
    return resolved;
  }

  function syncEnvironmentCache(): {
    doFetch: ((input: string) => Promise<Response>) | null;
    toObjectUrl: ((blob: Blob) => string) | null;
    generation: number;
  } {
    const rawFetch =
      options.fetchImpl ?? (typeof fetch === 'function' ? (input: string) => fetch(input) : null);
    const fetchIdentity = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
    const rawObjectUrl =
      options.createObjectUrl ??
      (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? (blob: Blob) => URL.createObjectURL(blob)
        : null);
    const objectUrlIdentity =
      options.createObjectUrl ??
      (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL
        : null);

    if (
      (lastFetchRef !== undefined && lastFetchRef !== fetchIdentity) ||
      (lastObjectUrlRef !== undefined && lastObjectUrlRef !== objectUrlIdentity)
    ) {
      envGeneration += 1;
      blobUrlCache.clear();
      resolvedCssCache.clear();
    }
    lastFetchRef = fetchIdentity;
    lastObjectUrlRef = objectUrlIdentity;

    return { doFetch: rawFetch, toObjectUrl: rawObjectUrl, generation: envGeneration };
  }

  async function resolveBlobUrl(
    assetUrl: string,
    expectedGeneration: number,
  ): Promise<string | null> {
    if (!assetUrl) return null;
    const { doFetch, toObjectUrl, generation } = syncEnvironmentCache();
    if (generation !== expectedGeneration || !doFetch || !toObjectUrl) return null;

    const existing = blobUrlCache.get(assetUrl);
    if (existing) return existing;

    const request = doFetch(assetUrl)
      .then(async (response) => {
        if (!response.ok) return null;
        const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
        if (contentType.startsWith('text/')) return null;
        const source = typeof response.clone === 'function' ? response.clone() : response;
        const bytes = await source.arrayBuffer();
        if (bytes.byteLength === 0) return null;
        if (syncEnvironmentCache().generation !== expectedGeneration) return null;
        const url = toObjectUrl(new Blob([bytes], { type: 'font/woff2' }));
        return url.startsWith('blob:') ? url : null;
      })
      .catch(() => null);

    blobUrlCache.set(assetUrl, request);
    const resolved = await request;
    if (resolved === null && blobUrlCache.get(assetUrl) === request) {
      blobUrlCache.delete(assetUrl);
    }
    return resolved;
  }

  return {
    getCachedFontCss(preset: ReaderFontFamily): string | null {
      if (preset === 'publisher') return '';
      syncEnvironmentCache();
      return resolvedCssCache.get(preset) ?? null;
    },

    async warmFontAssets(preset: ReaderFontFamily): Promise<void> {
      if (preset === 'publisher') return;
      await Promise.all(assetMap[preset].map((face) => resolveAssetUrl(face)));
    },

    async loadFontCss(preset: ReaderFontFamily): Promise<string> {
      if (preset === 'publisher') return '';
      const { generation } = syncEnvironmentCache();
      const cached = resolvedCssCache.get(preset);
      if (cached !== undefined) return cached;

      const faces = assetMap[preset];
      const rules = await Promise.all(
        faces.map(async (face) => {
          const assetUrl = await resolveAssetUrl(face);
          if (!assetUrl) return null;
          const blobUrl = await resolveBlobUrl(assetUrl, generation);
          return blobUrl ? buildFontFaceRule(face, blobUrl) : null;
        }),
      );
      if (syncEnvironmentCache().generation !== generation) return '';
      const validRules = rules.filter((rule): rule is string => rule !== null);
      const css = validRules.join('\n\n');
      if (validRules.length === faces.length && css) {
        resolvedCssCache.set(preset, css);
      }
      return css;
    },
  };
}

const defaultReaderFontLoader = createReaderFontLoader();

export function getCachedReaderFontCss(preset: ReaderFontFamily): string | null {
  return defaultReaderFontLoader.getCachedFontCss(preset);
}

export function warmReaderFontAssets(preset: ReaderFontFamily): Promise<void> {
  return defaultReaderFontLoader.warmFontAssets(preset);
}

export function loadReaderFontCss(preset: ReaderFontFamily): Promise<string> {
  return defaultReaderFontLoader.loadFontCss(preset);
}
