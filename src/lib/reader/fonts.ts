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

const OPENDYSLEXIC_SHARED_UNICODE_RANGE_PREFIX =
  'U+0020-007E,U+00A1-0107,U+010A-011B,U+011E-0123,U+0125-012B,U+012E-0133,U+0135-016B,U+016E-017F,U+0181,U+0186-018A,U+018E-0194,U+0196-019A,U+019D,U+01A0-01A1,U+01A4-01A5,U+01A9,U+01AC-01B4,U+01B7,U+01C0-01DF,U+01E4-01E7,U+01E9,U+01EE-01EF,U+01F1-01F5,U+01F8-01F9,U+01FE-01FF,U+0218-021B,U+021F,U+0228-022B,U+0237,U+023D,U+0242-0245,U+024B-024C,U+0250-0276,U+0278-027B,U+027D-027E,U+0280-0284,U+0288-0292,U+0294-0295,U+0298-0299,U+029B-02AD,U+02B0,U+02B2,U+02B7,U+02B9-02BC,U+02C1,U+02C6-02C8,U+02CC,U+02D0-02D1,U+02D8-02DE,U+02E0-02E1,U+02E5-02E9,U+02EC-02ED,U+02F3,U+0300-030C,U+030F,U+0312-0314,U+0318-0320,U+0323-032A,U+032C-032D,U+0330-0332,U+0334,U+0339-033D,U+0342-0344,U+0346-034E,U+035C,U+0361-0362,U+0370-0377,U+037A,U+037E,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03D1,U+03D5-03E1,U+03F7-03F8,U+03FA-03FB,U+0400-045F,U+0462-0463,U+046A-046B,U+0472-0475,U+0486,U+0490-04F9,U+04FC-04FD,U+0510-0513,U+051C-051D,U+0524-0527,U+1D6C-1D76,U+1DC4-1DC9,U+1E03-1E05,U+1E0A-1E0F,U+1E12-1E13,U+1E1E-1E1F,U+1E24-1E25,U+1E2E-1E2F,U+1E36-1E37,U+1E3C-1E41,U+1E44-1E47,U+1E4A-1E4D,U+1E50-1E53,U+1E56-1E57,U+1E5A-1E5B,U+1E60-1E63,U+1E6A-1E71,U+1E7C-1E7D,U+1E80-1E85,U+1E90-1E93,U+1E9E,U+1EA0-1EF9,U+1F00-1F15,U+1F18-1F1D,U+1F20-1F45,U+1F48-1F4D,U+1F50-1F57,U+1F59,U+1F5B,U+1F5D,U+1F5F-1F7D,U+1F80-1FB4,U+1FB6-1FC4,U+1FC6-1FD3,U+1FD6-1FDB,U+1FDD-1FEF,U+1FF2-1FF4,U+1FF6-1FFE,U+2000-200D,U+2010-2027,U+202F-2030,U+2032-203F,U+2042,U+2044,U+2047-2049,U+2052,U+205F,U+2070,U+2074-2079,U+207F-2089,U+208D-208E,U+20A1-20A2,U+20A4,U+20A6-20A9,U+20AB-20AC,U+20AE,U+20B1-20B2,U+20B4-20B5,U+20B8-20BA,U+20BC-20BD,U+2100-2101,U+2103,U+2105-2106,U+2109,U+2113,U+2116,U+211E,U+2121-2122,U+212E,U+213B,U+2153-215E,U+2160-217F,U+2190-2199,U+21D0-21D5,U+2202,U+2205,U+220F,U+2211-2212,U+221A,U+221E,U+222B,U+2248,U+2260,U+2264-2265,U+2549,U+25A0-25A1,U+25AA-25AF,U+25B2-25C5,U+25CA-25CB,U+25CF,U+25D8-25D9,U+25E6,U+25EF,U+25FE,U+2605-2606,U+263A-263C,U+2640,U+2642,U+2660-2667,U+2669-266F,U+2713,U+2720,U+272A,U+273D,U+274F,U+2759,U+2794,U+27A4,U+27B2,U+27E8-27E9,U+2C62,U+2C64,U+2C6D,U+2C72-2C73,U+2E32,U+3000,U+A71B-A71C,U+A78B-A78D,U+A7AA,U+AB53,U+FB01-FB03';

const OPENDYSLEXIC_NORMAL_UNICODE_RANGE = `${OPENDYSLEXIC_SHARED_UNICODE_RANGE_PREFIX},U+FB06`;
const OPENDYSLEXIC_ITALIC_UNICODE_RANGE = `${OPENDYSLEXIC_SHARED_UNICODE_RANGE_PREFIX},U+FB05-FB06`;

