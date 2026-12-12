// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeMocks = vi.hoisted(() => ({
  isNative: false,
  setStyle: vi.fn<(options: { style: string }) => Promise<void>>(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeMocks.isNative,
  },
  SystemBarsStyle: {
    Dark: 'DARK',
    Light: 'LIGHT',
    Default: 'DEFAULT',
  },
  SystemBars: {
    setStyle: nativeMocks.setStyle,
  },
}));

import { createReaderNativeFeatures } from '../native/reader-native-features';
import {
  loadThemeCssVariables,
  parseCssCustomProperties,
  readThemeCss,
  resolveCssVar,
} from './fixtures/theme-css';
import {
  BOOT_COLOR_THEME_STORAGE_KEY,
  BOOT_THEME_STORAGE_KEY,
  bootstrapBootTheme,
  clearBootThemeCache,
  cssColorToHex,
  mirrorBootThemePreferences,
  normalizeUiModePreference,
  readBootThemeCache,
  readLastColorThemeCache,
  resolveUiMode,
  skeletonThemes,
  subscribeSystemUiMode,
  syncShellAppearanceChrome,
  themeSwatches,
  themeTokens,
  writeBootThemeCache,
} from './themes';

const repoRoot = process.cwd();

beforeEach(() => {
  nativeMocks.isNative = false;
  nativeMocks.setStyle.mockReset();
  nativeMocks.setStyle.mockResolvedValue(undefined);
  window.localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('style');
  document.documentElement.dataset.theme = 'fennec';
  document.documentElement.dataset.mode = 'dark';
  document.head.innerHTML = '<meta name="theme-color" content="" />';
  document.body.innerHTML = '<div id="app"></div>';
  document.body.removeAttribute('style');
});

