import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadThemeCssVariables } from '../themes/fixtures/theme-css';
import { skeletonThemes } from '../themes/themes';
import {
  LIGHT_PUBLISHER_MAX_TINT_ALPHA,
  blendRgb,
  clampRgbContrast,
  computeHighlightSvgStyles,
  contrastRatio,
  parseCssColor,
  parseCssColorWithAlpha,
  SEPIA_CHROME_TOKENS,
  SEPIA_READER_TOKENS,
  resolveReaderPalette,
  unmixTranslucentSurfaceTint,
} from './color-contrast';

describe('color-contrast utilities', () => {
  it('parses hex, rgb, hsl, oklch, oklab, lab, and lch CSS colors', () => {
    expect(parseCssColor('#fff')).toEqual([255, 255, 255]);
    expect(parseCssColor('#111827')).toEqual([17, 24, 39]);
    expect(parseCssColor('rgb(29 78 216 / 0.8)')).toEqual([29, 78, 216]);
    expect(parseCssColor('hsl(220 90% 50%)')).toEqual([13, 89, 242]);

    const oklchWhite = parseCssColor('oklch(1 0 none)');
    expect(oklchWhite).toEqual([255, 255, 255]);

    const oklabBlack = parseCssColor('oklab(0 0 0)');
    expect(oklabBlack).toEqual([0, 0, 0]);

    // LightningCSS lowers oklch() to CIE lab() in production builds (including leading-dot decimals and unitless L).
    const labWhite = parseCssColor('lab(100% 0 0)');
    expect(labWhite).not.toBeNull();
    expect(contrastRatio(labWhite!, [0, 0, 0])).toBeGreaterThan(20);

    const lightningLabSurface = parseCssColor('lab(95.6384% -.0000298023 0)');
    const chromiumComputedLab = parseCssColor('lab(36.9888 0 -0.00000596046)');
    expect(lightningLabSurface).not.toBeNull();
    expect(chromiumComputedLab).not.toBeNull();
    expect(contrastRatio(chromiumComputedLab!, lightningLabSurface!)).toBeGreaterThanOrEqual(6.4);

    const lchAccent = parseCssColor('lch(55% 65 260)');
    expect(lchAccent).not.toBeNull();
    expect(parseCssColor('hsl(100grad 100% 50%)')).toEqual(parseCssColor('hsl(90deg 100% 50%)'));
    expect(parseCssColor('lch(55% 65 100grad)')).toEqual(parseCssColor('lch(55% 65 90deg)'));
    expect(parseCssColor('hsl(100gon 100% 50%)')).toBeNull();
    expect(parseCssColor('lch(55% 65 100gon)')).toBeNull();
    expect(parseCssColor('oklch(0.6 0.15 100gon)')).toBeNull();
    expect(parseCssColor('not-a-color')).toBeNull();
    expect(parseCssColorWithAlpha('transparent')).toEqual({ rgb: [0, 0, 0], alpha: 0 });
    expect(parseCssColorWithAlpha('rgba(17, 24, 39, 0.25)')).toEqual({
      rgb: [17, 24, 39],
      alpha: 0.25,
    });
    expect(parseCssColorWithAlpha('#11182780')).toEqual({
      rgb: [17, 24, 39],
      alpha: 128 / 255,
    });
  });

  it('unmixes opaque and translucent author surfaces into <= 0.14 alpha tints while preserving hue', () => {
    expect(LIGHT_PUBLISHER_MAX_TINT_ALPHA).toBe(0.14);
    const white = [255, 255, 255] as const;

    const lightGray = unmixTranslucentSurfaceTint([244, 244, 244], white);
    expect(lightGray.alpha).toBeGreaterThan(0);
    expect(lightGray.alpha).toBeLessThanOrEqual(LIGHT_PUBLISHER_MAX_TINT_ALPHA);
    expect(blendRgb(lightGray.rgb, white, lightGray.alpha)).toEqual([244, 244, 244]);

    const warmAmber = unmixTranslucentSurfaceTint([254, 243, 199], white);
    expect(warmAmber.alpha).toBe(LIGHT_PUBLISHER_MAX_TINT_ALPHA);
    expect(warmAmber.rgb[0]).toBeGreaterThanOrEqual(warmAmber.rgb[1]);
    expect(warmAmber.rgb[1]).toBeGreaterThan(warmAmber.rgb[2]);

    const darkCallout = unmixTranslucentSurfaceTint([17, 24, 39], white);
    expect(darkCallout.alpha).toBe(LIGHT_PUBLISHER_MAX_TINT_ALPHA);
    expect(darkCallout.rgb[2]).toBeGreaterThan(darkCallout.rgb[1]);
    expect(darkCallout.rgb[1]).toBeGreaterThan(darkCallout.rgb[0]);

    const matchingPage = unmixTranslucentSurfaceTint(white, white);
    expect(matchingPage.alpha).toBe(0);
    expect(matchingPage.css).toBe('rgba(255, 255, 255, 0)');
  });

  it('clamps foreground colors to satisfy target WCAG 2.2 contrast ratios', () => {
    const clampedLight = clampRgbContrast([200, 200, 200], [255, 255, 255], 4.5);
    expect(contrastRatio(clampedLight, [255, 255, 255])).toBeGreaterThanOrEqual(4.5);

    const clampedDark = clampRgbContrast([45, 45, 45], [10, 10, 12], 4.5);
    expect(contrastRatio(clampedDark, [10, 10, 12])).toBeGreaterThanOrEqual(4.5);
  });

  it('computes highlight SVG attributes with >= 3:1 boundary contrast and >= 4.5:1 text contrast', () => {
    for (const [bg, fg, accent] of [
      [
        [255, 255, 255],
        [17, 24, 39],
        [250, 204, 21],
      ],
      [
        [9, 9, 11],
        [244, 244, 245],
        [30, 58, 138],
      ],
    ] as const) {
      const styles = computeHighlightSvgStyles(bg, fg, accent);
      const fill = parseCssColor(styles.fill)!;
      const stroke = parseCssColor(styles.stroke)!;
      const opacity = Number.parseFloat(styles['fill-opacity']);
      const compositedPage = blendRgb(fill, bg, opacity);
      const compositedText = blendRgb(fill, fg, opacity);

      expect(styles['mix-blend-mode']).toBe('normal');
      expect(contrastRatio(stroke, bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(fill, bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(fg, compositedPage)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(compositedText, compositedPage)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('resolves a theme-independent sepia palette that meets WCAG AA text and link contrast', () => {
    const fromTheme = resolveReaderPalette('sepia', () => 'oklch(0.5 0.2 140)');
    const fromEmpty = resolveReaderPalette('sepia', () => '');
    expect(fromTheme).toEqual(fromEmpty);
    expect(fromTheme.background).toBe(SEPIA_READER_TOKENS['--color-surface-50']);
    const bg = parseCssColor(fromTheme.background)!;
    const text = parseCssColor(fromTheme.text)!;
    const link = parseCssColor(fromTheme.link)!;
    expect(contrastRatio(text, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(link, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseCssColor(fromTheme.focusOuter)!, bg)).toBeGreaterThanOrEqual(3);
    expect(fromTheme.calloutTint).toBeNull();
  });

  it('meets WCAG 2.2 AA link, focus, text, and highlight contrast across all 23 themes in light and dark modes', () => {
    expect(skeletonThemes).toHaveLength(23);

    for (const theme of skeletonThemes) {
      const vars = loadThemeCssVariables(theme);
      for (const mode of ['light', 'dark'] as const) {
        const palette = resolveReaderPalette(mode, (token) => vars[token] ?? '');
        const bg = parseCssColor(palette.background)!;
        const text = parseCssColor(palette.text)!;
        const link = parseCssColor(palette.link)!;
        const border = parseCssColor(palette.border)!;
        const focusOuter = parseCssColor(palette.focusOuter)!;
        const focusInner = parseCssColor(palette.focusInner)!;
        const stroke = parseCssColor(palette.highlight.stroke)!;
        const fill = parseCssColor(palette.highlight.fill)!;
        const fillOpacity = Number.parseFloat(palette.highlight['fill-opacity']);
        const compositedPage = blendRgb(fill, bg, fillOpacity);
        const compositedText = blendRgb(fill, text, fillOpacity);

        expect(
          contrastRatio(text, bg),
          `${theme} (${mode}) body text contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(link, bg),
          `${theme} (${mode}) inline link contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(link, compositedPage),
          `${theme} (${mode}) highlighted inline link contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(border, bg),
          `${theme} (${mode}) page border contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(border, compositedPage),
          `${theme} (${mode}) highlighted page border contrast`,
        ).toBeGreaterThanOrEqual(3);
        if (mode === 'dark') {
          expect(palette.calloutTint).not.toBeNull();
          const calloutRgb: readonly [number, number, number] = palette.calloutTint!.startsWith(
            'rgba(0,',
          )
            ? [0, 0, 0]
            : [255, 255, 255];
          const calloutAlpha = palette.calloutTint!.startsWith('rgba(0,') ? 0.16 : 0.05;
          const compositedCallout = blendRgb(calloutRgb, bg, calloutAlpha);
          const compositedCalloutHighlight = blendRgb(calloutRgb, compositedPage, calloutAlpha);
          expect(
            contrastRatio(text, compositedCallout),
            `${theme} (${mode}) callout text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(link, compositedCallout),
            `${theme} (${mode}) callout link contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(link, compositedCalloutHighlight),
            `${theme} (${mode}) highlighted callout link contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(border, compositedCallout),
            `${theme} (${mode}) callout border contrast`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            contrastRatio(border, compositedCalloutHighlight),
            `${theme} (${mode}) highlighted callout border contrast`,
          ).toBeGreaterThanOrEqual(3);
        } else {
          expect(palette.calloutTint).toBeNull();
          for (const authorSurface of [
            [244, 244, 244],
            [254, 243, 199],
            [219, 234, 254],
            [17, 24, 39],
            [0, 0, 0],
            [255, 255, 255],
          ] as const) {
            const tint = unmixTranslucentSurfaceTint(authorSurface, bg);
            expect(tint.alpha).toBeLessThanOrEqual(LIGHT_PUBLISHER_MAX_TINT_ALPHA);
            const compositedCallout = blendRgb(tint.rgb, bg, tint.alpha);
            const compositedCalloutHighlight = blendRgb(tint.rgb, compositedPage, tint.alpha);
            const compositedCalloutStroke = blendRgb(tint.rgb, stroke, tint.alpha);
            expect(
              contrastRatio(text, compositedCallout),
              `${theme} (${mode}) light callout text contrast`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(text, compositedCalloutHighlight),
              `${theme} (${mode}) highlighted light callout text contrast`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(link, compositedCallout),
              `${theme} (${mode}) light callout link contrast`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(link, compositedCalloutHighlight),
              `${theme} (${mode}) highlighted light callout link contrast`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(compositedCalloutStroke, compositedCallout),
              `${theme} (${mode}) light callout highlight stroke outer boundary contrast`,
            ).toBeGreaterThanOrEqual(3);
            expect(
              contrastRatio(compositedCalloutStroke, compositedCalloutHighlight),
              `${theme} (${mode}) light callout highlight stroke inner boundary contrast`,
            ).toBeGreaterThanOrEqual(3);
            expect(
              contrastRatio(fill, compositedCallout),
              `${theme} (${mode}) light callout highlight fill contrast`,
            ).toBeGreaterThanOrEqual(3);
            expect(
              contrastRatio(border, compositedCallout),
              `${theme} (${mode}) light callout border contrast`,
            ).toBeGreaterThanOrEqual(3);
          }
        }
        expect(
          contrastRatio(focusOuter, bg),
          `${theme} (${mode}) focus outer ring contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(focusOuter, focusInner),
          `${theme} (${mode}) two-color focus ring separation`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(stroke, bg),
          `${theme} (${mode}) highlight stroke contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(fill, bg),
          `${theme} (${mode}) highlight fill contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(text, compositedPage),
          `${theme} (${mode}) raw text over highlight contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(compositedText, compositedPage),
          `${theme} (${mode}) composited text over highlight contrast`,
        ).toBeGreaterThanOrEqual(4.5);

        const searchStroke = parseCssColor(palette.searchHighlight.stroke)!;
        const searchFill = parseCssColor(palette.searchHighlight.fill)!;
        const searchOpacity = Number.parseFloat(palette.searchHighlight['fill-opacity']);
        const compositedSearchPage = blendRgb(searchFill, bg, searchOpacity);
        const compositedSearchText = blendRgb(searchFill, text, searchOpacity);
        expect(palette.searchHighlight['stroke-width']).toBe('2');
        expect(
          contrastRatio(searchStroke, bg),
          `${theme} (${mode}) search highlight stroke contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(searchFill, bg),
          `${theme} (${mode}) search highlight fill contrast`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(text, compositedSearchPage),
          `${theme} (${mode}) raw text over search highlight contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(compositedSearchText, compositedSearchPage),
          `${theme} (${mode}) composited text over search highlight contrast`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(link, compositedSearchPage),
          `${theme} (${mode}) inline link over search highlight contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('scopes paired Skeleton tokens and two-color focus rings to [data-mode] blocks in app.css', () => {
    const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(appCss).toContain("[data-mode='light']");
    expect(appCss).toContain("[data-mode='dark']");
    expect(appCss).toContain('--focus-ring-outer');
    expect(appCss).toContain('--focus-ring-inner');

    for (const role of [
      'primary',
      'secondary',
      'tertiary',
      'success',
      'warning',
      'error',
      'surface',
    ]) {
      expect(appCss).toContain(`--color-${role}-50-950: var(--color-${role}-50);`);
      expect(appCss).toContain(`--color-${role}-50-950: var(--color-${role}-950);`);
      expect(appCss).toContain(
        `--color-${role}-contrast-50-950: var(--color-${role}-contrast-50);`,
      );
      expect(appCss).toContain(
        `--color-${role}-contrast-50-950: var(--color-${role}-contrast-950);`,
      );
    }
  });

  it('keeps sepia chrome surfaces warm and AA-readable with sepia text, mirrored in Reader.svelte', () => {
    const text = parseCssColor(SEPIA_READER_TOKENS['--color-surface-950']!)!;
    for (const step of ['50', '100', '200', '300']) {
      const surface = parseCssColor(SEPIA_CHROME_TOKENS[`--color-surface-${step}`]!)!;
      expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
    }
    expect(SEPIA_CHROME_TOKENS['--color-surface-950']).toBe(
      SEPIA_READER_TOKENS['--color-surface-950'],
    );
    const readerSource = readFileSync(resolve(__dirname, '../components/Reader.svelte'), 'utf8');
    const sepiaBlock =
      /\.reader-shell\[data-mode='sepia'\]\s*\{([^}]*)\}/.exec(readerSource)?.[1] ?? '';
    for (const [token, value] of Object.entries(SEPIA_CHROME_TOKENS)) {
      expect(sepiaBlock).toContain(`${token}: ${value};`);
    }
  });
});
