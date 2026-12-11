import { clampByte, formatHexColor, parseCssColor, type RgbColor } from '../themes/color';
import type { ReadingColorScheme, ResolvedReadingMode } from './appearance';

export { formatHexColor, parseCssColor, type RgbColor };

export interface HighlightSvgStyles {
  fill: string;
  'fill-opacity': string;
  stroke: string;
  'stroke-opacity': string;
  'stroke-width': string;
  'mix-blend-mode': string;
}

export interface ResolvedReaderPalette {
  background: string;
  text: string;
  link: string;
  border: string;
  selection: string;
  focusOuter: string;
  focusInner: string;
  calloutTint: string | null;
  highlight: HighlightSvgStyles;
  searchHighlight: HighlightSvgStyles;
}

type ModeFallbackColors = {
  background: RgbColor;
  text: RgbColor;
  link: RgbColor;
  accent: RgbColor;
  selection: RgbColor;
};

const FALLBACK_COLORS: Record<ReadingColorScheme, ModeFallbackColors> = {
  light: {
    background: [255, 255, 255],
    text: [17, 24, 39],
    link: [29, 78, 216],
    accent: [180, 83, 9],
    selection: [191, 219, 254],
  },
  dark: {
    background: [9, 9, 11],
    text: [244, 244, 245],
    link: [147, 197, 253],
    accent: [251, 191, 36],
    selection: [30, 58, 138],
  },
};

const EINK_FALLBACK_COLORS: Record<ReadingColorScheme, ModeFallbackColors> = {
  light: {
    background: [255, 255, 255],
    text: [0, 0, 0],
    link: [51, 51, 51],
    accent: [82, 82, 82],
    selection: [209, 209, 209],
  },
  dark: {
    background: [0, 0, 0],
    text: [255, 255, 255],
    link: [186, 186, 186],
    accent: [163, 163, 163],
    selection: [59, 59, 59],
  },
};

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function srgbByteToLinear(byte: number): number {
  const c = clampUnit(byte / 255);
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const CSS_ALPHA_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function parseAlphaToken(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 1;
  if (trimmed === 'none') return 0;
  const isPercent = trimmed.endsWith('%');
  const numericPart = isPercent ? trimmed.slice(0, -1) : trimmed;
  if (!CSS_ALPHA_NUMBER_PATTERN.test(numericPart)) return null;
  const numeric = Number(numericPart);
  if (!Number.isFinite(numeric)) return null;
  return clampUnit(isPercent ? numeric / 100 : numeric);
}

export function parseCssColorWithAlpha(value: string): { rgb: RgbColor; alpha: number } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'transparent') {
    return { rgb: [0, 0, 0], alpha: 0 };
  }

  const hexMatch = trimmed.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    const rgb = parseCssColor(trimmed);
    if (!rgb) return null;
    if (hex.length === 4) {
      return { rgb, alpha: clampUnit(Number.parseInt(`${hex[3]}${hex[3]}`, 16) / 255) };
    }
    if (hex.length === 8) {
      return { rgb, alpha: clampUnit(Number.parseInt(hex.slice(6, 8), 16) / 255) };
    }
    return { rgb, alpha: 1 };
  }

  const rgb = parseCssColor(trimmed);
  if (!rgb) return null;

  const fnMatch = trimmed.match(/^([a-z]+)\((.+)\)$/i);
  if (!fnMatch?.[1] || !fnMatch[2]) {
    return { rgb, alpha: 1 };
  }
  const fn = fnMatch[1].toLowerCase();
  const inner = fnMatch[2].trim();
  const slashIndex = inner.indexOf('/');
  if (slashIndex >= 0) {
    const alpha = parseAlphaToken(inner.slice(slashIndex + 1));
    return alpha === null ? null : { rgb, alpha };
  }
  const parts = inner.split(/[\s,]+/).filter(Boolean);
  const expectedChannels = fn === 'color' ? 4 : 3;
  if (parts.length > expectedChannels) {
    const alpha = parseAlphaToken(parts[expectedChannels]);
    return alpha === null ? null : { rgb, alpha };
  }
  return { rgb, alpha: 1 };
}

export function relativeLuminance([r, g, b]: RgbColor): number {
  return 0.2126 * srgbByteToLinear(r) + 0.7152 * srgbByteToLinear(g) + 0.0722 * srgbByteToLinear(b);
}

