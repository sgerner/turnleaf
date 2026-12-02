export type RgbColor = readonly [number, number, number];

const CSS_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const CSS_HUE_PATTERN = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(deg|rad|turn|grad)?$/i;
const HEX_COLOR_PATTERN = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/;
const COLOR_FN_PATTERN = /^([a-z]+)\(([^)]+)\)$/;

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function parseHueDegrees(token: string): number | null {
  const normalized = token.trim().toLowerCase();
  if (normalized === 'none') return 0;
  const match = normalized.match(CSS_HUE_PATTERN);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = match[2] ?? 'deg';
  if (unit === 'rad') return (value * 180) / Math.PI;
  if (unit === 'turn') return value * 360;
  if (unit === 'grad') return value * 0.9;
  return value;
}

function parseCssChannel(token: string, percentScale: number): number | null {
  if (token === 'none') return 0;
  const isPercent = token.endsWith('%');
  const numericPart = isPercent ? token.slice(0, -1) : token;
  if (!CSS_NUMBER_PATTERN.test(numericPart)) return null;
  const value = Number(numericPart);
  if (!Number.isFinite(value)) return null;
  if (!isPercent) return value;
  return percentScale === 100 ? value : (value * percentScale) / 100;
}

function parseHslComponent(token: string): number | null {
  if (token === 'none') return 0;
  const numericPart = token.endsWith('%') ? token.slice(0, -1) : token;
  if (!CSS_NUMBER_PATTERN.test(numericPart)) return null;
  const value = Number(numericPart);
  return Number.isFinite(value) ? clampUnit(value / 100) : null;
}

function linearToSrgbByte(channel: number): number {
  const clamped = clampUnit(channel);
  const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return clampByte(gamma * 255);
}

function oklabToRgb(L: number, a: number, b: number): RgbColor {
  const clampedL = clampUnit(L);
  const lPrime = clampedL + 0.3963377774 * a + 0.2158037573 * b;
  const mPrime = clampedL - 0.1055613458 * a - 0.0638541728 * b;
  const sPrime = clampedL - 0.0894841775 * a - 1.291485548 * b;

  const l = lPrime * lPrime * lPrime;
  const m = mPrime * mPrime * mPrime;
  const s = sPrime * sPrime * sPrime;

  const rLinear = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLinear = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLinear = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgbByte(rLinear), linearToSrgbByte(gLinear), linearToSrgbByte(bLinear)];
}

function cieLabToRgb(L: number, a: number, b: number): RgbColor {
  const kappa = 24389 / 27;
  const epsilon = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const x50 = (fx * fx * fx > epsilon ? fx * fx * fx : (116 * fx - 16) / kappa) * 0.9642956764;
  const y50 = L > kappa * epsilon ? fy * fy * fy : L / kappa;
  const z50 = (fz * fz * fz > epsilon ? fz * fz * fz : (116 * fz - 16) / kappa) * 0.8251046025;

  const rLinear = +3.1341359569958707 * x50 - 1.6173863321612538 * y50 - 0.4906619460083532 * z50;
  const gLinear = -0.978795502912089 * x50 + 1.916254567259524 * y50 + 0.03344273116131949 * z50;
  const bLinear = +0.07195537988411677 * x50 - 0.2289768264158322 * y50 + 1.405386058324125 * z50;

  return [linearToSrgbByte(rLinear), linearToSrgbByte(gLinear), linearToSrgbByte(bLinear)];
}

export function parseCssColor(input: string): RgbColor | null {
  const value = input.trim().toLowerCase();
  if (!value) return null;

  const hexMatch = value.match(HEX_COLOR_PATTERN);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0]! + hex[0]!, 16),
        Number.parseInt(hex[1]! + hex[1]!, 16),
        Number.parseInt(hex[2]! + hex[2]!, 16),
      ];
    }
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ];
  }

  const fnMatch = value.match(COLOR_FN_PATTERN);
  if (!fnMatch?.[1] || !fnMatch[2]) return null;
  const fn = fnMatch[1];
  const [coordsPart = ''] = fnMatch[2].split('/');

  if (fn === 'rgb' || fn === 'rgba') {
    const parts = coordsPart
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const r = parseCssChannel(parts[0]!, 255);
    const g = parseCssChannel(parts[1]!, 255);
    const b = parseCssChannel(parts[2]!, 255);
    if (r === null || g === null || b === null) return null;
    return [clampByte(r), clampByte(g), clampByte(b)];
  }

  if (fn === 'color') {
    const parts = coordsPart
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 4 || parts[0] !== 'srgb') return null;
    const r = parseCssChannel(parts[1]!, 1);
    const g = parseCssChannel(parts[2]!, 1);
    const b = parseCssChannel(parts[3]!, 1);
    if (r === null || g === null || b === null) return null;
    return [clampByte(r * 255), clampByte(g * 255), clampByte(b * 255)];
  }

  if (fn === 'hsl' || fn === 'hsla') {
    const parts = coordsPart
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const hueDegrees = parseHueDegrees(parts[0]!);
    const sat = parseHslComponent(parts[1]!);
    const light = parseHslComponent(parts[2]!);
    if (hueDegrees === null || sat === null || light === null) return null;
    const h = (((hueDegrees % 360) + 360) % 360) / 60;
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

  const parts = coordsPart.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 3) return null;
  const [raw0, raw1, raw2] = parts as [string, string, string];

  if (fn === 'oklch') {
    const lightness = parseCssChannel(raw0, 1);
    const chroma = parseCssChannel(raw1, 0.4);
    const hueDegrees = parseHueDegrees(raw2);
    if (lightness === null || chroma === null || hueDegrees === null) return null;
    const C = Math.max(0, chroma);
    const hueRad = (hueDegrees * Math.PI) / 180;
    return oklabToRgb(lightness, C * Math.cos(hueRad), C * Math.sin(hueRad));
  }

  if (fn === 'oklab') {
    const L = parseCssChannel(raw0, 1);
    const a = parseCssChannel(raw1, 0.4);
    const b = parseCssChannel(raw2, 0.4);
    if (L === null || a === null || b === null) return null;
    return oklabToRgb(L, a, b);
  }

  if (fn === 'lab') {
    const L = parseCssChannel(raw0, 100);
    const a = parseCssChannel(raw1, 125);
    const b = parseCssChannel(raw2, 125);
    if (L === null || a === null || b === null) return null;
    return cieLabToRgb(L, a, b);
  }

  if (fn === 'lch') {
    const L = parseCssChannel(raw0, 100);
    const chroma = parseCssChannel(raw1, 150);
    const hueDegrees = parseHueDegrees(raw2);
    if (L === null || chroma === null || hueDegrees === null) return null;
    const C = Math.max(0, chroma);
    const hueRad = (hueDegrees * Math.PI) / 180;
    return cieLabToRgb(L, C * Math.cos(hueRad), C * Math.sin(hueRad));
  }

  return null;
}

export function formatHexColor([r, g, b]: RgbColor): string {
  return `#${clampByte(r).toString(16).padStart(2, '0')}${clampByte(g).toString(16).padStart(2, '0')}${clampByte(b).toString(16).padStart(2, '0')}`;
}

export function cssColorToHex(input: string): string | null {
  const rgb = parseCssColor(input);
  return rgb ? formatHexColor(rgb) : null;
}