const READER_FONT_FAMILIES: Readonly<Record<ReaderFontFamily, string | null>> = {
  book: 'Literata Variable',
  sans: 'Inter Variable',
  accessible: 'Atkinson Hyperlegible',
  dyslexic: 'OpenDyslexic',
  publisher: null,
};

interface BundledFontStackParts {
  readonly primary: string;
  readonly latinFallback: string;
  readonly simplifiedChinese: string;
  readonly traditionalChinese: string;
  readonly japanese: string;
  readonly devanagari: string;
  readonly arabic: string;
  readonly generic: 'serif' | 'sans-serif';
}

type FontLanguagePriority = 'zh-Hans' | 'zh-Hant' | 'ja' | 'hi' | 'default';

const SERIF_DEVANAGARI_FALLBACK =
  "'Noto Serif Devanagari', 'ITF Devanagari', 'Devanagari MT', 'Nirmala UI'";
const SANS_DEVANAGARI_FALLBACK =
  "'Noto Sans Devanagari', 'Kohinoor Devanagari', 'Devanagari Sangam MN', 'Nirmala UI'";

const BUNDLED_FONT_STACK_PARTS: Readonly<Record<BundledReaderFont, BundledFontStackParts>> = {
  book: {
    primary: "'Literata Variable'",
    latinFallback: "'Iowan Old Style', Georgia",
    simplifiedChinese: "'Songti SC', 'Noto Serif CJK SC'",
    traditionalChinese: "'Songti TC', 'Noto Serif CJK TC'",
    japanese: "'Hiragino Mincho ProN', 'Yu Mincho', 'Noto Serif CJK JP'",
    devanagari: SERIF_DEVANAGARI_FALLBACK,
    arabic: "'Noto Naskh Arabic', 'Geeza Pro'",
    generic: 'serif',
  },
  sans: {
    primary: "'Inter Variable'",
    latinFallback: "'Avenir Next', 'Segoe UI'",
    simplifiedChinese: "'PingFang SC', 'Noto Sans CJK SC'",
    traditionalChinese: "'PingFang TC', 'Noto Sans CJK TC'",
    japanese: "'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Noto Sans CJK JP'",
    devanagari: SANS_DEVANAGARI_FALLBACK,
    arabic: "'Noto Sans Arabic', Tahoma",
    generic: 'sans-serif',
  },
  accessible: {
    primary: "'Atkinson Hyperlegible'",
    latinFallback: 'Verdana',
    simplifiedChinese: "'PingFang SC', 'Noto Sans CJK SC'",
    traditionalChinese: "'PingFang TC', 'Noto Sans CJK TC'",
    japanese: "'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP'",
    devanagari: SANS_DEVANAGARI_FALLBACK,
    arabic: "'Noto Sans Arabic', Tahoma",
    generic: 'sans-serif',
  },
  dyslexic: {
    primary: "'OpenDyslexic', 'Atkinson Hyperlegible'",
    latinFallback: 'Verdana',
    simplifiedChinese: "'PingFang SC', 'Noto Sans CJK SC'",
    traditionalChinese: "'PingFang TC', 'Noto Sans CJK TC'",
    japanese: "'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP'",
    devanagari: SANS_DEVANAGARI_FALLBACK,
    arabic: "'Noto Sans Arabic', Tahoma",
    generic: 'sans-serif',
  },
};

const DEVANAGARI_PRIMARY_SUBTAGS = new Set([
  'hi',
  'hin',
  'mr',
  'mar',
  'ne',
  'nep',
  'sa',
  'san',
  'kok',
  'mai',
  'bho',
]);

const CHINESE_PRIMARY_SUBTAGS = new Set(['zh', 'zho', 'chi', 'cmn', 'wuu', 'nan', 'hak', 'yue']);
const TRADITIONAL_CHINESE_REGIONS = new Set(['tw', 'hk', 'mo']);
const JAPANESE_SCRIPT_SUBTAGS = new Set(['jpan', 'hrkt', 'hira', 'kana']);

function resolveFontLanguagePriority(language?: string | null): FontLanguagePriority {
  if (typeof language !== 'string') return 'default';
  const normalized = language.trim().toLowerCase().replaceAll('_', '-');
  if (!normalized) return 'default';
  const subtags = normalized.split('-').filter(Boolean);
  const primary = subtags[0] ?? '';
  const rest = subtags.slice(1);

  for (const subtag of rest) {
    if (subtag === 'x') break;
    if (subtag === 'deva') return 'hi';
    if (JAPANESE_SCRIPT_SUBTAGS.has(subtag)) return 'ja';
    if (subtag === 'hant') return 'zh-Hant';
    if (subtag === 'hans') return 'zh-Hans';
  }

  if (DEVANAGARI_PRIMARY_SUBTAGS.has(primary)) return 'hi';
  if (primary === 'ja' || primary === 'jpn') return 'ja';
  if (CHINESE_PRIMARY_SUBTAGS.has(primary)) {
    if (primary === 'yue' || rest.some((subtag) => TRADITIONAL_CHINESE_REGIONS.has(subtag))) {
      return 'zh-Hant';
    }
    return 'zh-Hans';
  }
  return 'default';
}