export function contrastRatio(first: RgbColor, second: RgbColor): number {
  const l1 = relativeLuminance(first);
  const l2 = relativeLuminance(second);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function blendRgb(foreground: RgbColor, background: RgbColor, alpha: number): RgbColor {
  const weight = clampUnit(alpha);
  return [
    clampByte(weight * foreground[0] + (1 - weight) * background[0]),
    clampByte(weight * foreground[1] + (1 - weight) * background[1]),
    clampByte(weight * foreground[2] + (1 - weight) * background[2]),
  ];
}

export function clampRgbContrast(
  foreground: RgbColor,
  background: RgbColor,
  minRatio: number,
): RgbColor {
  if (contrastRatio(foreground, background) >= minRatio) return foreground;
  const target: RgbColor = relativeLuminance(background) > 0.179 ? [0, 0, 0] : [255, 255, 255];
  let low = 0;
  let high = 1;
  let best: RgbColor = target;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    const candidate = blendRgb(target, foreground, mid);
    if (contrastRatio(candidate, background) >= minRatio) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

function readTokenColor(
  getPropertyValue: (token: string) => string,
  token: string,
  fallback: RgbColor,
): RgbColor {
  let raw = getPropertyValue(token).trim();
  for (let depth = 0; depth < 5 && raw.startsWith('var('); depth += 1) {
    const inner = raw.slice(4, -1).split(',')[0]?.trim() ?? '';
    if (!inner) break;
    raw = getPropertyValue(inner).trim();
  }
  return parseCssColor(raw) ?? fallback;
}

const LIGHT_TINT_CORNERS: readonly RgbColor[] = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 0],
  [255, 0, 255],
  [0, 255, 255],
];

export const LIGHT_PUBLISHER_MAX_TINT_ALPHA = 0.14;

function buildLightTintedSurfaces(
  base: RgbColor,
  alpha = LIGHT_PUBLISHER_MAX_TINT_ALPHA,
): RgbColor[] {
  return LIGHT_TINT_CORNERS.map((corner) => blendRgb(corner, base, alpha));
}

