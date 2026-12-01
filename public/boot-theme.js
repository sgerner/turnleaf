(function () {
  const SUPPORTED_LOCALES = {
    en: true,
    'zh-Hans': true,
    es: true,
    fr: true,
    hi: true,
    pt: true,
    de: true,
    ja: true,
  };

  function resolveSystemLocale() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const candidates =
      nav && Array.isArray(nav.languages) && nav.languages.length
        ? nav.languages
        : nav && typeof nav.language === 'string' && nav.language
          ? [nav.language]
          : [];
    for (let index = 0; index < candidates.length; index += 1) {
      const raw = candidates[index];
      if (typeof raw !== 'string') continue;
      const tag = raw.trim().toLowerCase().replace(/_/g, '-');
      if (!tag) continue;
      if (
        tag === 'zh' ||
        tag === 'zh-hans' ||
        tag.indexOf('zh-hans-') === 0 ||
        tag === 'zh-cn' ||
        tag.indexOf('zh-cn-') === 0 ||
        tag === 'zh-sg' ||
        tag.indexOf('zh-sg-') === 0
      ) {
        return 'zh-Hans';
      }
      if (tag === 'es' || tag.indexOf('es-') === 0) return 'es';
      if (tag === 'fr' || tag.indexOf('fr-') === 0) return 'fr';
      if (tag === 'hi' || tag.indexOf('hi-') === 0) return 'hi';
      if (tag === 'pt' || tag.indexOf('pt-') === 0) return 'pt';
      if (tag === 'de' || tag.indexOf('de-') === 0) return 'de';
      if (tag === 'ja' || tag.indexOf('ja-') === 0) return 'ja';
      if (tag === 'en' || tag.indexOf('en-') === 0) return 'en';
    }
    return 'en';
  }

  function isSupportedLocale(value) {
    return (
      typeof value === 'string' && Object.prototype.hasOwnProperty.call(SUPPORTED_LOCALES, value)
    );
  }

  const root = document.documentElement;
  let cached = null;
  let rawLocale = null;
  try {
    rawLocale = window.localStorage.getItem('turnleaf_boot_locale_v1');
    const raw = window.localStorage.getItem('turnleaf_boot_theme_v1');
    if (raw) cached = JSON.parse(raw);
  } catch {
    // Fall back to system locale and default HTML attributes when storage is unavailable or malformed.
  }

  try {
    if (isSupportedLocale(rawLocale)) {
      root.lang = rawLocale;
    } else if (rawLocale === 'system') {
      root.lang = resolveSystemLocale();
    } else if (cached && typeof cached === 'object' && isSupportedLocale(cached.uiLocale)) {
      root.lang = cached.uiLocale;
    } else {
      root.lang = resolveSystemLocale();
    }

    if (!cached || typeof cached !== 'object') return;
    const theme =
      typeof cached.theme === 'string' && /^[a-z]+$/.test(cached.theme) ? cached.theme : null;
    const mode = cached.mode === 'light' || cached.mode === 'dark' ? cached.mode : null;
    if (!theme || !mode) return;

    root.dataset.theme = theme;
    root.dataset.mode = mode;
    root.style.colorScheme = mode;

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

    const activeBg = mode === 'light' ? rootBgLight : rootBgDark;
    if (activeBg) {
      root.style.backgroundColor = activeBg;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', activeBg);
    }
  } catch {
    // Fall back to default HTML attributes when storage is unavailable or malformed.
  }
})();