describe('static theme tokens and CSS parity', () => {
  it('includes all 23 palettes with exact swatch and surface parity against theme CSS files', () => {
    expect(skeletonThemes).toHaveLength(23);

    for (const theme of skeletonThemes) {
      const vars = loadThemeCssVariables(theme);

      expect(themeSwatches[theme], `swatch parity for ${theme}`).toMatchObject({
        primary: resolveCssVar(vars['--color-primary-500'], vars),
        secondary: resolveCssVar(vars['--color-secondary-500'], vars),
        tertiary: resolveCssVar(vars['--color-tertiary-500'], vars),
      });

      expect(themeTokens[theme], `surface parity for ${theme}`).toEqual({
        primary: resolveCssVar(vars['--color-primary-500'], vars),
        secondary: resolveCssVar(vars['--color-secondary-500'], vars),
        tertiary: resolveCssVar(vars['--color-tertiary-500'], vars),
        rootBgLight: resolveCssVar(vars['--color-root-bg-light'], vars),
        rootBgDark: resolveCssVar(vars['--color-root-bg-dark'], vars),
        surfaceLight: resolveCssVar(vars['--color-surface-50'], vars),
        surfaceDark: resolveCssVar(vars['--color-surface-950'], vars),
      });
    }
  });

  it('converts hex, rgb, oklch, oklab, and lab theme surface colors to 6-digit hex for StatusBar', () => {
    expect(cssColorToHex('#fff')).toBe('#ffffff');
    expect(cssColorToHex('#1a2b3cff')).toBe('#1a2b3c');
    expect(cssColorToHex('rgb(255, 128, 0)')).toBe('#ff8000');
    expect(cssColorToHex('oklch(1 0 0 / 1)')).toBe('#ffffff');
    expect(cssColorToHex('oklch(0 0 0)')).toBe('#000000');
    expect(cssColorToHex('oklab(1 0 0)')).toBe('#ffffff');
    expect(cssColorToHex('lab(100 0 0)')).toBe('#ffffff');
    expect(cssColorToHex('lab(0 0 0)')).toBe('#000000');

    for (const theme of skeletonThemes) {
      expect(cssColorToHex(themeTokens[theme].rootBgLight)).toMatch(/^#[0-9a-f]{6}$/);
      expect(cssColorToHex(themeTokens[theme].rootBgDark)).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});

describe('boot theme cache and pre-paint script', () => {
  it('keeps index.html free of inline scripts under script-src self', () => {
    const indexHtml = readFileSync(join(repoRoot, 'index.html'), 'utf8');
    const parsedDocument = new DOMParser().parseFromString(indexHtml, 'text/html');
    const cspContent =
      parsedDocument
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? '';
    expect(cspContent).toContain("script-src 'self'");

    const scriptElements = [...parsedDocument.querySelectorAll('script')];
    expect(scriptElements.length).toBeGreaterThanOrEqual(2);
    for (const script of scriptElements) {
      expect(script.getAttribute('src')?.trim()).toBeTruthy();
      expect(script.textContent?.trim()).toBe('');
    }
  });

  it('applies cached Light eink theme and surface colors in public/boot-theme.js before first paint', () => {
    writeBootThemeCache('eink', 'light');
    const bootScript = readFileSync(join(repoRoot, 'public/boot-theme.js'), 'utf8');
    new Function(bootScript)();

    expect(document.documentElement.dataset.theme).toBe('eink');
    expect(document.documentElement.dataset.mode).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--color-root-bg-light')).toBe(
      'oklch(1 0 0)',
    );
    expect(document.documentElement.style.getPropertyValue('--color-surface-50')).toBe(
      'oklch(1 0 0)',
    );
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      'oklch(1 0 0)',
    );
  });

  it('defaults uncached boots to light fennec surfaces when prefers-color-scheme: light matches', async () => {
    const originalMatchMedia = window.matchMedia;
    try {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: light)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      const bootScript = readFileSync(join(repoRoot, 'public/boot-theme.js'), 'utf8');
      new Function(bootScript)();

      expect(document.documentElement.dataset.theme).toBe('fennec');
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(document.documentElement.style.colorScheme).toBe('light');
      expect(document.documentElement.style.getPropertyValue('--color-root-bg-light')).toBe(
        themeTokens.fennec.rootBgLight,
      );
      expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
        themeTokens.fennec.rootBgLight,
      );

      document.documentElement.removeAttribute('style');
      document.documentElement.dataset.mode = 'dark';

      const resolved = await bootstrapBootTheme(async () => true);
      expect(resolved).toEqual({ theme: 'fennec', mode: 'light' });
      expect(document.documentElement.dataset.theme).toBe('fennec');
      expect(document.documentElement.dataset.mode).toBe('light');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('preserves last non-eink color theme across eink switches and clears it on reset', () => {
    writeBootThemeCache('catppuccin', 'dark');
    expect(readLastColorThemeCache()).toBe('catppuccin');

    writeBootThemeCache('eink', 'light');
    expect(readBootThemeCache()?.theme).toBe('eink');
    expect(readLastColorThemeCache()).toBe('catppuccin');

    clearBootThemeCache();
    expect(window.localStorage.getItem(BOOT_COLOR_THEME_STORAGE_KEY)).toBeNull();
    expect(readLastColorThemeCache()).toBeNull();
  });

  it('mirrors partial preference updates and clears the cache on reset', () => {
    mirrorBootThemePreferences(new Map([['uiMode', 'light']]));
    expect(readBootThemeCache()).toMatchObject({
      theme: 'fennec',
      mode: 'light',
      rootBgLight: themeTokens.fennec.rootBgLight,
    });

    mirrorBootThemePreferences(new Map([['uiTheme', 'eink']]));
    expect(readBootThemeCache()).toMatchObject({
      theme: 'eink',
      mode: 'light',
      rootBgLight: 'oklch(1 0 0)',
      rootBgDark: 'oklch(0 0 0)',
    });

    clearBootThemeCache();
    expect(window.localStorage.getItem(BOOT_THEME_STORAGE_KEY)).toBeNull();
    expect(readBootThemeCache()).toBeNull();
  });

  it('loads the cached theme before mount and falls back cleanly to fennec on error', async () => {
    writeBootThemeCache('eink', 'light');
    let attributesDuringLoad: { theme: string | undefined; mode: string | undefined } | null = null;

    const resolved = await bootstrapBootTheme(async (requested) => {
      attributesDuringLoad = {
        theme: document.documentElement.dataset.theme,
        mode: document.documentElement.dataset.mode,
      };
      expect(requested).toBe('eink');
      expect(document.documentElement.style.getPropertyValue('--color-root-bg-light')).toBe(
        'oklch(1 0 0)',
      );
      return true;
    });

    expect(attributesDuringLoad).toEqual({ theme: 'eink', mode: 'light' });
    expect(resolved).toEqual({ theme: 'eink', mode: 'light' });
    expect(document.documentElement.dataset.theme).toBe('eink');
    expect(document.documentElement.dataset.mode).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--color-root-bg-light')).toBe('');

    writeBootThemeCache('cerberus', 'light');
    const fallback = await bootstrapBootTheme(async () => {
      throw new Error('chunk failed');
    });

    expect(fallback).toEqual({ theme: 'fennec', mode: 'light' });
    expect(document.documentElement.dataset.theme).toBe('fennec');
    expect(document.documentElement.dataset.mode).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--color-root-bg-light')).toBe('');
  });

  it('persists system mode in boot cache and resolves it dynamically in boot-theme.js and bootstrapBootTheme', async () => {
    const originalMatchMedia = window.matchMedia;
    let prefersLight = true;
    try {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: light)' && prefersLight,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      writeBootThemeCache('eink', 'system');
      expect(readBootThemeCache()).toMatchObject({ theme: 'eink', mode: 'system' });

      const bootScript = readFileSync(join(repoRoot, 'public/boot-theme.js'), 'utf8');
      new Function(bootScript)();
      expect(document.documentElement.dataset.theme).toBe('eink');
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(document.documentElement.style.colorScheme).toBe('light');
      expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
        'oklch(1 0 0)',
      );

      prefersLight = false;
      new Function(bootScript)();
      expect(document.documentElement.dataset.theme).toBe('eink');
      expect(document.documentElement.dataset.mode).toBe('dark');
      expect(document.documentElement.style.colorScheme).toBe('dark');
      expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
        'oklch(0 0 0)',
      );

      const resolved = await bootstrapBootTheme(async () => true);
      expect(resolved).toEqual({ theme: 'eink', mode: 'dark' });

      mirrorBootThemePreferences(new Map([['uiMode', 'system']]));
      expect(readBootThemeCache()?.mode).toBe('system');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('normalizes and resolves mode preferences and subscribes safely across matchMedia implementations', () => {
    expect(normalizeUiModePreference(undefined)).toBe('system');
    expect(normalizeUiModePreference(null)).toBe('system');
    expect(normalizeUiModePreference('invalid')).toBe('system');
    expect(normalizeUiModePreference('system')).toBe('system');
    expect(normalizeUiModePreference('light')).toBe('light');
    expect(normalizeUiModePreference('dark')).toBe('dark');

    expect(resolveUiMode('light', 'dark')).toBe('light');
    expect(resolveUiMode('dark', 'light')).toBe('dark');
    expect(resolveUiMode('system', 'light')).toBe('light');
    expect(resolveUiMode('system', 'dark')).toBe('dark');

    const originalMatchMedia = window.matchMedia;
    try {
      // Modern addEventListener / removeEventListener
      const modernHandlers: Array<(event: MediaQueryListEvent) => void> = [];
      const addEventListener = vi.fn(
        (_type: string, handler: (event: MediaQueryListEvent) => void) => {
          modernHandlers.push(handler);
        },
      );
      const removeEventListener = vi.fn();
      window.matchMedia = vi.fn().mockReturnValue({
        matches: false,
        media: '(prefers-color-scheme: light)',
        addEventListener,
        removeEventListener,
      });

      const observed: string[] = [];
      const stopModern = subscribeSystemUiMode((mode) => observed.push(mode));
      expect(addEventListener).toHaveBeenCalledWith('change', expect.any(Function));
      for (const handler of modernHandlers) {
        handler({ matches: true } as MediaQueryListEvent);
        handler({ matches: false } as MediaQueryListEvent);
      }
      stopModern();
      expect(removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
      expect(observed).toEqual(['light', 'dark']);

      // Legacy addListener / removeListener fallback
      const legacyHandlers: Array<(event: MediaQueryListEvent) => void> = [];
      const addListener = vi.fn((handler: (event: MediaQueryListEvent) => void) => {
        legacyHandlers.push(handler);
      });
      const removeListener = vi.fn();
      window.matchMedia = vi.fn().mockReturnValue({
        matches: true,
        media: '(prefers-color-scheme: light)',
        addListener,
        removeListener,
      });

      const legacyObserved: string[] = [];
      const stopLegacy = subscribeSystemUiMode((mode) => legacyObserved.push(mode));
      expect(addListener).toHaveBeenCalledWith(expect.any(Function));
      for (const handler of legacyHandlers) {
        handler({ matches: true } as MediaQueryListEvent);
      }
      stopLegacy();
      expect(removeListener).toHaveBeenCalledWith(expect.any(Function));
      expect(legacyObserved).toEqual(['light']);

      // Missing matchMedia fallback
      Object.defineProperty(window, 'matchMedia', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      expect(() => {
        const stopMissing = subscribeSystemUiMode(() => {});
        stopMissing();
      }).not.toThrow();
      expect(resolveUiMode('system')).toBe('dark');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

describe('reactive browser theme-color and native SystemBars synchronization', () => {
  function relativeLuminance(hex: string): number {
    const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
    const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
    const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
    const toLinear = (channel: number) =>
      channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  }

  function contrastRatio(bgHex: string, fgHex: string): number {
    const l1 = relativeLuminance(bgHex);
    const l2 = relativeLuminance(fgHex);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  }

  it('updates meta[name="theme-color"] from document.body and syncs native SystemBars outside reader mode', async () => {
    nativeMocks.isNative = true;
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';

    syncShellAppearanceChrome('eink', 'light');

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(meta?.content).toBe('rgb(255, 255, 255)');
    await vi.waitFor(() => {
      expect(nativeMocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
    });

    nativeMocks.setStyle.mockClear();
    document.body.style.backgroundColor = 'rgb(18, 20, 28)';

    syncShellAppearanceChrome('fennec', 'dark');

    expect(meta?.content).toBe('rgb(18, 20, 28)');
    await vi.waitFor(() => {
      expect(nativeMocks.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
    });
  });

  it('keeps status and navigation bar icon contrast above 3.0:1 across all 23 themes', async () => {
    nativeMocks.isNative = true;

    for (const theme of skeletonThemes) {
      const lightBg = cssColorToHex(themeTokens[theme].rootBgLight)!;
      const lightSurface = cssColorToHex(themeTokens[theme].surfaceLight)!;
      const darkBg = cssColorToHex(themeTokens[theme].rootBgDark)!;
      const darkSurface = cssColorToHex(themeTokens[theme].surfaceDark)!;

      nativeMocks.setStyle.mockClear();
      syncShellAppearanceChrome(theme, 'light');
      await vi.waitFor(() => {
        expect(nativeMocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
      });
      expect(contrastRatio(lightBg, '#000000'), `${theme} light rootBg`).toBeGreaterThanOrEqual(
        3.0,
      );
      expect(
        contrastRatio(lightSurface, '#000000'),
        `${theme} light surface`,
      ).toBeGreaterThanOrEqual(3.0);

      nativeMocks.setStyle.mockClear();
      syncShellAppearanceChrome(theme, 'dark');
      await vi.waitFor(() => {
        expect(nativeMocks.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
      });
      expect(contrastRatio(darkBg, '#ffffff'), `${theme} dark rootBg`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(darkSurface, '#ffffff'), `${theme} dark surface`).toBeGreaterThanOrEqual(
        3.0,
      );
    }
  });

  it('skips stale generations and serializes shell SystemBars updates after reader teardown', async () => {
    nativeMocks.isNative = true;
    const order: string[] = [];
    nativeMocks.setStyle.mockImplementation(async ({ style }: { style: string }) => {
      order.push(`style:${style}`);
    });

    let releaseShow!: () => void;
    const readerFeatures = createReaderNativeFeatures({
      hideSystemBars: async () => void order.push('reader:hide'),
      showSystemBars: () =>
        new Promise<void>((resolve) => {
          releaseShow = () => {
            order.push('reader:show');
            resolve();
          };
        }),
      setSystemBarsStyle: async (mode) => void order.push(`reader:style:${mode}`),
      setReaderChrome: async (enabled) => void order.push(`reader:chrome:${enabled}`),
      setVolumeButtons: async () => undefined,
      setKeepAwake: async () => undefined,
    });

    await readerFeatures.enable(false, false, true, 'dark');
    order.length = 0;

    syncShellAppearanceChrome('eink', 'light', { readerActive: true });
    await Promise.resolve();
    expect(nativeMocks.setStyle).not.toHaveBeenCalled();

    const disabling = readerFeatures.disable('light');
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    syncShellAppearanceChrome('fennec', 'dark', { readerActive: false });
    syncShellAppearanceChrome('eink', 'light', { readerActive: false });

    await vi.waitFor(() => expect(releaseShow).toBeTypeOf('function'));
    expect(order).toEqual(['reader:style:light']);
    releaseShow();
    await disabling;
    await vi.waitFor(() => {
      expect(order).toEqual([
        'reader:style:light',
        'reader:show',
        'reader:chrome:false',
        'style:LIGHT',
      ]);
    });

    const replacementReader = createReaderNativeFeatures({
      hideSystemBars: async () => void order.push('replacement:hide'),
      showSystemBars: async () => void order.push('replacement:show'),
      setSystemBarsStyle: async (mode) => void order.push(`replacement:style:${mode}`),
      setReaderChrome: async (enabled) => void order.push(`replacement:chrome:${enabled}`),
      setVolumeButtons: async () => undefined,
      setKeepAwake: async () => undefined,
    });
    await replacementReader.enable(false, false, true, 'light');
    order.length = 0;

    syncShellAppearanceChrome('fennec', 'dark', { readerActive: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]);

    await replacementReader.disable('dark');
  });
});

describe('normalized base typography and 200% text scaling rules', () => {
  it('shares the root font stack and inherits base font sizing across app.css and eink.css', () => {
    const appCss = readFileSync(join(repoRoot, 'src/app.css'), 'utf8');
    const einkCss = readThemeCss('eink');

    expect(appCss).toContain(
      "--turnleaf-font-sans: 'Avenir Next', Avenir, 'Segoe UI', sans-serif;",
    );
    expect(appCss).toMatch(
      /html\[data-theme\]\s*\{[\s\S]*?--typo-base--font-family:\s*var\(--turnleaf-font-sans\);/,
    );
    expect(appCss).toMatch(/html\[data-theme\]\s*\{[\s\S]*?--typo-base--font-size:\s*inherit;/);
    expect(appCss).toMatch(/html\[data-theme\]\s*\{[\s\S]*?--typo-base--line-height:\s*inherit;/);
    expect(appCss).toMatch(
      /body\s*\{[\s\S]*?font-family:\s*inherit;[\s\S]*?font-size:\s*inherit;[\s\S]*?line-height:\s*inherit;/,
    );
    expect(appCss).toMatch(/button,\s*input\s*\{\s*font:\s*inherit;\s*\}/);
    expect(appCss).not.toMatch(/body\s*\{[^}]*font-size:\s*\d+px/);

    const einkVars = parseCssCustomProperties(einkCss);
    expect(einkVars['--typo-base--font-family']).toBe(
      "'Avenir Next', Avenir, 'Segoe UI', sans-serif",
    );
    expect(einkVars['--typo-base--font-size']).toBe('inherit');
    expect(einkVars['--typo-base--line-height']).toBe('inherit');
  });

  it("omits shadowed :root color-scheme, @variant dark, and bare [data-theme='vintage'] rules in app.css", () => {
    const appCss = readFileSync(join(repoRoot, 'src/app.css'), 'utf8');

    expect(appCss).toContain('@custom-variant dark');
    expect(appCss).not.toContain('@variant dark');
    expect(appCss).not.toMatch(/(?:^|\n)\s*:root\s*\{[^}]*color-scheme:/);
    expect(appCss).not.toMatch(/(?:^|[\s,])\[data-theme='vintage'\]\s*\{/);

    expect(appCss).toMatch(
      /:root\s*\{[\s\S]*?--typo-base--font-family:\s*var\(--turnleaf-font-sans\);[\s\S]*?font-family:\s*var\(--turnleaf-font-sans\);[\s\S]*?font-synthesis:\s*none;[\s\S]*?text-rendering:\s*optimizeLegibility;\s*\}/,
    );
    // Sepia reading mode keeps the reader chrome light even when the app is dark.
    expect(appCss).toMatch(
      /:root,\s*\[data-mode='light'\],\s*\[data-mode='sepia'\]\s*\{\s*color-scheme:\s*light;/,
    );
    expect(appCss).toMatch(
      /@custom-variant dark[^\n]*\[data-mode='dark'\] \[data-mode='sepia'\] \*/,
    );
    expect(appCss).toMatch(/\[data-mode='dark'\]\s*\{\s*color-scheme:\s*dark;/);
    expect(appCss).toMatch(
      /html\[data-theme='vintage'\]\s*\{[\s\S]*?--typo-heading--font-family:[^;]*serif;/,
    );
  });
});