function clampLightHighlightFill(accent: RgbColor, background: RgbColor): RgbColor {
  const tintBackgrounds = buildLightTintedSurfaces(background);
  const satisfies = (candidate: RgbColor): boolean =>
    contrastRatio(candidate, background) >= 3.5 &&
    LIGHT_TINT_CORNERS.every(
      (corner, index) =>
        contrastRatio(candidate, tintBackgrounds[index]!) >= 3.2 &&
        contrastRatio(
          blendRgb(corner, candidate, LIGHT_PUBLISHER_MAX_TINT_ALPHA),
          tintBackgrounds[index]!,
        ) >= 3.05,
    );
  if (satisfies(accent)) return accent;
  const target: RgbColor = [0, 0, 0];
  let low = 0;
  let high = 1;
  let best: RgbColor = target;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    const candidate = blendRgb(target, accent, mid);
    if (satisfies(candidate)) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

function clampLightHighlightStroke(
  accent: RgbColor,
  background: RgbColor,
  compositedPage: RgbColor,
  tintBackgrounds: readonly RgbColor[],
  tintCompositedPages: readonly RgbColor[],
): RgbColor {
  const satisfies = (candidate: RgbColor): boolean =>
    contrastRatio(candidate, background) >= 4.6 &&
    contrastRatio(candidate, compositedPage) >= 3.2 &&
    LIGHT_TINT_CORNERS.every((corner, index) => {
      const tintedStroke = blendRgb(corner, candidate, LIGHT_PUBLISHER_MAX_TINT_ALPHA);
      return (
        contrastRatio(tintedStroke, tintBackgrounds[index]!) >= 3.08 &&
        contrastRatio(tintedStroke, tintCompositedPages[index]!) >= 3.08
      );
    });
  if (satisfies(accent)) return accent;
  const target: RgbColor = [0, 0, 0];
  let low = 0;
  let high = 1;
  let best: RgbColor = target;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    const candidate = blendRgb(target, accent, mid);
    if (satisfies(candidate)) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

interface HighlightMetrics {
  fill: RgbColor;
  stroke: RgbColor;
  fillOpacity: number;
}

function resolveHighlightMetrics(
  background: RgbColor,
  text: RgbColor,
  accent: RgbColor,
): HighlightMetrics {
  const isLight = relativeLuminance(background) > 0.179;
  if (!isLight) {
    const stroke = clampRgbContrast(accent, background, 4.6);
    const fill = clampRgbContrast(accent, background, 3.5);
    let chosenOpacity = 0.12;
    for (
      let candidate = 0.2;
      candidate >= 0.1;
      candidate = Math.round((candidate - 0.02) * 100) / 100
    ) {
      const compositedPage = blendRgb(fill, background, candidate);
      const compositedText = blendRgb(fill, text, candidate);
      if (
        contrastRatio(compositedText, compositedPage) >= 4.6 &&
        contrastRatio(text, compositedPage) >= 4.6 &&
        contrastRatio(stroke, compositedPage) >= 3.2
      ) {
        chosenOpacity = candidate;
        break;
      }
    }
    return { fill, stroke, fillOpacity: chosenOpacity };
  }

  const tintBackgrounds = buildLightTintedSurfaces(background);
  const fill = clampLightHighlightFill(accent, background);
  const clampedText = clampRgbContrastAgainstSurfaces(text, [background, ...tintBackgrounds], 4.6);
  let chosenOpacity = 0.12;
  let stroke = clampLightHighlightStroke(
    accent,
    background,
    blendRgb(fill, background, chosenOpacity),
    tintBackgrounds,
    buildLightTintedSurfaces(blendRgb(fill, background, chosenOpacity)),
  );
  for (
    let candidate = 0.2;
    candidate >= 0.1;
    candidate = Math.round((candidate - 0.02) * 100) / 100
  ) {
    const compositedPage = blendRgb(fill, background, candidate);
    const tintCompositedPages = buildLightTintedSurfaces(compositedPage);
    const candidateStroke = clampLightHighlightStroke(
      accent,
      background,
      compositedPage,
      tintBackgrounds,
      tintCompositedPages,
    );
    const effectiveText = clampRgbContrastAgainstSurfaces(
      clampedText,
      [background, compositedPage, ...tintBackgrounds, ...tintCompositedPages],
      4.6,
    );
    const compositedText = blendRgb(fill, text, candidate);
    const compositedEffectiveText = blendRgb(fill, effectiveText, candidate);
    if (
      contrastRatio(compositedText, compositedPage) >= 4.6 &&
      contrastRatio(text, compositedPage) >= 4.6 &&
      contrastRatio(compositedEffectiveText, compositedPage) >= 4.6 &&
      contrastRatio(candidateStroke, compositedPage) >= 3.2 &&
      LIGHT_TINT_CORNERS.every((corner, index) => {
        const tintedStroke = blendRgb(corner, candidateStroke, LIGHT_PUBLISHER_MAX_TINT_ALPHA);
        return (
          contrastRatio(tintedStroke, tintBackgrounds[index]!) >= 3.05 &&
          contrastRatio(tintedStroke, tintCompositedPages[index]!) >= 3.05
        );
      })
    ) {
      chosenOpacity = candidate;
      stroke = candidateStroke;
      break;
    }
  }
  return { fill, stroke, fillOpacity: chosenOpacity };
}

function formatHighlightSvgStyles({
  fill,
  stroke,
  fillOpacity,
}: HighlightMetrics): HighlightSvgStyles {
  return {
    fill: formatHexColor(fill),
    'fill-opacity': fillOpacity.toFixed(2),
    stroke: formatHexColor(stroke),
    'stroke-opacity': '1',
    'stroke-width': '1.5',
    'mix-blend-mode': 'normal',
  };
}

export function computeHighlightSvgStyles(
  background: RgbColor,
  text: RgbColor,
  accent: RgbColor,
): HighlightSvgStyles {
  return formatHighlightSvgStyles(resolveHighlightMetrics(background, text, accent));
}

export function clampRgbContrastAgainstSurfaces(
  foreground: RgbColor,
  surfaces: readonly RgbColor[],
  minRatio: number,
): RgbColor {
  if (surfaces.every((bg) => contrastRatio(foreground, bg) >= minRatio)) return foreground;
  const primaryBg = surfaces[0] ?? [255, 255, 255];
  const target: RgbColor = relativeLuminance(primaryBg) > 0.179 ? [0, 0, 0] : [255, 255, 255];
  let low = 0;
  let high = 1;
  let best: RgbColor = target;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    const candidate = blendRgb(target, foreground, mid);
    if (surfaces.every((bg) => contrastRatio(candidate, bg) >= minRatio)) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

export function unmixTranslucentSurfaceTint(
  authorBackground: RgbColor,
  pageBackground: RgbColor,
  maxAlpha = LIGHT_PUBLISHER_MAX_TINT_ALPHA,
  authorAlpha = 1,
): {
  css: string;
  rgb: RgbColor;
  alpha: number;
} {
  const cappedMax = clampUnit(maxAlpha);
  const inputAlpha = clampUnit(authorAlpha);
  const sanitizedPage: RgbColor = [
    clampByte(pageBackground[0]),
    clampByte(pageBackground[1]),
    clampByte(pageBackground[2]),
  ];
  if (cappedMax <= 0 || inputAlpha <= 0) {
    return {
      css: `rgba(${sanitizedPage[0]}, ${sanitizedPage[1]}, ${sanitizedPage[2]}, 0)`,
      rgb: sanitizedPage,
      alpha: 0,
    };
  }

  const deltas: [number, number, number] = [
    inputAlpha * (clampByte(authorBackground[0]) - sanitizedPage[0]),
    inputAlpha * (clampByte(authorBackground[1]) - sanitizedPage[1]),
    inputAlpha * (clampByte(authorBackground[2]) - sanitizedPage[2]),
  ];

  let requiredAlpha = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    const delta = deltas[channel]!;
    const base = sanitizedPage[channel]!;
    if (delta > 0.5) {
      const headroom = 255 - base;
      requiredAlpha = Math.max(requiredAlpha, headroom > 0 ? delta / headroom : 1);
    } else if (delta < -0.5) {
      requiredAlpha = Math.max(requiredAlpha, base > 0 ? -delta / base : 1);
    }
  }

  if (requiredAlpha <= 1e-6) {
    return {
      css: `rgba(${sanitizedPage[0]}, ${sanitizedPage[1]}, ${sanitizedPage[2]}, 0)`,
      rgb: sanitizedPage,
      alpha: 0,
    };
  }

  const unmixedRgb: RgbColor = [
    clampByte(sanitizedPage[0] + deltas[0] / requiredAlpha),
    clampByte(sanitizedPage[1] + deltas[1] / requiredAlpha),
    clampByte(sanitizedPage[2] + deltas[2] / requiredAlpha),
  ];
  const rawBoundedAlpha = Math.min(cappedMax, clampUnit(requiredAlpha));
  const alpha = Math.min(cappedMax, Math.max(0.001, Math.round(rawBoundedAlpha * 1000) / 1000));
  return {
    css: `rgba(${unmixedRgb[0]}, ${unmixedRgb[1]}, ${unmixedRgb[2]}, ${Number(alpha.toFixed(3))})`,
    rgb: unmixedRgb,
    alpha: Number(alpha.toFixed(3)),
  };
}

export function resolveDarkCalloutTint(background: RgbColor): {
  css: string;
  rgb: RgbColor;
  alpha: number;
} {
  if (relativeLuminance(background) > 0.06) {
    return { css: 'rgba(0, 0, 0, 0.16)', rgb: [0, 0, 0], alpha: 0.16 };
  }
  return { css: 'rgba(255, 255, 255, 0.05)', rgb: [255, 255, 255], alpha: 0.05 };
}

export function computeSearchHighlightSvgStyles(
  background: RgbColor,
  text: RgbColor,
  link: RgbColor,
  accent: RgbColor,
  calloutOverlay?: { rgb: RgbColor; alpha: number } | null,
): HighlightSvgStyles {
  const stroke = clampRgbContrast(accent, background, 4.6);
  const fill = clampRgbContrast(accent, background, 3.5);
  let chosenOpacity = 0.06;
  for (
    let candidate = 0.24;
    candidate >= 0.06;
    candidate = Math.round((candidate - 0.02) * 100) / 100
  ) {
    const compositedPage = blendRgb(fill, background, candidate);
    const compositedText = blendRgb(fill, text, candidate);
    const calloutSurface = calloutOverlay
      ? blendRgb(calloutOverlay.rgb, compositedPage, calloutOverlay.alpha)
      : null;
    const calloutPasses =
      !calloutSurface ||
      (contrastRatio(text, calloutSurface) >= 4.55 && contrastRatio(link, calloutSurface) >= 4.55);
    if (
      contrastRatio(compositedText, compositedPage) >= 4.6 &&
      contrastRatio(text, compositedPage) >= 4.6 &&
      contrastRatio(link, compositedPage) >= 4.55 &&
      contrastRatio(stroke, compositedPage) >= 3.2 &&
      calloutPasses
    ) {
      chosenOpacity = candidate;
      break;
    }
  }
  return {
    fill: formatHexColor(fill),
    'fill-opacity': chosenOpacity.toFixed(2),
    stroke: formatHexColor(stroke),
    'stroke-opacity': '1',
    'stroke-width': '2',
    'mix-blend-mode': 'normal',
  };
}

/**
 * Fixed warm-paper tokens for the sepia reading mode. Sepia does not follow the app theme so
 * it looks the same across Skeleton themes; `Reader.svelte` mirrors `background` and `text`
 * in `.reader-shell[data-mode='sepia']` for the chrome around the page.
 */
export const SEPIA_READER_TOKENS: Readonly<Record<string, string>> = {
  '--color-surface-50': '#fbf0dc',
  '--color-surface-950': '#5b4636',
  '--color-surface-600': '#8f7a63',
  '--color-primary-700': '#0b4f9c',
  '--color-primary-600': '#2f6db5',
  '--color-primary-200': '#e8cfa4',
  '--color-warning-600': '#b45309',
};

/**
 * Warm surface ramp for the reader chrome (toolbar, bars, floating buttons,
 * panels, selection banner) in sepia mode, independent of the app theme.
 * Mirrored by `.reader-shell[data-mode='sepia']` in Reader.svelte; text stays
 * SEPIA_READER_TOKENS['--color-surface-950'] (#5b4636).
 */
export const SEPIA_CHROME_TOKENS: Readonly<Record<string, string>> = {
  '--color-surface-50': '#efe2c8',
  '--color-surface-100': '#e9dabd',
  '--color-surface-200': '#e6d5b5',
  '--color-surface-300': '#d9c4a0',
  '--color-surface-400': '#c4aa83',
  '--color-surface-500': '#a68b68',
  '--color-surface-600': '#8f7a63',
  '--color-surface-700': '#76604b',
  '--color-surface-800': '#6a5442',
  '--color-surface-900': '#614c3b',
  '--color-surface-950': '#5b4636',
};

function readSepiaToken(token: string): string {
  return SEPIA_READER_TOKENS[token] ?? '';
}

export function resolveReaderPalette(
  mode: ResolvedReadingMode,
  getPropertyValue: (token: string) => string,
  options?: { eink?: boolean },
): ResolvedReaderPalette {
  if (mode === 'sepia') {
    return resolveReaderPalette('light', readSepiaToken);
  }
  const defaults = options?.eink ? EINK_FALLBACK_COLORS[mode] : FALLBACK_COLORS[mode];
  const background = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-surface-50' : '--color-surface-950',
    defaults.background,
  );
  const rawText = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-surface-950' : '--color-surface-50',
    defaults.text,
  );
  const initialSurfaces =
    mode === 'light' ? [background, ...buildLightTintedSurfaces(background)] : [background];
  const initialText = clampRgbContrastAgainstSurfaces(rawText, initialSurfaces, 4.6);
  const rawLink = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-primary-700' : '--color-primary-300',
    defaults.link,
  );
  const rawAccent = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-primary-600' : '--color-primary-400',
    defaults.accent,
  );
  const highlightMetrics = resolveHighlightMetrics(background, initialText, rawAccent);
  const highlight = formatHighlightSvgStyles(highlightMetrics);
  const highlightPage = blendRgb(highlightMetrics.fill, background, highlightMetrics.fillOpacity);
  const surfaces: RgbColor[] = [background, highlightPage];
  const darkCallout = mode === 'dark' ? resolveDarkCalloutTint(background) : null;
  if (darkCallout) {
    surfaces.push(
      blendRgb(darkCallout.rgb, background, darkCallout.alpha),
      blendRgb(darkCallout.rgb, highlightPage, darkCallout.alpha),
    );
  } else {
    surfaces.push(
      ...buildLightTintedSurfaces(background),
      ...buildLightTintedSurfaces(highlightPage),
    );
  }
  const text = clampRgbContrastAgainstSurfaces(initialText, surfaces, 4.6);
  const link = clampRgbContrastAgainstSurfaces(rawLink, surfaces, 4.55);
  const rawBorder = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-surface-600' : '--color-surface-400',
    blendRgb(rawText, background, 0.5),
  );
  const border = clampRgbContrastAgainstSurfaces(rawBorder, surfaces, 3.1);
  const rawSearchAccent = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-warning-600' : '--color-warning-400',
    options?.eink ? defaults.accent : mode === 'light' ? [217, 119, 6] : [251, 191, 36],
  );
  const searchHighlight = computeSearchHighlightSvgStyles(
    background,
    text,
    link,
    rawSearchAccent,
    darkCallout,
  );
  const selection = readTokenColor(
    getPropertyValue,
    mode === 'light' ? '--color-primary-200' : '--color-primary-800',
    defaults.selection,
  );
  const focusOuter = clampRgbContrast(text, background, 7);
  return {
    background: formatHexColor(background),
    text: formatHexColor(text),
    link: formatHexColor(link),
    border: formatHexColor(border),
    selection: formatHexColor(selection),
    focusOuter: formatHexColor(focusOuter),
    focusInner: formatHexColor(background),
    calloutTint: darkCallout?.css ?? null,
    highlight,
    searchHighlight,
  };
}
