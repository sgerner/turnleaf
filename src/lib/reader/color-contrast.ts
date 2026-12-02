import { cssColorToHex } from '../themes/themes';
import type { ReadingMode } from './appearance';

export type RgbColor = readonly [number, number, number];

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

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function srgbByteToLinear(byte: number): number {
  const c = clampUnit(byte / 255);
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToRgb(hex: string): RgbColor {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function parseAngleDegrees(raw: string): number {
  const token = raw.trim().toLowerCase();
  if (token === 'none') return 0;
  const value = Number.parseFloat(token);
  if (!Number.isFinite(value)) return 0;
  if (token.endsWith('rad')) return (value * 180) / Math.PI;
  if (token.endsWith('grad')) return value * 0.9;
  if (token.endsWith('turn')) return value * 360;
  return value;
}

function parseChannel(token: string, percentScale: number): number | null {
  const trimmed = token.trim().toLowerCase();
  if (trimmed === 'none') return 0;
  const numeric = Number.parseFloat(trimmed);
  if (!Number.isFinite(numeric)) return null;
  return trimmed.endsWith('%') ? (numeric / 100) * percentScale : numeric;
}

export function parseCssColor(value: string): RgbColor | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const directHex = cssColorToHex(trimmed);
  if (directHex) return hexToRgb(directHex);

  const fnMatch = trimmed.match(/^([a-z]+)\((.+)\)$/i);
  if (!fnMatch?.[1] || !fnMatch[2]) return null;
  const fn = fnMatch[1].toLowerCase();
  const args = (fnMatch[2].split('/')[0] ?? fnMatch[2])
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);

  if ((fn === 'hsl' || fn === 'hsla') && args.length >= 3) {
    const h = (((parseAngleDegrees(args[0]!) % 360) + 360) % 360) / 60;
    const s = parseChannel(args[1]!, 1);
    const l = parseChannel(args[2]!, 1);
    if (s === null || l === null) return null;
    const sat = clampUnit(args[1]!.endsWith('%') ? s : s / 100);
    const light = clampUnit(args[2]!.endsWith('%') ? l : l / 100);
    const chroma = (1 - Math.abs(2 * light - 1)) * sat;
    const x = chroma * (1 - Math.abs((h % 2) - 1));
    const m = light - chroma / 2;
    const [r1, g1, b1] =
      h < 1
        ? [chroma, x, 0]
        : h < 2
          ? [x, chroma, 0]
          : h < 3
            ? [0, chroma, x]
            : h < 4
              ? [0, x, chroma]
              : h < 5
                ? [x, 0, chroma]
                : [chroma, 0, x];
    return [clampByte((r1 + m) * 255), clampByte((g1 + m) * 255), clampByte((b1 + m) * 255)];
  }

  if (fn === 'lch' && args.length >= 3) {
    const L = parseChannel(args[0]!, 100);
    const C = parseChannel(args[1]!, 150);
    if (L === null || C === null) return null;
    const hRad = (parseAngleDegrees(args[2]!) * Math.PI) / 180;
    const labHex = cssColorToHex(`lab(${L} ${C * Math.cos(hRad)} ${C * Math.sin(hRad)})`);
    return labHex ? hexToRgb(labHex) : null;
  }

  return null;
}

export function formatHexColor([r, g, b]: RgbColor): string {
  return `#${[r, g, b].map((channel) => clampByte(channel).toString(16).padStart(2, '0')).join('')}`;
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

export function computeHighlightSvgStyles(
  background: RgbColor,
  text: RgbColor,
  accent: RgbColor,
): HighlightSvgStyles {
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
  return {
    fill: formatHexColor(fill),
    'fill-opacity': chosenOpacity.toFixed(2),
    stroke: formatHexColor(stroke),
    'stroke-opacity': '1',
    'stroke-width': '1.5',
    'mix-blend-mode': 'normal',
  };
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
  const highlight = computeHighlightSvgStyles(background, initialText, rawAccent);
  const highlightFill = parseCssColor(highlight.fill) ?? rawAccent;
  const highlightPage = blendRgb(
    highlightFill,
    background,
    Number.parseFloat(highlight['fill-opacity']),
  );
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
