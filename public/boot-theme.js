(function () {
  const DEFAULT_LIGHT_BG = 'oklch(80.11% 0.01 161.11deg)';
  const DEFAULT_DARK_BG = 'oklch(25.39% 0.01 279.01deg)';

  try {
    let cached = null;
    try {
      const raw = window.localStorage.getItem('turnleaf_boot_theme_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          cached = parsed;
        }
      }
    } catch {
      cached = null;
    }

    const cachedTheme =
      cached && typeof cached.theme === 'string' && /^[a-z]+$/.test(cached.theme)
        ? cached.theme
        : null;
    const cachedMode =
      cached && (cached.mode === 'light' || cached.mode === 'dark' || cached.mode === 'system')
        ? cached.mode
        : null;
    const prefersLight =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches;

    if (!cachedTheme || !cachedMode) {
      if (!prefersLight) return;

      const root = document.documentElement;
      root.dataset.theme = 'fennec';
      root.dataset.mode = 'light';
      root.style.colorScheme = 'light';
      root.style.setProperty('--color-root-bg-light', DEFAULT_LIGHT_BG);
      root.style.setProperty('--color-root-bg-dark', DEFAULT_DARK_BG);
      root.style.setProperty('--color-surface-50', DEFAULT_LIGHT_BG);
      root.style.setProperty('--color-surface-950', DEFAULT_DARK_BG);
      root.style.backgroundColor = DEFAULT_LIGHT_BG;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', DEFAULT_LIGHT_BG);
      return;
    }

    const resolvedMode = cachedMode === 'system' ? (prefersLight ? 'light' : 'dark') : cachedMode;

    const root = document.documentElement;
    root.dataset.theme = cachedTheme;
    root.dataset.mode = resolvedMode;
    root.style.colorScheme = resolvedMode;

    const safeColor = (value) =>
      typeof value === 'string' && /^[#a-z0-9.%(),/\s+-]+$/i.test(value) ? value : '';

    const rootBgLight = safeColor(cached.rootBgLight);
    const rootBgDark = safeColor(cached.rootBgDark);
    const surfaceLight = safeColor(cached.surfaceLight);
    const surfaceDark = safeColor(cached.surfaceDark);

    if (rootBgLight) root.style.setProperty('--color-root-bg-light', rootBgLight);
    if (rootBgDark) root.style.setProperty('--color-root-bg-dark', rootBgDark);
    if (surfaceLight) root.style.setProperty('--color-surface-50', surfaceLight);
    if (surfaceDark) root.style.setProperty('--color-surface-950', surfaceDark);

    const activeBg = resolvedMode === 'light' ? rootBgLight : rootBgDark;
    if (activeBg) {
      root.style.backgroundColor = activeBg;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', activeBg);
    }
  } catch {
    // Fall back to default HTML attributes when storage is unavailable or malformed.
  }
})();
