import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import {
  clampByte,
  cssColorToHex,
  formatHexColor,
  parseCssColor,
  parseHueDegrees,
  type RgbColor,
} from './color';
import {
  loadThemeCssVariables,
  parseCssCustomProperties,
  resolveCssVar,
} from './fixtures/theme-css';
import { skeletonThemes } from './themes';

describe('shared pure color module', () => {
  it('clamps and rounds channel bytes into [0, 255]', () => {
    expect(clampByte(-12)).toBe(0);
    expect(clampByte(-0)).toBe(0);
    expect(clampByte(127.4)).toBe(127);
    expect(clampByte(127.5)).toBe(128);
    expect(clampByte(300)).toBe(255);
  });

  it('converts CSS hue angles including grad and rejects unknown units', () => {
    expect(parseHueDegrees('none')).toBe(0);
    expect(parseHueDegrees('NONE')).toBe(0);
    expect(parseHueDegrees('90')).toBe(90);
    expect(parseHueDegrees('90deg')).toBe(90);
    expect(parseHueDegrees('-45deg')).toBe(-45);
    expect(parseHueDegrees('100grad')).toBe(90);
    expect(parseHueDegrees('200GRAD')).toBe(180);
    expect(parseHueDegrees('.25turn')).toBe(90);
    expect(parseHueDegrees(`${Math.PI}rad`)).toBeCloseTo(180, 10);

    expect(parseHueDegrees('')).toBeNull();
    expect(parseHueDegrees('deg')).toBeNull();
    expect(parseHueDegrees('90px')).toBeNull();
    expect(parseHueDegrees('100gon')).toBeNull();
    expect(parseHueDegrees('50%')).toBeNull();
  });

  it('parses hex, rgb, rgba, hsl, hsla, oklch, oklab, lab, and lch directly into RgbColor', () => {
    expect(parseCssColor('#fff')).toEqual([255, 255, 255]);
    expect(parseCssColor('#abcd')).toEqual([0xaa, 0xbb, 0xcc]);
    expect(parseCssColor('#1a2b3c')).toEqual([0x1a, 0x2b, 0x3c]);
    expect(parseCssColor('#1a2b3cff')).toEqual([0x1a, 0x2b, 0x3c]);

    expect(parseCssColor('rgb(255, 128, 0)')).toEqual([255, 128, 0]);
    expect(parseCssColor('rgba(100%, 50%, 0%, 0.5)')).toEqual([255, 128, 0]);
    expect(parseCssColor('rgb(none 50% 300 / 0.8)')).toEqual([0, 128, 255]);
    expect(parseCssColor('color(srgb 1 0.5 0 / 0.8)')).toEqual([255, 128, 0]);

    const hslGrad = parseCssColor('hsl(100grad 100% 50%)');
    expect(hslGrad).toEqual([128, 255, 0]);
    expect(hslGrad).toEqual(parseCssColor('hsl(90deg 100% 50%)'));
    expect(parseCssColor('hsla(0.25turn, 100%, 50%, 0.4)')).toEqual([128, 255, 0]);

    expect(parseCssColor('oklch(0.7 0.15 100grad)')).toEqual(
      parseCssColor('oklch(0.7 0.15 90deg)'),
    );
    expect(parseCssColor('oklab(1 0 0)')).toEqual([255, 255, 255]);
    expect(parseCssColor('oklab(0 0 0)')).toEqual([0, 0, 0]);

    const lchGrad = parseCssColor('lch(55% 65 100grad)');
    expect(lchGrad).not.toBeNull();
    expect(lchGrad).toEqual(parseCssColor('lch(55% 65 90deg)'));
    expect(lchGrad).toEqual(parseCssColor('lab(55 0 65)'));

    expect(parseCssColor('hsl(100gon 100% 50%)')).toBeNull();
    expect(parseCssColor('hsla(90px, 100%, 50%, 1)')).toBeNull();
    expect(parseCssColor('oklch(0.7 0.15 100gon)')).toBeNull();
    expect(parseCssColor('lch(55% 65 100gon)')).toBeNull();
    expect(parseCssColor('#12345')).toBeNull();
    expect(parseCssColor('')).toBeNull();
  });

  it('formats RgbColor tuples and wraps parseCssColor in cssColorToHex', () => {
    const sample: RgbColor = [18, 20, 28];
    expect(formatHexColor(sample)).toBe('#12141c');
    expect(cssColorToHex('hsl(100grad 100% 50%)')).toBe('#80ff00');
    expect(cssColorToHex('lch(55% 65 100grad)')).toBe(cssColorToHex('lab(55 0 65)'));
    expect(cssColorToHex('hsl(100gon 100% 50%)')).toBeNull();
  });

  it('keeps color.ts pure and decouples color-contrast.ts from native/theme imports', () => {
    const colorSource = readFileSync(resolve(process.cwd(), 'src/lib/themes/color.ts'), 'utf8');
    const contrastSource = readFileSync(
      resolve(process.cwd(), 'src/lib/reader/color-contrast.ts'),
      'utf8',
    );

    expect(colorSource).not.toMatch(/^\s*import\b/m);
    expect(colorSource).not.toMatch(/@capacitor|document|window/);
    expect(contrastSource).not.toContain('../themes/themes');
    expect(contrastSource).not.toMatch(/@capacitor/);
  });

  it('loads all 23 theme stylesheets and resolves chained var(--*) custom properties', () => {
    const parsed = parseCssCustomProperties(`
      :root {
        --base: oklch(1 0 0);
        --alias: var(--base);
        --fallback: var(--missing, #123456);
      }
    `);
    expect(resolveCssVar(parsed['--alias'], parsed)).toBe('oklch(1 0 0)');
    expect(resolveCssVar(parsed['--fallback'], parsed)).toBe('#123456');
    expect(resolveCssVar(undefined, parsed)).toBeUndefined();

    for (const theme of skeletonThemes) {
      const vars = loadThemeCssVariables(theme);
      expect(resolveCssVar(vars['--color-surface-50'], vars)).toBeTruthy();
      expect(resolveCssVar(vars['--color-surface-950'], vars)).toBeTruthy();
    }
  });
});