function buildBundledFontStack(preset: BundledReaderFont, priority: FontLanguagePriority): string {
  const parts = BUNDLED_FONT_STACK_PARTS[preset];
  const cjkOrder =
    priority === 'ja'
      ? [parts.japanese, parts.simplifiedChinese, parts.traditionalChinese]
      : priority === 'zh-Hant'
        ? [parts.traditionalChinese, parts.simplifiedChinese, parts.japanese]
        : [parts.simplifiedChinese, parts.traditionalChinese, parts.japanese];

  if (priority === 'hi') {
    return [
      parts.primary,
      parts.devanagari,
      parts.latinFallback,
      ...cjkOrder,
      parts.arabic,
      parts.generic,
    ].join(', ');
  }

  return [
    parts.primary,
    parts.latinFallback,
    ...cjkOrder,
    parts.devanagari,
    parts.arabic,
    parts.generic,
  ].join(', ');
}

const ATKINSON_LATIN_EXT_FONT_ASSETS = {
  normal400: {
    family: 'Atkinson Hyperlegible',
    style: 'normal',
    weight: '400',
    format: 'woff2',
    unicodeRange: LATIN_EXT_UNICODE_RANGE,
    loadAssetUrl: () =>
      import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-400-normal.woff2'),
  },
  italic400: {
    family: 'Atkinson Hyperlegible',
    style: 'italic',
    weight: '400',
    format: 'woff2',
    unicodeRange: LATIN_EXT_UNICODE_RANGE,
    loadAssetUrl: () =>
      import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-400-italic.woff2'),
  },
  normal700: {
    family: 'Atkinson Hyperlegible',
    style: 'normal',
    weight: '700',
    format: 'woff2',
    unicodeRange: LATIN_EXT_UNICODE_RANGE,
    loadAssetUrl: () =>
      import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-700-normal.woff2'),
  },
  italic700: {
    family: 'Atkinson Hyperlegible',
    style: 'italic',
    weight: '700',
    format: 'woff2',
    unicodeRange: LATIN_EXT_UNICODE_RANGE,
    loadAssetUrl: () =>
      import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-ext-700-italic.woff2'),
  },
} as const satisfies Record<string, FontFaceAsset>;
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
    ATKINSON_LATIN_EXT_FONT_ASSETS.normal400,
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-400-normal.woff2'),
    },
    ATKINSON_LATIN_EXT_FONT_ASSETS.italic400,
    {
      family: 'Atkinson Hyperlegible',
      style: 'italic',
      weight: '400',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-400-italic.woff2'),
    },
    ATKINSON_LATIN_EXT_FONT_ASSETS.normal700,
    {
      family: 'Atkinson Hyperlegible',
      style: 'normal',
      weight: '700',
      format: 'woff2',
      unicodeRange: LATIN_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/atkinson-hyperlegible/files/atkinson-hyperlegible-latin-700-normal.woff2'),
    },
    ATKINSON_LATIN_EXT_FONT_ASSETS.italic700,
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
      unicodeRange: OPENDYSLEXIC_NORMAL_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-400-normal.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'italic',
      weight: '400',
      format: 'woff2',
      unicodeRange: OPENDYSLEXIC_ITALIC_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-400-italic.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'normal',
      weight: '700',
      format: 'woff2',
      unicodeRange: OPENDYSLEXIC_NORMAL_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-700-normal.woff2'),
    },
    {
      family: 'OpenDyslexic',
      style: 'italic',
      weight: '700',
      format: 'woff2',
      unicodeRange: OPENDYSLEXIC_ITALIC_UNICODE_RANGE,
      loadAssetUrl: () =>
        import('@fontsource/opendyslexic/files/opendyslexic-latin-700-italic.woff2'),
    },
    ATKINSON_LATIN_EXT_FONT_ASSETS.normal400,
    ATKINSON_LATIN_EXT_FONT_ASSETS.italic400,
    ATKINSON_LATIN_EXT_FONT_ASSETS.normal700,
    ATKINSON_LATIN_EXT_FONT_ASSETS.italic700,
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
  language?: string | null,
): string | null {
  if (preset === 'publisher') return null;
  const effectiveLanguage =
    language ?? (typeof document !== 'undefined' ? document.documentElement.lang : undefined);
  return buildBundledFontStack(preset, resolveFontLanguagePriority(effectiveLanguage));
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
