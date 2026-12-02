import { clampByte, formatHexColor, parseCssColor, type RgbColor } from '../themes/color';
import type { ReadingMode } from './appearance';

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

const FALLBACK_COLORS: Record<ReadingMode, ModeFallbackColors> = {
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

const EINK_FALLBACK_COLORS: Record<ReadingMode, ModeFallbackColors> = {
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

export function resolveReaderPalette(
  mode: ReadingMode,
  getPropertyValue: (token: string) => string,
  options?: { eink?: boolean },
): ResolvedReaderPalette {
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
  const initialText = clampRgbContrast(rawText, background, 4.6);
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
  }
  const text = clampRgbContrastAgainstSurfaces(initialText, surfaces, 4.6);
  const link = clampRgbContrastAgainstSurfaces(rawLink, surfaces, 4.55);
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
    selection: formatHexColor(selection),
    focusOuter: formatHexColor(focusOuter),
    focusInner: formatHexColor(background),
    calloutTint: darkCallout?.css ?? null,
    highlight,
    searchHighlight,
  };
}
